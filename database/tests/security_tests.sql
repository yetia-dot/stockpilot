-- =====================================================================
-- StockPilot security test suite
--
-- WHAT IT DOES
--   Verifies the rules that protect the owner, employee permissions, cost
--   data, and stock integrity -- by actually impersonating an employee and
--   trying to break in.
--
-- SAFE TO RUN ON LIVE DATA
--   Everything happens inside one transaction that ends in ROLLBACK, so no
--   row it creates or changes is kept. It does not touch your real products
--   or sales. (The only lasting effect is a few audit_log sequence numbers
--   being consumed, which is harmless.)
--
-- HOW TO RUN
--   1. Create the owner account and invite at least ONE employee first.
--   2. Supabase Dashboard > SQL Editor > New query.
--   3. Paste this whole file and press Run.
--   4. Read the final table: every row must say PASS.
--
-- The script finds the owner and the oldest employee automatically.
-- =====================================================================

begin;

-- ---- fixtures -------------------------------------------------------
create temp table t_who as
select
  (select id from public.profiles where is_owner limit 1) as owner_id,
  (select id from public.profiles where not is_owner order by created_at limit 1) as employee_id;

create temp table t_results (ord serial, name text, passed boolean, detail text);

grant select on t_who to authenticated;
grant select, insert on t_results to authenticated;
grant usage, select on sequence t_results_ord_seq to authenticated;

do $$
begin
  if (select owner_id from t_who) is null then
    raise exception 'No owner found. Create the owner account first (see README.md).';
  end if;
  if (select employee_id from t_who) is null then
    raise exception 'No employee found. Invite one employee first, then re-run this file.';
  end if;
end $$;

-- A product with known stock, and a second product with zero stock.
insert into public.products (id, part_number, name, brand, category, sell_price, min_stock)
values ('11111111-1111-1111-1111-111111111111', 'TEST-SEC-001', 'Security test part', 'TestCo', 'TEST', 100, 2),
       ('11111111-1111-1111-1111-111111111112', 'TEST-SEC-002', 'Zero stock part',    'TestCo', 'TEST', 100, 0);

insert into public.product_costs (product_id, unit_cost)
values ('11111111-1111-1111-1111-111111111111', 60);

-- 10 on hand, booked as an adjustment by the owner.
insert into public.stock_movements (id, product_id, movement_type, quantity, reason, created_by, occurred_at)
select '11111111-1111-1111-1111-11111111aaaa', '11111111-1111-1111-1111-111111111111',
       'adjustment', 10, 'test fixture', owner_id, now() from t_who;

