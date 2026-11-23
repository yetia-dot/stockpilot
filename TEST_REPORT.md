# Test report

Date: 2026-11-23

This report separates four different things, because conflating them is how
people end up trusting software that was never actually run:

- **EXECUTED** — a test that really ran on this machine, with its result.
- **VERIFIED IN A BROWSER** — behaviour observed in a real browser.
- **INSPECTED** — code read and reasoned about, not run.
- **NOT YET RUN** — needs a live Supabase project, and is waiting for you.

**The single most important line in this document:** no SQL in this project
has ever been executed against a PostgreSQL database. The security model is
written, parsed and reviewed, but it is **unproven** until you run
`database/tests/security_tests.sql` on your own project (Step 10 of
[DEPLOYMENT.md](DEPLOYMENT.md)). Do that before real stock or money depends
on it.

---

## 1. EXECUTED — automated tests on this machine

### Unit tests — `npm test`

**56 assertions, 56 passed, 0 failed.**

| Area | Assertions | What it proves |
|---|---|---|
| CSV formula injection | 11 | A part named `=HYPERLINK(...)`, `+x`, `@SUM(...)`, `-cmd`, or one starting with a tab or carriage return is neutralised with a leading apostrophe, so it cannot execute when the export is opened. |
| CSV correctness | 10 | Commas and quotes are escaped; a negative **number** stays numeric (so spreadsheet totals still work) while negative **text** is neutralised; the UTF-8 BOM is present so Excel on Windows reads the file correctly. |
| Money formatting | 7 | Thousands separators, 2 decimal places, ETB suffix, null handling. |
| Dates and the report window | 10 | The `[from, to)` window is exactly 24 hours per day, a sale at 23:59:59 on the end date is **inside** the period, and one at 00:00:00 the next day is outside. |
| File names | 3 | `../../etc/passwd` cannot escape the download folder. |
| Part number matching | 3 | `04152-yzza1` and `04152 YZZA1` both find `04152-YZZA1`. |
| Export value conversion | 3 | Rounding and empty handling. |

Two real defects were found by these tests during development and fixed: a
tab character could split a cell, and `safeFileName` left `..-..-` prefixes
on a traversal attempt.

### SQL parsing — `npm run check:sql`

Both SQL files are parsed with **libpg-query**, the actual PostgreSQL grammar
compiled to a module — not a regular expression or an approximation.

| File | Result |
|---|---|
| `database/schema.sql` | **PASS** — 112 statements parsed |
| `database/tests/security_tests.sql` | **PASS** — 127 statements parsed |

This proves the SQL is syntactically valid. It proves nothing about whether
it behaves correctly.

### plpgsql structural checks — `node tests/check-plpgsql.js`

**26 functions checked, all passed.** The outer parser treats a function body
as an opaque string, and PostgreSQL itself only checks a body when it first
runs, so this closes part of that gap offline:

- `begin`/`end`, `if`/`end if`, `loop`/`end loop` balance in every function.
- **`RETURNS TABLE` column count matches the returned `SELECT`'s column
  count** — a guaranteed runtime error otherwise, and the easiest mistake to
  make across nine report functions.
- Every `SECURITY DEFINER` function that touches a table pins `search_path`.

**This checker was itself verified**, by injecting two bugs into a copy of
the schema (removing a column from a select list, deleting an `end if`) and
confirming it reported both. It is not passing vacuously.

### Syntax check — `npm run check:js`

All 9 JavaScript files pass `node --check`.

### Backup script — run against a mock API

`scripts/export-tables.js` was run end to end against a local stand-in for
Supabase Auth and PostgREST:

| Check | Result |
|---|---|
| Pagination | **PASS** — 2,500 movement rows fetched in 3 pages; 2,500 unique ids, no gaps, no duplicates |
| Formula injection in the export | **PASS** — a product named `=EVIL()` was written as `'=EVIL()` |
| Quote escaping | **PASS** — `Pad, front "12` became `"Pad, front ""12"` |
| Nested JSON (audit log) | **PASS** — flattened to JSON text in the CSV column |
| Manifest | **PASS** — per-table row count and SHA-256 written |
| Failure with an unconfigured project | **PASS** — clear message, exit code 1 |

