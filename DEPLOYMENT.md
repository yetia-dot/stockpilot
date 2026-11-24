# Deploying StockPilot

From nothing to a working app. Allow about an hour the first time.

**No debit or credit card is needed for any step.** Supabase, Netlify and
GitHub all allow sign-up and free-plan use without payment details. Free-plan
terms do change, so if any of them ever asks for a card, stop and read
[What if a free plan starts asking for a card](#what-if-a-free-plan-starts-asking-for-a-card)
at the end.

---

## What you will end up with

| Piece | Service | Cost |
|---|---|---|
| Database, sign-in, security rules | Supabase Free | 0 |
| Invitation emails | Supabase Auth (+ your own SMTP, see step 7) | 0 |
| The app itself | Netlify Free | 0 |
| Source code | GitHub Free (optional) | 0 |
| Address | Free Netlify subdomain, e.g. `stockpilot-abc.netlify.app` | 0 |

---

## Step 1 — Create the Supabase project

1. Go to <https://supabase.com> and sign up (GitHub or email).
2. **New project**.
   - Name: `stockpilot`
   - **Database password**: generate a strong one and **save it in your
     password manager now.** You need it for backups and you cannot recover
     it later, only reset it.
   - Region: pick the one closest to Ethiopia (usually `eu-central-1` or
     `ap-south-1`) — it only affects speed.
   - Plan: **Free**.
3. Wait for the project to finish building (a minute or two).

## Step 2 — Create the database

1. In the project, open **SQL Editor** > **New query**.
2. Open `database/schema.sql`, copy **the whole file**, paste it in, press
   **Run**.
3. You should see `Success. No rows returned`. If you get an error, nothing
   was applied — fix it and run the whole file again.

This creates every table, the security rules, the audit log, and the
functions that record sales and run reports.

4. **Check it landed.** New query > paste all of
   `database/tests/verify_install.sql` > Run. It only reads the catalogue -
   it creates and changes nothing - and every one of its 16 rows must say
   **PASS**. "Success" from step 3 only means no statement errored; this
   confirms the tables, policies, triggers, grants and functions are all
   actually there.

   Row 6 is the one to look at hardest: the trigger on `auth.users`. Without
   it, signing in creates no profile and the first account never becomes the
   owner.

### If step 3 failed partway through

PostgreSQL runs a pasted script as one transaction, so a failure normally
leaves **nothing** behind and you can just fix the error and run the whole
file again.

If `verify_install.sql` shows a half-built schema and there is **no real
data yet**, start clean:

```sql
-- DESTROYS EVERYTHING in the public schema. Only on a fresh project,
-- before any real stock or sales exist.
drop schema public cascade;
create schema public;
grant usage on schema public to anon, authenticated, service_role;
drop trigger if exists on_auth_user_created on auth.users;
```

Then run `schema.sql` again. Never run this on a database with data in it.

## Step 3 — Close the open door

**This matters.** By default anyone who finds your project URL could create
themselves an account.

1. **Authentication** > **Sign In / Providers** (on some versions,
   **Providers** > **Email**).
2. Turn **OFF** "Allow new users to sign up".
3. Leave "Confirm email" **ON**.

From now on, accounts exist only because you invited them.

## Step 4 — Copy your keys into the app

1. **Project Settings** > **API**.
2. Copy the **Project URL** and the **anon public** key.
3. Open `app/config.js` and paste them in:

```js
window.STOCKPILOT_CONFIG = {
  SUPABASE_URL: "https://abcdefghijklmnop.supabase.co",
  SUPABASE_ANON_KEY: "eyJhbGciOi...",
  CURRENCY: "ETB"
};
```

The anon key is **meant to be public** — it identifies the project, it does
not grant access. Your data is protected by the rules in the database. It is
safe in Git and safe on a public website.

**The `service_role` key is the opposite.** It bypasses every rule. Never put
it in `app/config.js`, in the `app` folder, in Git, or in a message. The only
place it is ever used is inside the Edge Function, where Supabase provides it
automatically.

## Step 5 — Try it on this computer

```bash
npm install
node tests/serve.js
```

Open <http://localhost:8099>. You should see the sign-in screen. (You have no
account yet — that is the next step.)

## Step 6 — Put the app online

Phones need an HTTPS address for the camera and for installing the app.

### Option A — Netlify drag-and-drop (fastest)

1. Go to <https://app.netlify.com/drop>.
2. Drag the **`app` folder** onto the page.
3. You get an address like `https://wonderful-pastry-123.netlify.app`.
4. **Site configuration** > **Change site name** to something you can
   remember, e.g. `stockpilot-abel`.

The important part: `index.html` must be at the **top level** of what you
upload. Upload the *contents* of `app`, not the project folder.

### Option B — Netlify connected to GitHub (better: updates deploy themselves)

```bash
git init
git add .
git commit -m "StockPilot"
git branch -M main
git remote add origin https://github.com/YOUR-NAME/stockpilot.git
git push -u origin main
```

Then in Netlify: **Add new site** > **Import an existing project** > GitHub >
pick the repository. `netlify.toml` in this project already tells Netlify to
publish the `app` folder with no build step, and sets the security headers,
so just accept the defaults.

`.gitignore` already keeps secrets, backups and `node_modules` out of Git.

## Step 7 — Make invitations work (email)

Supabase's built-in email sender is for **testing only**: it is heavily rate
limited (a couple of messages per hour) and Supabase does not guarantee
delivery. With it, inviting more than one or two employees in an afternoon
will simply fail.

For invitations that actually arrive, connect your own SMTP sender. This is
still free.

1. Get free SMTP credentials. Any of these work:
   - **Brevo** (formerly Sendinblue) — 300 emails/day free, no card.
   - **Resend** — 3,000 emails/month free, no card.
   - **Gmail** with an App Password — fine for a handful of invitations.
