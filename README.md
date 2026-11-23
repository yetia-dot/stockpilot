# StockPilot

Spare-parts inventory for one workshop: parts, stock, sales, receiving and
reports. One installable web app (PWA) that runs on Windows PCs and Android
phones, works offline, and keeps its data in Supabase (PostgreSQL).

Currency: **ETB**.

```
stockpilot/
  app/                    the web app - this folder is what gets deployed
    index.html app.js reports.js admin.js styles.css config.js sw.js
    lib/format.js         shared formatting + CSV generation
    vendor/               bundled libraries (no CDN at runtime)
    icons/
  database/
    schema.sql            run once in the Supabase SQL Editor
    tests/security_tests.sql   proves the security rules on YOUR project
  supabase/functions/invite-employee/   Edge Function for email invitations
  scripts/export-tables.js              your own independent backup
  tests/                  unit tests and offline checkers (npm test)
```

## Documentation

| File | For |
|---|---|
| [DEPLOYMENT.md](DEPLOYMENT.md) | Setting it all up, step by step, from nothing |
| [ADMIN_GUIDE.md](ADMIN_GUIDE.md) | You, the owner: employees, permissions, reports |
| [EMPLOYEE_GUIDE.md](EMPLOYEE_GUIDE.md) | Give this to your staff |
| [BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md) | Keeping your data safe |
| [TEST_REPORT.md](TEST_REPORT.md) | What was tested, what was not |
| [PROJECT_STATUS.md](PROJECT_STATUS.md) | Current state, known gaps, next steps |
| [DEVELOPER_NOTES.md](DEVELOPER_NOTES.md) | Architecture, for whoever works on the code next |

## What it does

**Parts** — register parts with part number, name, brand, category, vehicle
fitment, shelf location, selling price and a low-stock level. Attach any
number of barcodes. Search by any of those. Archive instead of deleting, so
history is never lost.

**Scanning** — the phone camera reads a barcode, or type a part number. Works
on Android Chrome and on Windows Chrome/Edge.

**Selling** — build a sale line by line, set quantity and price, record it.

**Receiving** — record stock arriving, with supplier and invoice number.
Staff with cost access can enter the cost price.

**Stock adjustments** — correct stock after a count, damage or a write-off. A
reason is always required.

**Offline** — sales, receiving and adjustments are saved on the device first
and sent when the connection returns. Nothing is lost, and nothing is
double-counted (see below).

**Reports** — nine reports with date, part, category, employee and
transaction-type filters, each downloadable as CSV or Excel.

**Employees** — invite staff by email, activate or deactivate them, and grant
each permission and each report individually.

## The rules that protect your stock and your money

These are enforced by the **database**, not by the screen. An employee who
tries to go around the app and call the API directly gets exactly the same
answer.

**One owner.** The first account created becomes the owner. There is exactly
one, enforced by the database. The owner holds every permission automatically
and cannot be deactivated, demoted or deleted by anyone through the app —
including by accident, by the owner themselves. `is_owner` is an identity,
not a tick-box permission.

**Employees cannot promote themselves.** No employee can change their own
permissions, activate their own account, or touch anyone else's. Permissions
can only be changed by the owner, through one function that refuses to act on
the owner's own row.

**Stock can never go negative.** Every sale and every negative adjustment
locks the part, re-reads the ledger inside the transaction, and is refused if
it would take the quantity below zero. This is correct even when two phones
sell the same part at the same moment. There is no override, for anybody.

**Stock is a ledger, never a number.** The quantity on hand is the sum of
every movement ever recorded. Two devices that were offline both get
recorded; neither overwrites the other.

**Repeated sends are harmless.** Every record gets its own ID on the device
before it is sent. If a send is retried on a bad connection, the server
recognises the ID and does nothing, so nothing is ever counted twice.

**Cost and profit are separated.** Cost prices live in their own tables that
only accounts with cost access can read. Every report blanks cost and profit
columns on the server for anyone else, so an export cannot leak what the
screen hides. Cost amounts are deliberately left out of the audit log.

**Everything is logged.** Who changed what, and when, in an audit log only
the owner can read.

## Setting up

See **[DEPLOYMENT.md](DEPLOYMENT.md)**. In short: create a free Supabase
project, run `database/schema.sql`, fill in `app/config.js`, deploy the `app`
folder to Netlify, deploy the Edge Function, create the owner account.

None of the services used require a debit or credit card.

## Running it locally

```bash
npm install
node tests/serve.js
```

Then open <http://localhost:8099>. The camera works on `localhost` without
HTTPS; on any other address, phones need HTTPS.

## Checks you can run on this computer

```bash
npm test          # unit tests for CSV safety, money and date handling
npm run check:js  # syntax-check every app file
npm run check:sql # parse the SQL with the real PostgreSQL parser
```

See [TEST_REPORT.md](TEST_REPORT.md) for what these do and do not cover.
