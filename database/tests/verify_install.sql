-- =====================================================================
-- StockPilot install check
--
-- Run this in the Supabase SQL Editor straight after schema.sql.
-- It reads the catalogue only: it creates nothing, changes nothing, and is
-- safe to run at any time.
--
-- Every row must say PASS. This checks that the schema LANDED correctly.
-- It does not test behaviour - that is database/tests/security_tests.sql,
-- which you run after inviting your first employee.
-- =====================================================================

with checks as (

  -- 1. All twelve tables exist -------------------------------------------
  select 1 as ord, 'All 12 tables created' as name,
         count(*) = 12 as passed,
         count(*)::text || ' of 12' as detail
  from pg_tables
  where schemaname = 'public' and tablename in (
    'profiles','products','product_barcodes','product_costs',
    'stock_receipts','stock_receipt_items','stock_receipt_item_costs',
    'sales','sale_items','sale_item_costs','stock_movements','audit_log')

  -- 2. Row Level Security is ON everywhere -------------------------------
  union all
  select 2, 'Row Level Security enabled on all 12 tables',
         count(*) = 12,
         count(*)::text || ' of 12 protected'
  from pg_tables
  where schemaname = 'public' and rowsecurity
    and tablename in (
      'profiles','products','product_barcodes','product_costs',
      'stock_receipts','stock_receipt_items','stock_receipt_item_costs',
      'sales','sale_items','sale_item_costs','stock_movements','audit_log')

  -- 3. Both views exist --------------------------------------------------
  union all
  select 3, 'Both views created (stock_levels, sale_item_profit)',
         count(*) = 2, count(*)::text || ' of 2'
  from pg_views
  where schemaname = 'public' and viewname in ('stock_levels','sale_item_profit')

  -- 4. Views run as the CALLER, so RLS applies to them -------------------
  union all
  select 4, 'Views use security_invoker (RLS applies to them)',
         count(*) = 2, count(*)::text || ' of 2'
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relname in ('stock_levels','sale_item_profit')
    and c.reloptions::text like '%security_invoker=true%'

  -- 5. Every function exists ---------------------------------------------
  union all
  select 5, 'All 26 functions created',
         count(*) = 26, count(*)::text || ' of 26'
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname in (
    'known_reports','is_owner_user','has_perm','handle_new_user',
    'protect_profiles','stamp_created_by','freeze_product_origin',
    'find_product','audit_trigger','lock_stock','record_sale','receive_stock',
    'adjust_stock','set_employee_access','report_guard','report_inventory',
    'report_sales','report_receiving','report_adjustments','report_movements',
    'report_low_stock','report_valuation','report_profit',
    'report_employee_activity','product_ledger','recent_activity')

  -- 6. THE trigger. Without it, a new sign-in gets no profile and the -----
  --    very first account never becomes the owner.
  union all
  select 6, 'New-user trigger installed on auth.users',
         count(*) = 1, case when count(*) = 1 then 'present' else 'MISSING' end
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'auth' and c.relname = 'users'
    and t.tgname = 'on_auth_user_created' and not t.tgisinternal

  -- 7. The owner-protection trigger --------------------------------------
  union all
  select 7, 'Owner-protection trigger installed on profiles',
         count(*) = 1, case when count(*) = 1 then 'present' else 'MISSING' end
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  where c.relname = 'profiles' and t.tgname = 'profiles_protect' and not t.tgisinternal

  -- 8. Only ONE row can ever be the owner --------------------------------
  union all
  select 8, 'Single-owner index enforced',
         count(*) = 1, case when count(*) = 1 then 'present' else 'MISSING' end
  from pg_indexes
  where schemaname = 'public' and indexname = 'profiles_one_owner'

  -- 9. A visitor who is not signed in can read NOTHING -------------------
  union all
  select 9, 'Anonymous visitors have no access to any table',
         not bool_or(has_table_privilege('anon', 'public.' || t, 'SELECT')),
         'checked 12 tables'
  from unnest(array[
    'profiles','products','product_barcodes','product_costs',
    'stock_receipts','stock_receipt_items','stock_receipt_item_costs',
    'sales','sale_items','sale_item_costs','stock_movements','audit_log']) as t

  -- 10. Nobody signed in can write the ledger directly -------------------
  union all
  select 10, 'Ledger, sales and receipts are not directly writable',
         not bool_or(
           has_table_privilege('authenticated', 'public.' || t, 'INSERT') or
           has_table_privilege('authenticated', 'public.' || t, 'UPDATE') or
           has_table_privilege('authenticated', 'public.' || t, 'DELETE')),
         'checked 8 tables'
  from unnest(array[
    'stock_movements','sales','sale_items','sale_item_costs',
    'stock_receipts','stock_receipt_items','stock_receipt_item_costs',
    'audit_log']) as t

  -- 11. THE escalation wall: no client may write a permission column -----
  union all
  select 11, 'Permission columns are not writable by any signed-in user',
         not bool_or(has_column_privilege('authenticated', 'public.profiles', c, 'UPDATE')),
         'checked is_owner, is_active, all can_*, allowed_reports'
  from unnest(array[
    'is_owner','is_active','can_record_sales','can_receive_stock',
    'can_view_costs','can_edit_products','allowed_reports','email']) as c

  -- 12. ...but your own display name still is ----------------------------
  union all
  select 12, 'Employees can still edit their own display name',
         has_column_privilege('authenticated', 'public.profiles', 'full_name', 'UPDATE'),
         'full_name is writable'

  -- 13. The app can call the functions it needs --------------------------
  union all
  select 13, 'App can call all 19 granted functions',
         bool_and(has_function_privilege('authenticated', f, 'EXECUTE')),
         'checked 19 functions'
  from unnest(array[
    'public.has_perm(text)',
    'public.is_owner_user()',
    'public.known_reports()',
    'public.find_product(text)',
    'public.record_sale(uuid,timestamptz,jsonb,text,text,text)',
    'public.receive_stock(uuid,timestamptz,jsonb,text,text,text,text)',
    'public.adjust_stock(uuid,uuid,integer,text,text,timestamptz)',
    'public.set_employee_access(uuid,boolean,boolean,boolean,boolean,boolean,text[],text)',
    'public.report_inventory(text)',
    'public.report_sales(timestamptz,timestamptz,uuid,text,uuid)',
    'public.report_receiving(timestamptz,timestamptz,uuid,text,uuid)',
    'public.report_adjustments(timestamptz,timestamptz,uuid,text,uuid)',
    'public.report_movements(timestamptz,timestamptz,uuid,text,uuid,text)',
    'public.report_low_stock(text)',
    'public.report_valuation(text)',
    'public.report_profit(timestamptz,timestamptz,uuid,text,uuid)',
    'public.report_employee_activity(timestamptz,timestamptz,uuid)',
    'public.product_ledger(uuid,integer)',
    'public.recent_activity(integer)']) as f

  -- 14. Internal helpers stay internal -----------------------------------
  union all
  select 14, 'Internal helpers are not callable from the app',
         not has_function_privilege('authenticated', 'public.lock_stock(uuid)', 'EXECUTE')
         and not has_function_privilege('authenticated', 'public.report_guard(text)', 'EXECUTE'),
         'lock_stock and report_guard are private'

  -- 15. Policies are in place --------------------------------------------
  union all
  select 15, 'Row Level Security policies created',
         count(*) >= 18, count(*)::text || ' policies'
  from pg_policies where schemaname = 'public'

  -- 16. Nobody has signed in yet (expected before you create the owner) ---
  union all
  select 16, 'Profile table ready',
         true,
         case when count(*) = 0 then 'empty - create your owner account next'
              when count(*) filter (where is_owner) = 1 then
                count(*)::text || ' account(s), owner is set'
              else count(*)::text || ' account(s) but NO OWNER - see ADMIN_GUIDE.md'
         end
  from public.profiles
)
select case when passed then 'PASS' else '**** FAIL ****' end as result,
       name, detail
from checks order by ord;