---

## 2. VERIFIED IN A BROWSER

Served from `tests/serve.js` and driven in a real browser. Supabase was
pointed at a non-existent project, so these cover everything except live data.

| Check | Result |
|---|---|
| App boots | **PASS** — sign-in screen renders, **zero console errors** |
| Service worker | **PASS** — registered at scope `/`, **15 files pre-cached** |
| Offline assets | **PASS** — the scanner and Excel libraries are pre-cached, so both work offline after one online visit |
| Lazy loading | **PASS** — zxing (336 KB) and xlsx (250 KB) are **not** loaded at startup; xlsx loads only when Excel export is first used |
| Modules | **PASS** — `reports` and `admin` register themselves |
| Reports UI | **PASS** — all 9 reports listed for the owner; date, category, employee, part and type filters render |
| Report table | **PASS** — rows render; totals computed correctly (qty 3+2=5, revenue 1351.50+240=1591.50, profit 451.50+80=531.50); ETB formatting applied |
| **CSV export** | **PASS** — correct headers, UTF-8 BOM present in the raw bytes (`ef bb bf`), `=cmd\|calc` written as `'=cmd\|calc`, commas quoted, numbers bare, totals row, filename carries the period |
| **Excel export** | **PASS** — valid xlsx (ZIP magic `PK`), two sheets (Summary + data), summary carries generation time, who ran it, period, currency and totals; numeric cells are **real numbers**, not text; totals row present |
| Excel formula safety | **PASS** — the dangerous value is written as a **string cell** (`t="s"`) with no formula element in the sheet XML, so Excel displays it literally |
| Excel formatting | **PASS** — column widths, autofilter, and a **custom `#,##0.00" ETB"` number format** confirmed in the generated file's XML |
| Permission gating (client) | **PASS** — an employee granted `sales` + `low_stock` + `valuation` but **without** cost access sees only Sales and Low stock; the valuation report is not offered; cost and profit columns are absent from both the table and the export |
| No-access case | **PASS** — an employee with no reports sees an explanatory message, and the Reports tab is not offered |
| Employees tab | **PASS** — offered to the owner, not to an employee |
| Dark mode | **PASS** — after a bug was found and fixed (the new tables were unreadable: light backgrounds with inherited light text) |
| Light mode | **PASS** |
| Mobile layout (375×812) | **PASS** — filters wrap, tab bar scrolls sideways, wide tables scroll inside their own box and the page never scrolls horizontally |

---

## 3. INSPECTED — reviewed, not executed

Everything below is written and reviewed but has **never run**. This is where
the risk is concentrated.

| Area | Note |
|---|---|
| All RLS policies | Default-deny, with explicit grants. Reviewed line by line. |
| `has_perm` / `is_owner_user` | SECURITY DEFINER with pinned `search_path`. |
| Owner protection trigger | Reviewed; `database/tests/security_tests.sql` group 12 is written specifically to prove it independently of RLS and column grants. |
| Negative-stock prevention | Advisory lock per product, taken in ascending product id order to avoid deadlock, then the ledger is re-summed inside the transaction. Reviewed; **concurrency is not provable without a real database.** |
| Idempotent sync | Advisory lock on the record id, then an existence check. Reviewed. |
| Cost snapshot on sale | Reviewed. |
| Report authorisation | `report_guard` reviewed for all 9 reports. |
| Edge Function | Reviewed. Never deployed, never invoked. |
| Table/function grants | Reviewed against the policy list. |

---

## 4. NOT YET RUN — your job, and the order to do it in

### A. Database security — run this first

Supabase > SQL Editor > paste `database/tests/security_tests.sql` > Run.

