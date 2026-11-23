# Project status

**Last updated:** 2026-11-23
**State:** Feature-complete for a first release. **Not yet deployed anywhere.**

This file is the handover. It should be enough for another developer — or a
future session — to continue without repeating the audit.

---

## Where things stand in one paragraph

StockPilot was an existing, well-architected first draft: a plain
HTML/CSS/JS PWA on Supabase, with a ledger-based stock model, idempotent sync
RPCs and cost data isolated in separate tables. None of it had ever been run
against a database. This sprint added the owner/employee security model, an
admin screen, email invitations, nine reports with CSV and Excel export, an
independent backup, a test suite and full documentation — and rewrote the
schema's security layer to enforce rules that were previously only
conventions. **The SQL still has not been executed against a real
PostgreSQL database.** That is the next step and the main remaining risk.

---

## Decisions taken this sprint (and who took them)

| Decision | Choice | By |
|---|---|---|
| Sale that would take stock below zero | **Refuse it, atomically, with no override for anyone.** The previous design deliberately accepted such sales and flagged the part as oversold; that was reversed. | You, explicitly |
| Cost method | **Keep "last received cost".** Weighted average was offered and declined. | You, explicitly |
| Employee management permission | `can_manage_employees` was **removed** and replaced by `profiles.is_owner`, an identity enforced by a unique index and a trigger. The spec requires exactly one protected owner, and a tick-box flag could be granted to an employee who could then demote the owner. | Me, stated as an assumption |
| Report authorisation granularity | `profiles.allowed_reports text[]` — the owner grants each report individually, rather than one blanket "can see reports" flag. Matches "reports explicitly authorized by the owner" literally and stays extensible. | Me |
| Libraries | **Vendored into `app/vendor/`** instead of loaded from jsDelivr. Removes a runtime dependency on a third party, makes a CSP possible, and means a device that has never been online for anything but sign-in still has the scanner and the Excel writer. | Me |

---

## What was done

### Database — `database/schema.sql` (rewritten, 1,250 lines)

The file was rewritten rather than patched: it had never been executed, so
there was no migration history to preserve.

**Added**
- `profiles.is_owner` — exactly one, via `create unique index ... on ((1)) where is_owner`.
- `profiles.allowed_reports text[]` with a CHECK against `known_reports()`.
- `profiles.invited_at`.
- `is_owner_user()`; `has_perm()` now returns true for every permission if the caller is the owner, so the owner cannot lock themselves out.
- `protect_profiles()` trigger — blocks deleting/deactivating/demoting the owner and **any self-modification of permissions**, and steps aside only when `auth.uid()` is null (the SQL-Editor escape hatch for ownership transfer).
- `lock_stock()` — per-product advisory lock + ledger re-sum.
- `set_employee_access()` — the only path that can write permission columns; owner-only, refuses to target itself or the owner row.
- 9 report functions + `report_guard()`, `product_ledger()`, `recent_activity()`.
- `stamp_created_by()` / `freeze_product_origin()` — `created_by` can no longer be spoofed by a client.
- Indexes for the report queries and for the on-hand sum.

**Changed**
- `record_sale` — now **refuses** a sale that would take any line's stock below zero, under an advisory lock, and validates item shapes. Previously it never refused.
- `adjust_stock` — same rule for negative deltas; takes `p_occurred_at` so an offline adjustment keeps its real time instead of the sync time.
- Both now take an advisory lock on the record id before the idempotency check, closing a race where two simultaneous retries both passed the check and one surfaced to the user as a spurious permanent failure.
- `handle_new_user` — bootstrap race closed with an advisory lock; keyed on "does an owner exist" rather than "is the table empty".
- Grants rewritten: `revoke all from anon, authenticated` then grant exactly what is needed. `anon` gets nothing. Only `full_name` is updatable by a client, on any row.
- Error contract formalised (`42501`, and `P0001` + hint) so PostgREST maps refusals to 4xx and the app does not retry them forever.

**Removed**
- `can_manage_employees` and `protect_last_manager()`, replaced by the owner model.

