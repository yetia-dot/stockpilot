# Backup and recovery

**Read the first section even if you read nothing else.**

## What Supabase's free plan does and does not give you

Supabase takes its own daily backups on the free plan, but **you cannot
download them and you cannot restore from them yourself**. Point-in-time
recovery is a paid feature. If your project is deleted, or the password is
lost, or something goes badly wrong, the free plan does not hand you a file
you can put back.

So: **keep your own copy.** That is what this document is about.

There is a second trap. **A free Supabase project is paused after 7 days with
no activity.** A paused project means the app stops working for everyone
until you log into the Supabase dashboard and press **Restore**. Data is not
lost, but the shop is stopped. If you close for a holiday, log in once while
you are away.

---

## Your own backup (do this)

From the project folder, on any computer with Node installed:

```bash
node scripts/export-tables.js
```

It asks for your owner email and password, then writes everything to
`backups/<date-and-time>/`:

- `<table>.json` — the exact data, for putting back
- `<table>.csv` — the same data, to open in Excel
- `manifest.json` — row counts and a checksum for each table

It reads through the normal app interface signed in as you, so it needs no
special key, no extra software, and nothing stored on your computer. It works
because the owner is the one account allowed to read everything.

### How often

| Situation | How often |
|---|---|
| Normal trading | Once a month |
| Busy period, or many staff | Once a week |
| Before anyone changes the database | Always |

### Where to keep it

**Not only on the shop computer.** If that machine is stolen or dies, a
backup on its hard disk is worth nothing.

1. The `backups` folder on the computer.
2. **A copy on a USB stick kept somewhere else.**
3. **A copy in a free cloud drive** (Google Drive, OneDrive, Mega).

Two is the minimum, and one of them must be off the premises.

`.gitignore` deliberately keeps `backups/` out of Git — it holds your real
sales figures and cost prices and must not be pushed to GitHub.

### Unattended backups

```bash
STOCKPILOT_OWNER_EMAIL=you@shop.com \
STOCKPILOT_OWNER_PASSWORD='your-password' \
node scripts/export-tables.js
```

Only do this on a computer only you use: the password is in the command.

---

## A full database dump (better, needs the CLI)

The export above saves your **data**. A dump saves the data **and** the
structure — tables, rules, functions — in one file that can rebuild
everything.

```bash
npm install -g supabase
supabase login
supabase link --project-ref YOUR-PROJECT-REF

# structure only
supabase db dump -f backups/schema-$(date +%F).sql

# data only
supabase db dump --data-only -f backups/data-$(date +%F).sql
```

It asks for the **database password** from Step 1 of
[DEPLOYMENT.md](DEPLOYMENT.md). If you have lost it: Supabase >
**Project Settings** > **Database** > **Reset database password**.

Keep both files together. On their own, neither rebuilds the shop.

---

## Putting it back

### If a part was archived by mistake

Nothing is lost — archiving only hides it. In the SQL Editor:

```sql
update public.products set is_active = true where part_number = 'THE-PART-NUMBER';
```

### If the stock number is wrong

Do **not** edit the database. Use **Adjust stock** in the app with an honest
reason. The stock figure is the sum of every movement; editing around that
breaks the history and the reports.

### If an employee is locked out

**Employees** > **Change access** > tick **Account is active**.

### If the owner account is lost

The owner cannot be changed from inside the app, on purpose. Use the SQL
Editor — see
[Fixing the wrong owner](ADMIN_GUIDE.md#fixing-the-wrong-owner).

If you have lost the owner's *password*, use **Forgot your password?** on the
sign-in screen. If you have lost access to the email address too, create a
new user in Supabase > Authentication > Users, then transfer ownership to it
with the SQL above.

### If the whole project is gone

1. Create a new Supabase project (Steps 1–4 of
   [DEPLOYMENT.md](DEPLOYMENT.md)).
2. Run `database/schema.sql` to rebuild the structure.
3. Load your data back — see below.
4. Update `app/config.js` with the new URL and anon key, and redeploy.
5. Recreate the accounts and re-invite the employees. Sign-in accounts are
   **not** in your export (they belong to Supabase Auth), so this part is
   manual. Keep a written list of who has an account.

### Loading data back from a JSON export

There is no one-click restore, and that is deliberate — a careless import
into a live database is far more dangerous than a slow, careful one.

Order matters, because rows reference each other:

```
profiles  ->  products  ->  product_barcodes, product_costs
          ->  stock_receipts -> stock_receipt_items -> stock_receipt_item_costs
          ->  sales          -> sale_items          -> sale_item_costs
          ->  stock_movements
```

For each table, in that order, use the Supabase **Table Editor** >
**Insert** > **Import data from CSV** with the matching `.csv` file.

Two things to know first:

- `profiles.id` must match a real account in Authentication > Users. Create
  the accounts first, then fix the ids, or import `profiles` last and map
  them by email.
- `stock_movements` normally cannot be written by anyone. Importing as the
  dashboard's own admin connection bypasses that, which is exactly why this
  must be done carefully and only when rebuilding.

**Before importing into a database that has anything in it, take a fresh
export first**, and ask for help. A bad import is harder to undo than the
problem it was meant to fix.

---

## Testing that your backup actually works

A backup nobody has ever restored is a hope, not a backup. Once, soon after
going live:

1. Run `node scripts/export-tables.js`.
2. Open `backups/<newest>/products.csv` in Excel. Are your parts there?
3. Open `manifest.json`. Do the row counts look like your real numbers?
4. Check `stock_movements.json` is not empty — that file **is** your stock.

Five minutes, once. Do it.

---

## Quick reference

| Job | Command |
|---|---|
| Back up the data | `node scripts/export-tables.js` |
| Back up the structure | `supabase db dump -f backups/schema.sql` |
| Back up the data (SQL) | `supabase db dump --data-only -f backups/data.sql` |
| Rebuild from nothing | Run `database/schema.sql` on a new project |
| Stop the project pausing | Log into the Supabase dashboard once a week |