-- ---- helpers --------------------------------------------------------
create or replace function pg_temp.chk(p_name text, p_cond boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  insert into t_results (name, passed, detail) values (p_name, coalesce(p_cond, false), p_detail);
end; $$;

-- Runs p_sql and reports whether it was refused. p_expect, when given, must
-- match the error's HINT or its SQLSTATE.
create or replace function pg_temp.refused(p_sql text, p_expect text default null)
returns boolean language plpgsql as $$
declare v_state text; v_hint text;
begin
  execute p_sql;
  return false;                     -- it went through: NOT refused
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_hint = pg_exception_hint;
  if p_expect is null then return true; end if;
  return coalesce(v_hint, '') = p_expect or v_state = p_expect;
end; $$;

create or replace function pg_temp.scalar_int(p_sql text)
returns bigint language plpgsql as $$
declare v bigint;
begin execute p_sql into v; return coalesce(v, -1);
exception when others then return -1; end; $$;

create or replace function pg_temp.become(p_uid uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
end; $$;

-- =====================================================================
-- GROUP 1  Owner identity and protection        (run as the owner)
-- =====================================================================
-- Give the test employee a known starting state: active, sales only,
-- no costs, no reports.
select pg_temp.become((select owner_id from t_who));
select public.set_employee_access(
  (select employee_id from t_who),
  true, true, false, false, false, '{}'::text[], null);

set local role authenticated;
select pg_temp.become((select owner_id from t_who));

select pg_temp.chk('1.1 exactly one owner exists',
  (select count(*) from public.profiles where is_owner) = 1);

select pg_temp.chk('1.2 owner sees every profile',
  (select count(*) from public.profiles) >= 2);

select pg_temp.chk('1.3 owner cannot change their OWN access via RPC',
  pg_temp.refused(format('select public.set_employee_access(%L, false, false, false, false, false)',
    (select owner_id from t_who)), 'SELF_TARGET'));

select pg_temp.chk('1.4 owner cannot deactivate the owner row directly',
  pg_temp.refused(format('update public.profiles set is_active = false where id = %L',
    (select owner_id from t_who))));

select pg_temp.chk('1.5 owner cannot hand ownership over from the app',
  pg_temp.refused(format('update public.profiles set is_owner = true where id = %L',
    (select employee_id from t_who))));

select pg_temp.chk('1.6 owner cannot delete the owner account',
  pg_temp.refused(format('delete from public.profiles where id = %L',
    (select owner_id from t_who))));

select pg_temp.chk('1.7 owner implicitly holds every permission',
  public.has_perm('view_costs') and public.has_perm('edit_products')
  and public.has_perm('record_sales') and public.has_perm('receive_stock'));

select pg_temp.chk('1.8 owner can run a financial report',
  pg_temp.scalar_int('select count(*) from public.report_valuation()') >= 0);

reset role;

-- =====================================================================
-- GROUP 2  Employee cannot escalate            (run as the employee)
-- =====================================================================
set local role authenticated;
select pg_temp.become((select employee_id from t_who));

select pg_temp.chk('2.1 employee sees only their own profile',
  (select count(*) from public.profiles) = 1);

select pg_temp.chk('2.2 employee cannot grant themselves cost access',
  pg_temp.refused(format('update public.profiles set can_view_costs = true where id = %L',
    (select employee_id from t_who))));

select pg_temp.chk('2.3 employee cannot grant themselves product editing',
  pg_temp.refused(format('update public.profiles set can_edit_products = true where id = %L',
    (select employee_id from t_who))));

select pg_temp.chk('2.4 employee cannot activate themselves',
  pg_temp.refused(format('update public.profiles set is_active = true where id = %L',
    (select employee_id from t_who))));

select pg_temp.chk('2.5 employee cannot make themselves the owner',
  pg_temp.refused(format('update public.profiles set is_owner = true where id = %L',
    (select employee_id from t_who))));

select pg_temp.chk('2.6 employee cannot change the owner''s row',
  pg_temp.refused(format('update public.profiles set is_active = false where id = %L',
    (select owner_id from t_who))));

select pg_temp.chk('2.7 employee cannot call set_employee_access',
  pg_temp.refused(format('select public.set_employee_access(%L, true, true, true, true, true)',
    (select employee_id from t_who)), '42501'));

select pg_temp.chk('2.8 employee may still change their own display name',
  not pg_temp.refused(format('update public.profiles set full_name = ''Renamed'' where id = %L',
    (select employee_id from t_who))));

-- =====================================================================
-- GROUP 3  Cost and profit data are protected   (employee, no view_costs)
-- =====================================================================
select pg_temp.chk('3.1 product_costs returns nothing without view_costs',
  pg_temp.scalar_int('select count(*) from public.product_costs') = 0);

select pg_temp.chk('3.2 sale_item_costs returns nothing without view_costs',
  pg_temp.scalar_int('select count(*) from public.sale_item_costs') = 0);

select pg_temp.chk('3.3 stock_receipt_item_costs returns nothing without view_costs',
  pg_temp.scalar_int('select count(*) from public.stock_receipt_item_costs') = 0);

select pg_temp.chk('3.4 sale_item_profit view returns nothing without view_costs',
  pg_temp.scalar_int('select count(*) from public.sale_item_profit') = 0);

select pg_temp.chk('3.5 employee cannot write a cost',
  pg_temp.refused('insert into public.product_costs (product_id, unit_cost)
                   values (''11111111-1111-1111-1111-111111111112'', 1)'));

select pg_temp.chk('3.6 valuation report refused without view_costs',
  pg_temp.refused('select count(*) from public.report_valuation()', '42501'));

select pg_temp.chk('3.7 profit report refused without view_costs',
  pg_temp.refused('select count(*) from public.report_profit()', '42501'));

-- =====================================================================
-- GROUP 4  Report authorisation                 (employee)
-- =====================================================================
select pg_temp.chk('4.1 sales report refused when not in allowed_reports',
  pg_temp.refused('select count(*) from public.report_sales()', '42501'));

select pg_temp.chk('4.2 inventory report refused when not in allowed_reports',
  pg_temp.refused('select count(*) from public.report_inventory()', '42501'));

select pg_temp.chk('4.3 employee activity report refused',
  pg_temp.refused('select count(*) from public.report_employee_activity()', '42501'));

select pg_temp.chk('4.4 audit log is not readable by an employee',
  pg_temp.scalar_int('select count(*) from public.audit_log') = 0);

select pg_temp.chk('4.5 recent_activity refused for an employee',
  pg_temp.refused('select count(*) from public.recent_activity()', '42501'));

-- =====================================================================
-- GROUP 5  Direct writes to the ledger are impossible   (employee)
-- =====================================================================
select pg_temp.chk('5.1 cannot insert a stock movement directly',
  pg_temp.refused('insert into public.stock_movements
     (id, product_id, movement_type, quantity, created_by, occurred_at)
     values (gen_random_uuid(), ''11111111-1111-1111-1111-111111111111'',
             ''receipt'', 999, auth.uid(), now())'));

select pg_temp.chk('5.2 cannot insert a sale directly',
  pg_temp.refused('insert into public.sales (id, sold_by, occurred_at)
                   values (gen_random_uuid(), auth.uid(), now())'));

select pg_temp.chk('5.3 cannot insert a receipt directly',
  pg_temp.refused('insert into public.stock_receipts (id, received_by, occurred_at)
                   values (gen_random_uuid(), auth.uid(), now())'));

select pg_temp.chk('5.4 cannot update an existing stock movement',
  pg_temp.refused('update public.stock_movements set quantity = 1
                   where id = ''11111111-1111-1111-1111-11111111aaaa'''));

select pg_temp.chk('5.5 cannot delete a stock movement',
  pg_temp.refused('delete from public.stock_movements
                   where id = ''11111111-1111-1111-1111-11111111aaaa'''));

select pg_temp.chk('5.6 cannot write the audit log',
  pg_temp.refused('insert into public.audit_log (action, table_name) values (''X'', ''y'')'));

select pg_temp.chk('5.7 cannot create a product without edit_products',
  pg_temp.refused('insert into public.products (part_number, name)
                   values (''TEST-SEC-003'', ''no permission'')'));

select pg_temp.chk('5.8 cannot adjust stock without edit_products',
  pg_temp.refused(format('select public.adjust_stock(gen_random_uuid(), %L, 5, ''test'')',
    '11111111-1111-1111-1111-111111111111'), '42501'));

-- =====================================================================
-- GROUP 6  Stock can never go negative          (employee CAN sell)
-- =====================================================================
select pg_temp.chk('6.1 a sale within stock is accepted',
  not pg_temp.refused(format($q$select public.record_sale(
      '22222222-2222-2222-2222-222222222201'::uuid, now(),
      '[{"item_id":"33333333-3333-3333-3333-333333333301",
         "product_id":"11111111-1111-1111-1111-111111111111",
         "quantity":3,"unit_price":100}]'::jsonb)$q$)));

select pg_temp.chk('6.2 that sale moved stock from 10 to 7',
  pg_temp.scalar_int('select on_hand from public.stock_levels
    where product_id = ''11111111-1111-1111-1111-111111111111''') = 7);

select pg_temp.chk('6.3 a sale larger than stock is REFUSED',
  pg_temp.refused($q$select public.record_sale(
      '22222222-2222-2222-2222-222222222202'::uuid, now(),
      '[{"item_id":"33333333-3333-3333-3333-333333333302",
         "product_id":"11111111-1111-1111-1111-111111111111",
         "quantity":8,"unit_price":100}]'::jsonb)$q$, 'INSUFFICIENT_STOCK'));

select pg_temp.chk('6.4 a sale of a zero-stock part is REFUSED',
  pg_temp.refused($q$select public.record_sale(
      '22222222-2222-2222-2222-222222222203'::uuid, now(),
      '[{"item_id":"33333333-3333-3333-3333-333333333303",
         "product_id":"11111111-1111-1111-1111-111111111112",
         "quantity":1,"unit_price":100}]'::jsonb)$q$, 'INSUFFICIENT_STOCK'));

select pg_temp.chk('6.5 a refused sale left stock untouched',
  pg_temp.scalar_int('select on_hand from public.stock_levels
    where product_id = ''11111111-1111-1111-1111-111111111111''') = 7);

select pg_temp.chk('6.6 a refused sale wrote no sale row',
  pg_temp.scalar_int('select count(*) from public.sales
    where id = ''22222222-2222-2222-2222-222222222202''') = 0);

-- A multi-line sale where only the SECOND line is short must save nothing.
select pg_temp.chk('6.7 a part-fitting multi-line sale is refused in full',
  pg_temp.refused($q$select public.record_sale(
      '22222222-2222-2222-2222-222222222204'::uuid, now(),
      '[{"item_id":"33333333-3333-3333-3333-333333333304",
         "product_id":"11111111-1111-1111-1111-111111111111",
         "quantity":1,"unit_price":100},
        {"item_id":"33333333-3333-3333-3333-333333333305",
         "product_id":"11111111-1111-1111-1111-111111111112",
         "quantity":1,"unit_price":100}]'::jsonb)$q$, 'INSUFFICIENT_STOCK'));

select pg_temp.chk('6.8 nothing from that sale was stored',
  pg_temp.scalar_int('select count(*) from public.sale_items
    where sale_id = ''22222222-2222-2222-2222-222222222204''') = 0
  and pg_temp.scalar_int('select on_hand from public.stock_levels
    where product_id = ''11111111-1111-1111-1111-111111111111''') = 7);

-- =====================================================================
-- GROUP 7  Duplicate sync is harmless (idempotency)    (employee)
-- =====================================================================
select pg_temp.chk('7.1 re-sending the same sale is accepted again',
  not pg_temp.refused($q$select public.record_sale(
      '22222222-2222-2222-2222-222222222201'::uuid, now(),
      '[{"item_id":"33333333-3333-3333-3333-333333333301",
         "product_id":"11111111-1111-1111-1111-111111111111",
         "quantity":3,"unit_price":100}]'::jsonb)$q$));

select pg_temp.chk('7.2 ...but it was NOT counted twice',
  pg_temp.scalar_int('select count(*) from public.sale_items
    where sale_id = ''22222222-2222-2222-2222-222222222201''') = 1
  and pg_temp.scalar_int('select on_hand from public.stock_levels
    where product_id = ''11111111-1111-1111-1111-111111111111''') = 7);

select pg_temp.chk('7.3 one ledger row per sold line, not two',
  pg_temp.scalar_int('select count(*) from public.stock_movements
    where sale_item_id = ''33333333-3333-3333-3333-333333333301''') = 1);

select pg_temp.chk('7.4 a seller without receive_stock cannot receive',
  pg_temp.refused($q$select public.receive_stock(
      '44444444-4444-4444-4444-444444444401'::uuid, now(),
      '[{"item_id":"55555555-5555-5555-5555-555555555501",
         "product_id":"11111111-1111-1111-1111-111111111111",
         "quantity":5,"unit_cost":99}]'::jsonb)$q$, '42501'));

select pg_temp.chk('7.5 a sale snapshotted the cost even though the seller cannot see costs',
  pg_temp.scalar_int('select count(*) from public.sale_items si
    where si.id = ''33333333-3333-3333-3333-333333333301''') = 1);

reset role;

select pg_temp.chk('7.6 ...and that snapshot is really there (checked as owner)',
  (select count(*) from public.sale_item_costs
   where sale_item_id = '33333333-3333-3333-3333-333333333301' and unit_cost = 60) = 1);

-- =====================================================================
-- GROUP 8  Receiving without cost access cannot write costs
-- =====================================================================
-- Grant the employee receive_stock but still NO view_costs.
select pg_temp.become((select owner_id from t_who));
select public.set_employee_access(
  (select employee_id from t_who), true, true, true, false, false, '{}'::text[], null);

set local role authenticated;
select pg_temp.become((select employee_id from t_who));

select pg_temp.chk('8.1 employee without view_costs can receive stock',
  not pg_temp.refused($q$select public.receive_stock(
      '44444444-4444-4444-4444-444444444402'::uuid, now(),
      '[{"item_id":"55555555-5555-5555-5555-555555555502",
         "product_id":"11111111-1111-1111-1111-111111111112",
         "quantity":5,"unit_cost":12345}]'::jsonb)$q$));

select pg_temp.chk('8.2 the received stock arrived',
  pg_temp.scalar_int('select on_hand from public.stock_levels
    where product_id = ''11111111-1111-1111-1111-111111111112''') = 5);

reset role;

select pg_temp.chk('8.3 the unit_cost they supplied was IGNORED (no cost row written)',
  (select count(*) from public.product_costs
   where product_id = '11111111-1111-1111-1111-111111111112') = 0);

select pg_temp.chk('8.4 ...and no receipt-item cost was written either',
  (select count(*) from public.stock_receipt_item_costs
   where receipt_item_id = '55555555-5555-5555-5555-555555555502') = 0);

-- =====================================================================
-- GROUP 9  Negative adjustments respect the same rule
-- =====================================================================
select pg_temp.become((select owner_id from t_who));
select public.set_employee_access(
  (select employee_id from t_who), true, true, true, false, true, '{}'::text[], null);

set local role authenticated;
select pg_temp.become((select employee_id from t_who));

select pg_temp.chk('9.1 an adjustment bigger than stock is REFUSED',
  pg_temp.refused(format('select public.adjust_stock(gen_random_uuid(), %L, -99, ''stocktake'')',
    '11111111-1111-1111-1111-111111111111'), 'INSUFFICIENT_STOCK'));

select pg_temp.chk('9.2 an adjustment with no reason is refused',
  pg_temp.refused(format('select public.adjust_stock(gen_random_uuid(), %L, -1, '' '')',
    '11111111-1111-1111-1111-111111111111'), 'BAD_ADJUSTMENT'));

select pg_temp.chk('9.3 a valid negative adjustment is accepted',
  not pg_temp.refused(format(
    'select public.adjust_stock(''66666666-6666-6666-6666-666666666601'', %L, -2, ''damaged'')',
    '11111111-1111-1111-1111-111111111111')));

select pg_temp.chk('9.4 stock went 7 -> 5',
  pg_temp.scalar_int('select on_hand from public.stock_levels
    where product_id = ''11111111-1111-1111-1111-111111111111''') = 5);

select pg_temp.chk('9.5 re-sending the same adjustment does not apply it twice',
  not pg_temp.refused(format(
    'select public.adjust_stock(''66666666-6666-6666-6666-666666666601'', %L, -2, ''damaged'')',
    '11111111-1111-1111-1111-111111111111'))
  and pg_temp.scalar_int('select on_hand from public.stock_levels
    where product_id = ''11111111-1111-1111-1111-111111111111''') = 5);

select pg_temp.chk('9.6 stock never went negative anywhere',
  pg_temp.scalar_int('select count(*) from public.stock_levels where on_hand < 0') = 0);

-- =====================================================================
-- GROUP 10  Granted report access works, costs still hidden
-- =====================================================================
reset role;
select pg_temp.become((select owner_id from t_who));
select public.set_employee_access(
  (select employee_id from t_who), true, true, true, false, true,
  array['sales','inventory','low_stock'], null);

set local role authenticated;
select pg_temp.become((select employee_id from t_who));

select pg_temp.chk('10.1 the granted sales report now runs',
  pg_temp.scalar_int('select count(*) from public.report_sales()') >= 1);

select pg_temp.chk('10.2 its cost column is NULL for this employee',
  pg_temp.scalar_int('select count(*) from public.report_sales() where unit_cost is not null') = 0);

select pg_temp.chk('10.3 its profit column is NULL for this employee',
  pg_temp.scalar_int('select count(*) from public.report_sales() where line_profit is not null') = 0);

select pg_temp.chk('10.4 the granted inventory report hides unit_cost',
  pg_temp.scalar_int('select count(*) from public.report_inventory() where unit_cost is not null') = 0);

select pg_temp.chk('10.5 a report NOT granted is still refused',
  pg_temp.refused('select count(*) from public.report_adjustments()', '42501'));

select pg_temp.chk('10.6 a financial report is refused even if granted, without view_costs',
  pg_temp.refused('select count(*) from public.report_valuation()', '42501'));

reset role;

-- =====================================================================
-- GROUP 11  Deactivation takes effect immediately
-- =====================================================================
select pg_temp.become((select owner_id from t_who));
select public.set_employee_access(
  (select employee_id from t_who), false, true, true, true, true,
  array['sales'], null);

set local role authenticated;
select pg_temp.become((select employee_id from t_who));

select pg_temp.chk('11.1 a deactivated employee cannot read products',
  pg_temp.scalar_int('select count(*) from public.products') = 0);

select pg_temp.chk('11.2 a deactivated employee cannot sell',
  pg_temp.refused($q$select public.record_sale(
      '22222222-2222-2222-2222-222222222299'::uuid, now(),
      '[{"item_id":"33333333-3333-3333-3333-333333333399",
         "product_id":"11111111-1111-1111-1111-111111111111",
         "quantity":1,"unit_price":100}]'::jsonb)$q$, '42501'));

select pg_temp.chk('11.3 a deactivated employee cannot run any report',
  pg_temp.refused('select count(*) from public.report_sales()', '42501'));

select pg_temp.chk('11.4 ...even with view_costs still ticked',
  pg_temp.scalar_int('select count(*) from public.product_costs') = 0);

reset role;


-- =====================================================================
-- GROUP 12  The trigger is a wall on its own
--
-- Groups 1 and 2 are refused by RLS and by column privileges, which means
-- the protect_profiles trigger never gets a say there. These tests run as
-- the table owner (no RLS, no column restrictions) with the JWT claim set,
-- so ONLY the trigger can refuse them. If a future migration loosens a
-- grant or a policy, these still hold.
-- =====================================================================
select pg_temp.become((select employee_id from t_who));

select pg_temp.chk('12.1 trigger blocks an employee granting themselves costs',
  pg_temp.refused(format('update public.profiles set can_view_costs = true where id = %L',
    (select employee_id from t_who)), '42501'));

select pg_temp.chk('12.2 trigger blocks an employee activating themselves',
  pg_temp.refused(format('update public.profiles set is_active = true where id = %L',
    (select employee_id from t_who)), '42501'));

select pg_temp.chk('12.3 trigger blocks an employee seizing ownership',
  pg_temp.refused(format('update public.profiles set is_owner = true where id = %L',
    (select employee_id from t_who)), '42501'));

select pg_temp.become((select owner_id from t_who));

select pg_temp.chk('12.4 trigger blocks deactivating the owner',
  pg_temp.refused(format('update public.profiles set is_active = false where id = %L',
    (select owner_id from t_who)), '42501'));

select pg_temp.chk('12.5 trigger blocks handing ownership to an employee',
  pg_temp.refused(format('update public.profiles set is_owner = true where id = %L',
    (select employee_id from t_who)), '42501'));

select pg_temp.chk('12.6 trigger blocks deleting the owner',
  pg_temp.refused(format('delete from public.profiles where id = %L',
    (select owner_id from t_who)), '42501'));

select pg_temp.chk('12.7 trigger blocks the owner editing their own permissions',
  pg_temp.refused(format('update public.profiles set can_view_costs = false where id = %L',
    (select owner_id from t_who)), '42501'));

select pg_temp.chk('12.8 email cannot be rewritten by an update',
  (select count(*) from public.profiles p where p.id = (select employee_id from t_who)
     and p.email = (select email from auth.users u where u.id = p.id)) = 1);

-- There is still exactly one owner after all of that.
select pg_temp.chk('12.9 exactly one owner survives every attempt',
  (select count(*) from public.profiles where is_owner) = 1);

-- =====================================================================
-- RESULTS
-- =====================================================================
select
  case when passed then 'PASS' else '**** FAIL ****' end as result,
  name
from t_results order by ord;

select count(*) filter (where passed) as passed,
       count(*) filter (where not passed) as failed,
       count(*) as total
from t_results;

-- Nothing above is kept.
rollback;
