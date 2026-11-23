# Owner's guide

You are the **owner**. There is exactly one owner account and it is yours.

The database itself protects it: the owner cannot be deactivated, demoted or
deleted from inside the app, by anyone, including you. You cannot accidentally
remove your own access by unticking the wrong box, because the owner's
permissions are not tick-boxes — they come with the role.

---

## Employees

### Inviting someone

**Employees** tab > **Invite employee** > their work email and name.

They get an email with a link. They click it, choose **their own password**,
and that is it. You never see, set or know their password. There are no
temporary passwords anywhere in this system.

A new employee starts with **no access at all**. They can sign in and will
see "Waiting for approval" until you grant them something.

If the invitation does not arrive:
- Check their spam folder.
- Supabase's built-in email sender allows only a couple of messages per hour.
  If you are inviting several people, set up your own SMTP sender — see step
  7 of [DEPLOYMENT.md](DEPLOYMENT.md). This is the usual cause.
- "That email already has an account" means they are already in the list
  below; just grant them access.

### Granting access

**Employees** > **Change access** next to their name.

| Tick box | What it lets them do |
|---|---|
| **Account is active** | Sign in and use the app at all. Untick to lock someone out immediately. |
| Record sales | Use the Sell screen. |
| Receive stock | Use the Receive screen. |
| Edit parts and adjust stock | Add, change and archive parts, attach barcodes, correct stock levels. |
| **See cost prices and profit** | Cost prices, profit figures, and the two financial reports. **Grant this carefully.** |

Then tick the **reports** they may open, one by one. An employee sees only
the reports you tick, and nothing else.

Valuation and Revenue-and-profit also need "See cost prices and profit". The
app will tell you if you tick one without the other.

### Taking access away

Untick **Account is active** and save. It takes effect immediately, on every
device they own.

If they had recorded sales on their phone that never reached the server,
those records will now be refused when the phone next syncs. They stay
visible on that phone under "need attention" so nothing vanishes silently.
To recover them: reactivate the account briefly, let the phone sync, then
deactivate again.

### What an employee can never do

Regardless of what you tick:

- Change their own permissions, or activate their own account.
- Change anyone else's permissions.
- See the Employees screen or the activity history.
- See cost or profit data without "See cost prices and profit" — not on
  screen, not in a CSV, not in an Excel file, and not by calling the API
  directly. The server blanks those columns before they leave the database.
- Run a report you did not tick.
- Record a sale that would take stock below zero.
- Delete anything. Parts are archived; sales and stock movements are
  permanent.

---

## Permissions and reports at a glance

| | Owner | Employee |
|---|---|---|
| Sell, receive, adjust stock | always | if ticked |
| See cost prices and profit | always | if ticked |
| Each of the 8 shareable reports | always | one by one |
| Employee activity report | **only you** | never |
| Employees screen | **only you** | never |
| Activity history | **only you** | never |

---

## Reports

**Reports** tab. Pick a report, set the filters, **Run report**, then
**Download CSV** or **Download Excel**.

| Report | Shows |
|---|---|
| Complete inventory | Every active part with quantity and value |
| Sales | One row per sold line |
| Stock receiving | One row per received line |
| Stock adjustments | Every manual correction, with its reason |
| Stock movement ledger | Every movement of every kind, filterable by type |
| Low stock | Parts at or below their low-stock level, worst first |
| Inventory valuation | What the shelf is worth, at cost and at retail |
| Revenue and profit | Revenue, cost of sales and profit per part |
| Employee activity | What each person recorded (owner only) |

**CSV** opens in any spreadsheet and keeps numbers as numbers so they add up.
**Excel** gives you two sheets: a Summary with the period, filters and
totals, and the data with column widths, a filter row and ETB formatting.

Reports are calculated on the server, so they need a connection. The figures
are always live, never the cached copy on your device.

### A note on dates

The "To" date is **included**. From 1 Nov to 23 Nov covers everything up to
the last second of 23 November, in your local time.

---

## Stock

### Cost prices

A part's cost price is the **last cost you received it at**. When you receive
stock and enter a cost, that becomes the part's current cost.

When a sale is recorded, the cost at that moment is **frozen onto the sale**.
Later cost changes never rewrite past profit figures — last month's profit
stays what it was.

### Why a sale was refused

"Not enough stock for X: 3 in stock, 8 requested."

Stock cannot go below zero. The sale is refused, nothing is recorded, and the
employee is told. To let it through: receive the stock, or make a positive
stock adjustment if the part is physically there but was never recorded.

If it was recorded offline and is now stuck on someone's phone, they will see
it under "need attention" with the same explanation, and **Retry** once the
stock exists.

### Stock that does not match the shelf

Use **Adjust stock** on the part's screen. A reason is always required and is
kept forever in the Stock adjustments report.

Adjustments cannot take stock below zero either.

---

## Activity history

**Employees** > **Activity history**. Who changed what and when. Filter by
person, part or action.

Cost **amounts** are deliberately not recorded here — the log says that a
cost changed, never what it changed to, so the log itself cannot leak
financial data.

---

## Things only the database can do

Two operations are deliberately impossible from inside the app. They need the
Supabase **SQL Editor** (Dashboard > SQL Editor > New query).

### Fixing the wrong owner

If the wrong account became the owner — for example a test account was
created before yours:

```sql
-- 1. See who is who.
select id, email, is_owner, is_active from public.profiles order by created_at;

-- 2. Move ownership. Run BOTH lines together, in one go.
update public.profiles set is_owner = false where is_owner;
update public.profiles set is_owner = true, is_active = true
  where email = 'the-correct-owner@example.com';
```

This works only from the SQL Editor. The app refuses it, which is the point.

### Transferring ownership to someone else

Same two statements. Be certain: the old owner immediately becomes an
ordinary employee with no permissions, and only the new owner can give them
back.

---

## Routine jobs

| How often | What |
|---|---|
| Weekly | Run the Low stock report before ordering. |
| Monthly | Run the backup (see [BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md)). |
| Monthly | Skim the Activity history. |
| When someone leaves | Untick "Account is active" the same day. |
| If the shop closes for a week or more | Log into the Supabase dashboard once, or the free project pauses itself. |
