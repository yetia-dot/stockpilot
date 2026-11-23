# StockPilot: notes for the developer

Spare-parts inventory. Installable web app (PWA, plain HTML/CSS/JS, **no
build step**) on a Supabase backend (Postgres, Auth, Row Level Security).
Used from Windows PCs and Android phones.

Read [PROJECT_STATUS.md](PROJECT_STATUS.md) first for the current state and
the next steps.

## Status

- The schema has **never been executed**. Syntax is proven (real PostgreSQL
  parser), behaviour is not.
- 56 unit tests pass; the export, service worker and permission gating are
  verified in a real browser; the backup script is verified against a mock
  API. See [TEST_REPORT.md](TEST_REPORT.md).
- `database/tests/security_tests.sql` (79 assertions) is written and waiting
  for a live project.

## Layout

```
app/
  index.html        loads scripts in dependency order; no inline script (CSP)
  lib/format.js     UMD: money, dates, CSV. The only unit-tested app code.
  vendor/           supabase-js, zxing, SheetJS + licence. No CDN at runtime.
  app.js            shell: auth, parts, scan, sell, receive, adjust, outbox
  reports.js        module: 9 reports + CSV/Excel export
  admin.js          module: employees, invitations, activity history
  sw.js             service worker
  config.js         Supabase URL + anon key (both public by design)
database/
  schema.sql        tables, RLS, triggers, RPCs, reports. Also migration 0001.
  migrations/       everything after the first run
  tests/            security_tests.sql
supabase/functions/invite-employee/   the only user of the service-role key
scripts/export-tables.js              independent backup
tests/                                unit tests, SQL checkers, static server
```

## Architecture

### Module system

There is no bundler. `app.js` keeps a registry: `reports.js` and `admin.js`
each attach themselves to `window.StockPilotModules` and are handed a
**context object** (`ctx()` in `app.js`) with everything they may touch — the
Supabase client, escaping, toasts, permission predicates, the product
catalogue, dialog helpers and a lazy script loader.

Modules never reach into `app.js` internals, and `ctx()` grants nothing: its
`can()` and `isOwner()` only mirror what the database will decide anyway.

To add a screen: create `app/thing.js`, register it, add it to the list in
`modules()` and to `index.html`.

### The nine load-bearing rules

1. **Stock is an append-only ledger** (`stock_movements`). On-hand is always
   `sum(quantity)`. There is no editable quantity column, so two offline
   devices can never overwrite each other.
2. **Stock can never go negative.** `record_sale` and `adjust_stock` take
   `pg_advisory_xact_lock` per product — in ascending product id order, so
   concurrent multi-line sales cannot deadlock — re-sum the ledger inside the
   transaction, and refuse the whole write if any line does not fit. No
   override exists for anyone, including the owner. *(This reverses the
   original design's "never reject a sale"; the change was requested
   explicitly.)*
3. **Clients never write sales, receipts, movements or permissions
   directly.** No client role holds the privilege. The RPCs are the only
   path, and each is idempotent on a client-generated UUID.
4. **One owner, as an identity.** `profiles.is_owner`, unique index, plus the
   `protect_profiles` trigger. The owner implicitly has every permission, so
   they cannot lock themselves out. Ownership can only change from the SQL
   Editor — the trigger stands aside when `auth.uid()` is null.
5. **Nobody can change their own access.** Enforced in three independent
   places: no client role has UPDATE on those columns; `set_employee_access`
   refuses a self-target; the trigger refuses it again. Group 12 of the test
   suite exists to prove the trigger alone holds with the other two out of
   the way.
6. **Costs and profit are separate tables**, gated on `can_view_costs`, and
   **every report function blanks cost columns server-side**. The audit log
   redacts cost amounts, so the log cannot leak them either.
7. **Report access is explicit**: `profiles.allowed_reports text[]`, checked
   by `report_guard()`. Financial reports additionally require
   `can_view_costs`; employee activity is owner-only and ungrantable.
8. **Offline outbox** (IndexedDB key `outbox`): records are persisted before
   sending, tagged with the user id, synced in order, errors classified
   transient / auth / permanent. Permanent failures stay visible with the
   server's hint, for retry or discard.
9. **The error contract is part of the API.** `42501` → 403, `P0001` + hint
   → 400. Anything 5xx is retried forever by the client, so never raise a
   SQLSTATE that PostgREST maps to 500 for a permanent refusal.

### Cost method

**Last received cost.** `receive_stock` overwrites `product_costs`;
`record_sale` snapshots that value into `sale_item_costs`, so historical
profit never moves when a cost changes. Weighted average was offered and
declined — if it is ever wanted, change `receive_stock` and leave the
snapshot behaviour alone.

## Working on it

```bash
npm install
node tests/serve.js      # http://localhost:8099
npm test                 # unit tests
npm run check:js         # syntax
npm run check:sql        # real PostgreSQL parser
node tests/check-plpgsql.js
```

`npm install` is for the dev tooling only. The app ships no dependencies it
does not already carry in `app/vendor/`.

### Before changing the schema

Read the header of `schema.sql` and `database/README.md`. Never re-run
`schema.sql` against a database with data in it; write a migration.

### After changing anything security-related

Re-run `database/tests/security_tests.sql`. All 79 rows must say PASS.

## Deliberate choices that look like gaps

- **Parts load in full** (1,000-row pages) into memory and IndexedDB. Fine
  for a few thousand parts. A large catalogue needs server-side search.
- **No realtime subscription**; a 2-minute poll instead. Cheaper on the free
  plan and adequate for one shop.
- **Part numbers are globally unique** (`part_number_norm`). Loosen if two
  brands legitimately share a number.
- **`occurred_at` is the device clock** and is untrusted; `created_at` is the
  server's. Both appear in the reports.
- **New parts need a connection.** Selling, receiving and adjusting do not.
- **No void or return.** Use a stock adjustment. `movement_type` could gain
  `return` later.
- **Price per line is whatever the device sends.** A "may change price"
  permission may be wanted eventually.

## Things to be careful with

- `known_reports()` backs a CHECK constraint on `profiles.allowed_reports`.
  A new report must be added there, in `report_guard`, in the grant list, and
  in `REPORT_CHOICES` in `admin.js`.
- `app/vendor/` is committed on purpose. Do not replace it with a CDN: the
  CSP in `netlify.toml` forbids third-party scripts, and offline devices
  would lose the scanner and the Excel writer.
- The service-role key belongs in exactly one place — inside the Edge
  Function, injected by Supabase. Never in `app/`, never in Git.
- `forceSignOut()` clears the module caches. If you add a module that holds
  data, give it a `reset()`; otherwise a shared counter PC will show the
  previous user's figures.