2. In Supabase: **Project Settings** > **Authentication** > **SMTP Settings**
   (on some versions: **Authentication** > **Emails** > **SMTP**).
3. Turn on **Enable Custom SMTP** and fill in:

   | Field | Value |
   |---|---|
   | Sender email | the address your provider verified |
   | Sender name | `StockPilot` |
   | Host | e.g. `smtp-relay.brevo.com` |
   | Port | `587` |
   | Username | from your provider |
   | Password | from your provider |

4. **Authentication** > **URL Configuration**:
   - **Site URL**: your Netlify address, e.g. `https://stockpilot-abel.netlify.app`
   - **Redirect URLs**: add the same address.

   If you skip this, invitation links will bounce people to `localhost:3000`
   and nothing will work.

## Step 8 — Deploy the invitation function

The owner invites employees through a small server-side function. It is the
only thing that uses the service-role key, and it re-checks on the server
that the caller really is the owner.

Install the Supabase CLI (no card, no account charges):

```bash
npm install -g supabase
supabase login
```

Then, from the project folder:

```bash
supabase link --project-ref YOUR-PROJECT-REF
supabase secrets set APP_URL=https://stockpilot-abel.netlify.app
supabase functions deploy invite-employee
```

`YOUR-PROJECT-REF` is the part of your project URL before `.supabase.co`.

`APP_URL` must be your real app address with **no trailing slash**. The
function always sends invitation links back to exactly that address and
ignores anything the browser asks for, so it cannot be abused to send your
employees somewhere else.

> If you would rather not install the CLI, you can paste the contents of
> `supabase/functions/invite-employee/index.ts` into **Edge Functions** >
> **Create a new function** in the dashboard, name it `invite-employee`, and
> add `APP_URL` under the function's secrets. The CLI is easier.

## Step 9 — Create the owner account (you)

**The first account created becomes the owner.** Do this before anything
else, and do it yourself.

1. Supabase > **Authentication** > **Users** > **Add user** > **Create new
   user**.
2. Your email, a strong password, and tick **Auto Confirm User**.
3. Open your app address and sign in.

You should land straight in the app with every tab visible, including
**Reports** and **Employees**. If you instead see "Waiting for approval",
then an account already existed before yours and it took ownership — see
[Fixing the wrong owner](ADMIN_GUIDE.md#fixing-the-wrong-owner).

## Step 10 — Check the security rules on your own project

Invite one employee first (**Employees** > **Invite employee**), then:

1. Supabase > **SQL Editor** > **New query**.
2. Paste the whole of `database/tests/security_tests.sql` and **Run**.
3. Every row of the result must say **PASS**.

The whole script runs inside a transaction that ends in `ROLLBACK`, so it
cannot damage anything, and it is safe to re-run whenever you like. If any
row says FAIL, do not start using the app for real stock — see
[TEST_REPORT.md](TEST_REPORT.md).

## Step 11 — Install it on the devices

- **Android (Chrome):** open the address, menu (⋮), **Install app** /
  **Add to Home screen**.
- **Windows (Chrome or Edge):** open the address, click the install icon at
  the right-hand end of the address bar.

Each device must sign in **once while online**. After that it can browse
parts and record sales offline.

## Step 12 — Set up backups

Do not skip this. See **[BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md)**.

---

## Free-plan limits you need to know about

### Supabase Free

| Limit | What it means for you |
|---|---|
| **Project paused after 7 days with no activity** | The app stops working until you log into the Supabase dashboard and press Restore. This is the one most likely to catch you out. A shop in daily use will never hit it; a shop that closes for a fortnight will. |
| 500 MB database | Tens of thousands of parts and hundreds of thousands of movements. You will not reach this soon. |
| 5 GB egress / month | Fine for a handful of devices. |
| 50,000 monthly active users | Irrelevant at this size. |
| **No downloadable backups, no point-in-time recovery** | This is why `scripts/export-tables.js` exists. Supabase's own daily backups on the free plan are not something you can download or restore yourself. |
| 2 active projects | One is enough. |
| Built-in email: a couple per hour, testing only | Hence step 7. |

### Netlify Free

| Limit | What it means for you |
|---|---|
| 100 GB bandwidth / month | The whole app is under 1 MB and is cached on each device. Nowhere near. |
| 300 build minutes / month | Irrelevant: there is no build step. |
| HTTPS on `*.netlify.app` | Included, automatic. |

### What this adds up to

**Do not promise anyone uninterrupted availability on these plans.** There is
no support contract, no uptime guarantee, no restorable backup, and a free
Supabase project will pause itself if the shop goes quiet for a week. For a
single workshop this is an entirely reasonable trade; just know what it is.

The mitigations are: keep your own exports (step 12), and log into the
Supabase dashboard occasionally if the shop will be closed for a while.

### What if a free plan starts asking for a card

At the time of writing none of them do. If one ever does:

- **Supabase** — the schema is standard PostgreSQL. Any Postgres host works:
  Neon, Railway or a Postgres you run yourself. You would lose Supabase Auth
  and the Edge Function and need a replacement for sign-in, which is real
  work. **Tell me before migrating anything.**
- **Netlify** — trivial to replace. Cloudflare Pages, GitHub Pages or Vercel
  all host a static folder free. Upload the same `app` folder.

---

## Updating the app later

- **Drag-and-drop:** drop the `app` folder on Netlify again.
- **GitHub:** `git push`, and Netlify deploys it.

Devices pick up the new version the next time they are online. If someone
seems stuck on an old version, close and reopen the app twice.

If you change `database/schema.sql`, do **not** re-run the whole file on a
database with real data in it — it would try to create tables that already
exist. Write the change as a small migration instead; see
`database/README.md`.
