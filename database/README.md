# Database

## Files

| File | Purpose |
|---|---|
| `schema.sql` | The complete schema. **Run once**, in full, on a fresh project. This is also migration 0001. |
| `tests/security_tests.sql` | Proves the security rules on a live project. Safe on real data: one transaction, ends in `ROLLBACK`. |
| `migrations/` | Every change made **after** the first run. |

## Running it the first time

Supabase Dashboard > SQL Editor > New query > paste all of `schema.sql` >
Run. See Step 2 of [../DEPLOYMENT.md](../DEPLOYMENT.md).

## Changing it afterwards

**Never re-run `schema.sql` on a database that has data in it.** It would try
to create tables that already exist, fail halfway, and leave you unsure what
was applied.

Instead:

1. Write the change as a new file: `migrations/0002_short_description.sql`.
2. Make it idempotent where you reasonably can (`create or replace
   function`, `add column if not exists`), so running it twice is harmless.
3. **Take a backup first** — see [../BACKUP_AND_RECOVERY.md](../BACKUP_AND_RECOVERY.md).
4. Run it in the SQL Editor.
5. Apply the same change to `schema.sql`, so a brand-new project still gets
   the right structure in one go.
6. Re-run `tests/security_tests.sql`. Every row must still say PASS.
7. Run `npm run check:sql` before any of this: it parses your SQL with the
   real PostgreSQL grammar and catches syntax errors offline.

## Things that are load-bearing

Read the header of `schema.sql` before changing anything. In particular:

- **`profiles.is_owner` is an identity, not a permission.** Exactly one row
  has it, enforced by a unique index. The trigger `protect_profiles` stops
  any client from changing it, deactivating the owner, or editing their own
  permissions. The trigger deliberately steps aside when `auth.uid()` is
  null, which is what makes ownership transfer possible from the SQL Editor
  and nowhere else.
- **No client role has `UPDATE` privilege on any permission column.** Only
  `full_name` is granted. Access changes go exclusively through
  `set_employee_access()`.
- **Stock can never go negative.** `record_sale` and `adjust_stock` take a
  per-product advisory lock (ascending product id, so concurrent multi-line
  sales cannot deadlock), re-sum the ledger inside the transaction, and
  refuse the write if it would go below zero. If you add another way to move
  stock, it must do the same thing, or the guarantee is gone.
- **The ledger is append-only.** No client role has insert, update or delete
  on `stock_movements`, `sales` or `stock_receipts`. The RPCs are the only
  write path. Do not "temporarily" grant one.
- **Cost columns are blanked server-side** in every report function, based on
  `has_perm('view_costs')`. Adding a report means adding that check.
- **`known_reports()` must list every report slug.** It backs the CHECK
  constraint on `profiles.allowed_reports`, so a new report needs adding
  there, to `report_guard`, and to `REPORT_CHOICES` in `app/admin.js`.

## Error contract

The app relies on these. PostgREST maps them to HTTP status codes.

| SQLSTATE | HTTP | Meaning |
|---|---|---|
| `42501` | 403 | Not allowed. The message is shown to the user as written. |
| `P0001` + hint `INSUFFICIENT_STOCK` | 400 | Would take stock below zero. The app shows the message and offers Retry. |
| `P0001` + hint `ID_IN_USE` | 400 | That client-generated id belongs to another account. |
| `P0001` + hint `BAD_ITEMS` / `NO_ITEMS` / `BAD_ADJUSTMENT` | 400 | Malformed request. |

Anything 5xx is treated by the app as temporary and retried. Do not raise a
SQLSTATE that PostgREST maps to 500 for a permanent refusal, or devices will
retry it forever.
