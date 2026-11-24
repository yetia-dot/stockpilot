-- =====================================================================
-- 0002  Make the internal helper functions genuinely internal
--
-- WHY
--   Supabase's default privileges grant EXECUTE on every new function in
--   the public schema directly to anon, authenticated and service_role.
--   schema.sql revoked from `public` and `anon`, but not from
--   `authenticated`, so that direct grant survived and left two functions
--   callable that were meant to be internal:
--
--     lock_stock(uuid)   SECURITY DEFINER; returns a product's on-hand
--                        quantity, so any signed-in account - including a
--                        DEACTIVATED one - could read stock levels for a
--                        product id it knew, bypassing has_perm('active').
--                        Read-only, and the advisory lock it takes is
--                        released at the end of the request's transaction,
--                        so there is no denial-of-service angle.
--     report_guard(text) Harmless on its own (raises or returns void).
--
--   Found by database/tests/verify_install.sql, check 14, on the first
--   real deployment.
--
-- SAFE TO RUN
--   Privilege changes only. No data is touched. Idempotent: running it
--   twice does nothing the second time.
--
-- NOTE
--   known_reports() must STAY granted to authenticated. The CHECK
--   constraint on profiles.allowed_reports calls it, and that constraint is
--   re-evaluated whenever an employee updates their own full_name. Without
--   the grant, an employee renaming themselves would get
--   "permission denied for function known_reports".
-- =====================================================================

-- Revoke from authenticated as well this time, then hand back exactly the
-- 19 functions the app is allowed to call.
revoke execute on all functions in schema public from public, anon, authenticated;

grant execute on function
  public.has_perm(text),
  public.is_owner_user(),
  public.known_reports(),
  public.find_product(text),
  public.record_sale(uuid, timestamptz, jsonb, text, text, text),
  public.receive_stock(uuid, timestamptz, jsonb, text, text, text, text),
  public.adjust_stock(uuid, uuid, integer, text, text, timestamptz),
  public.set_employee_access(uuid, boolean, boolean, boolean, boolean, boolean, text[], text),
  public.report_inventory(text),
  public.report_sales(timestamptz, timestamptz, uuid, text, uuid),
  public.report_receiving(timestamptz, timestamptz, uuid, text, uuid),
  public.report_adjustments(timestamptz, timestamptz, uuid, text, uuid),
  public.report_movements(timestamptz, timestamptz, uuid, text, uuid, text),
  public.report_low_stock(text),
  public.report_valuation(text),
  public.report_profit(timestamptz, timestamptz, uuid, text, uuid),
  public.report_employee_activity(timestamptz, timestamptz, uuid),
  public.product_ledger(uuid, integer),
  public.recent_activity(integer)
to authenticated;

-- The seven that stay internal, reachable only from the functions and
-- triggers above: lock_stock, report_guard, handle_new_user,
-- protect_profiles, stamp_created_by, freeze_product_origin, audit_trigger.
-- (Trigger functions need no EXECUTE grant: PostgreSQL checks that when the
-- trigger is created, not when it fires.)