### Frontend

| File | Status |
|---|---|
| `app/lib/format.js` | **New.** Money, dates, the `[from, to)` window, CSV generation with formula-injection protection. Runs in both the browser and Node, which is what makes it unit-testable. |
| `app/reports.js` | **New, 580 lines.** 9 reports, filters, preview table with totals, CSV and Excel export. |
| `app/admin.js` | **New, 374 lines.** Employee list, invitations, per-permission and per-report access, activity history. |
| `app/app.js` | **Modified.** Module registry + context object; owner-aware `can()`; invitation and password-reset screens; **hard block on overselling before anything is queued**; stock history on the part screen; lazy library loading; module caches cleared on sign-out (a shared counter PC must not show the previous person's figures); clearer guidance on rejected records. |
| `app/index.html` | **Modified.** No CDN; local scripts in dependency order. |
| `app/sw.js` | **Modified.** v3; pre-caches 15 files including the two on-demand libraries; Supabase requests are never cached. |
| `app/styles.css` | **Modified.** Report tables, sub-tabs, permission checkboxes — all using the existing design tokens, so dark mode works. |
| `app/vendor/` | **New.** supabase-js 2.45.4, zxing 0.21.3, SheetJS 0.18.5 (mini), + licence. |

### Server and tooling

| File | Status |
|---|---|
| `supabase/functions/invite-employee/index.ts` | **New.** Verifies the caller's JWT, re-checks `is_owner` server-side under the caller's own RLS, then uses the service-role key only to send the invitation. `APP_URL` is fixed server-side, so it cannot be used as an open redirect. |
| `supabase/config.toml` | **New.** `verify_jwt = true`. |
| `scripts/export-tables.js` | **New.** Zero-dependency backup; signs in as the owner, paginates every table, writes JSON + CSV + a checksum manifest. |
| `tests/run.js` | **New.** 56 unit tests. |
| `tests/check-sql.js` | **New.** Parses SQL with the real PostgreSQL grammar (libpg-query). |
| `tests/check-plpgsql.js` | **New.** Block balance + `RETURNS TABLE` arity + `search_path` on every function body. |
| `tests/serve.js` | **New.** Static server, no dependencies. |
| `database/tests/security_tests.sql` | **New.** 79 assertions, 12 groups, inside a transaction that rolls back. |
| `netlify.toml`, `.gitignore`, `.env.example` | **New.** CSP and security headers; secrets and `backups/` excluded from Git. |

### Documentation

README, DEPLOYMENT, ADMIN_GUIDE, EMPLOYEE_GUIDE, BACKUP_AND_RECOVERY,
TEST_REPORT, PROJECT_STATUS, DEVELOPER_NOTES, `database/README.md`.

---

## Test results

Full detail in [TEST_REPORT.md](TEST_REPORT.md). Summary:

| Check | Result |
|---|---|
| `npm test` (56 unit tests) | **56 passed, 0 failed** |
| `npm run check:sql` | **PASS** — 112 + 127 statements parsed with the real PostgreSQL grammar |
| `node tests/check-plpgsql.js` | **PASS** — 26 functions; checker proven non-vacuous by injecting two bugs |
| `npm run check:js` | **PASS** — 9 files |
| Backup script vs mock API | **PASS** — 2,500-row pagination, CSV safety, checksums |
| Browser: boot, SW, modules, lazy loading | **PASS** — zero console errors, 15 files cached |
| Browser: CSV export | **PASS** — BOM in raw bytes, injection neutralised |
| Browser: Excel export | **PASS** — valid xlsx, 2 sheets, numeric cells, ETB format in the XML, dangerous value written as a string cell |
| Browser: permission gating | **PASS** — owner / limited employee / no-access all correct |
| Browser: dark + light + mobile | **PASS** (after fixing a dark-mode contrast bug) |
| **Anything requiring a live database** | **NOT RUN** |

Three real defects were found and fixed by these checks: CSV tab handling,
filename traversal residue, and unreadable report tables in dark mode.

---

## Outstanding — exact next steps, in order

1. **Create the Supabase project and run `database/schema.sql`.** Steps 1–4
   of DEPLOYMENT.md. Expect small fixes on first execution: no SQL here has
   ever run. Syntax is proven; semantics are not.
2. **Turn off public sign-ups.** Step 3. Without this anyone can self-register.
3. **Deploy the app to Netlify.** Step 6.
4. **Set up SMTP and the auth URLs.** Step 7. Without the URL configuration,
   invitation links go to `localhost:3000` and nothing works.
5. **Deploy the Edge Function** with `APP_URL`. Step 8.
6. **Create the owner account** — the first account wins. Step 9.
7. **Invite one employee, then run `database/tests/security_tests.sql`.**
   All 79 rows must say PASS. **Do not load real stock before this passes.**
8. **Work through the manual checklist** in TEST_REPORT.md §4B — especially
   the two offline tests and the two-device oversell test.
9. **Run the first backup** and verify it. BACKUP_AND_RECOVERY.md.
10. Load real parts, run a few real sales, check the reports against reality.

## External configuration required

| What | Where | Why |
|---|---|---|
| Public sign-ups OFF | Supabase > Authentication > Providers | Otherwise anyone can register |
| Site URL + Redirect URLs | Supabase > Authentication > URL Configuration | Invitation links break without it |
| Custom SMTP | Supabase > Project Settings > Authentication > SMTP | Built-in sender allows ~2/hour and is not for production |
| `APP_URL` secret | `supabase secrets set APP_URL=...` | Where invitation links return to |
| `app/config.js` | Project URL + anon key | The app cannot start without it |

## Known bugs

None outstanding from this sprint's testing. The three defects found were
fixed and are covered by tests. Limitations (not bugs) are listed in
TEST_REPORT.md.

The honest risk statement: **the entire security model is unproven until step
7 passes.** It is carefully written and reviewed, and the test suite that
proves it is written and waiting — but written is not the same as proven.

---

## Appendix: files changed this sprint

| File | Change |
|---|---|
| `database/schema.sql` | Rewritten (582 -> 1,250 lines) |
| `database/README.md`, `database/migrations/README.md` | New |
| `database/tests/security_tests.sql` | New (79 assertions) |
| `app/app.js` | Modified (1,153 -> 1,380 lines) |
| `app/reports.js` | New (580 lines) |
| `app/admin.js` | New (374 lines) |
| `app/lib/format.js` | New (190 lines) |
| `app/index.html` | Rewritten (CDN removed) |
| `app/sw.js` | Rewritten (v2 -> v3) |
| `app/styles.css` | Extended (153 -> 200 lines) |
| `app/vendor/*` | New (supabase-js, zxing, SheetJS, licence) |
| `app/config.js` | Unchanged (still the template) |
| `supabase/functions/invite-employee/index.ts` | New |
| `supabase/config.toml`, `.../deno.json` | New |
| `scripts/export-tables.js` | New |
| `tests/run.js`, `check-sql.js`, `check-plpgsql.js`, `serve.js` | New |
| `package.json`, `netlify.toml`, `.gitignore`, `.env.example` | New |
| `.claude/launch.json` | New (local preview) |
| `README.md`, `DEVELOPER_NOTES.md` | Rewritten |
| `DEPLOYMENT.md`, `ADMIN_GUIDE.md`, `EMPLOYEE_GUIDE.md`, `BACKUP_AND_RECOVERY.md`, `TEST_REPORT.md`, `PROJECT_STATUS.md` | New |

All of the above is committed to a local git repository on `main`
(initial commit, 42 files). **There is no remote and nothing has been
pushed** — GitHub is deliberately deferred. When you are ready:

```bash
git remote add origin https://github.com/yetia-dot/stockpilot.git
git push -u origin main
```

Until then the only copy of this work is on this computer. GitHub is not
required for any other step: Netlify Drop (Option A in DEPLOYMENT.md step 6)
deploys the `app` folder without it, and the Supabase work does not involve
Git at all.