**79 assertions** across 12 groups. Everything runs inside one transaction
ending in `ROLLBACK`, so it is safe on live data and safe to repeat.

| Group | Proves |
|---|---|
| 1 | Exactly one owner; the owner cannot change, deactivate or delete themselves |
| 2 | An employee cannot grant themselves permissions, activate themselves, seize ownership, or touch the owner's row |
| 3 | Cost tables and the profit view return **nothing** without cost access |
| 4 | A report not granted is refused; the audit log is unreadable |
| 5 | Direct inserts/updates/deletes on the ledger, sales and receipts all fail |
| 6 | **Stock can never go negative** — including that a multi-line sale where only the second line is short saves *nothing at all* |
| 7 | Re-sending the same sale does not count it twice |
| 8 | An employee without cost access who receives stock cannot write a cost |
| 9 | Negative adjustments obey the same rule, and are idempotent |
| 10 | A granted report runs, but its cost columns are still NULL without cost access |
| 11 | Deactivation takes effect immediately |
| 12 | The owner-protection trigger blocks everything **even with RLS and column grants out of the way** |

**Every row must say PASS.** If any says FAIL, stop and report it.

### B. Things only a person can check

| Check | How |
|---|---|
| Invitation email arrives | Invite yourself at a second address. If it does not arrive, it is almost certainly the built-in email rate limit — Step 7 of DEPLOYMENT.md. |
| Employee sets their own password | Follow the link; confirm you are asked to choose a password and are never sent one. |
| Forgotten password | "Forgot your password?" on the sign-in screen. |
| Camera scanning, Android | Scan a real barcode on an Android phone. Needs HTTPS. |
| Camera scanning, Windows | Same on Chrome or Edge. Uses a different code path (zxing, loaded on demand). |
| **Offline sale** | Aeroplane mode, record two sales, reconnect, confirm **each arrives exactly once**. |
| **Two devices, same part** | Both offline, both sell the same part, reconnect. Whichever sync would take stock below zero must be refused and must land under "need attention". |
| Permission revoked mid-flight | Record a sale offline, have the owner deactivate the account, reconnect. The record must be refused and kept, not lost. |
| Sign-out with unsent records | Confirm the warning appears. |
| Installing the PWA | Android Chrome and Windows Chrome/Edge. |
| Excel file opens cleanly | Open a real export in the spreadsheet software you actually use. |

### C. Known not to be tested at all

- **Load and concurrency at scale.** The locking is correct by construction
  but has never been run under contention.
- **Large catalogues.** Parts are loaded into memory in full. Fine for a few
  thousand; beyond that, search needs to move to the server.
- **iOS.** Not a target, and Safari's PWA and camera support differ.

---

## Known issues and limitations

| # | Issue | Severity | Status |
|---|---|---|---|
| 1 | No SQL has ever been run against a real database | **High** | Waiting on Step 10 |
| 2 | The Edge Function has never been deployed or invoked | **High** | Waiting on Step 8 |
| 3 | Supabase's built-in email allows only a couple of messages per hour | Medium | Documented; fix is your own SMTP |
| 4 | A free Supabase project pauses after 7 days of inactivity | Medium | Documented in BACKUP_AND_RECOVERY.md |
| 5 | An offline sale that no longer fits is refused on sync and must be cleared by hand | Medium | Deliberate — this is the strict no-negative-stock rule you chose. The queue tells the employee exactly how to clear it. |
| 6 | New parts cannot be created offline | Low | Pre-existing; selling, receiving and adjusting all work offline |
| 7 | No void or return of a sale | Low | Use a stock adjustment |
| 8 | `occurred_at` comes from the device clock | Low | `created_at` is always the server's time, and both are in the reports |
| 9 | Part numbers are globally unique | Low | Two brands sharing a number need a change |
| 10 | No automated browser test suite | Low | Browser checks above were performed by hand |

Nothing in this project has been tested against real business data. Load a
handful of real parts, run a few real sales, and check the reports against
what you know to be true before trusting it with the whole shop.
