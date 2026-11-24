-- =====================================================================
-- StockPilot Inventory : Supabase (Postgres) schema, permissions, RPCs
--
-- Run ONCE, in full, in the Supabase SQL Editor on a fresh project.
-- This file is the initial migration. Later changes go in
-- database/migrations/NNNN_description.sql (see database/README.md).
--
-- BEFORE YOU RUN: Supabase Dashboard > Authentication > Sign In / Providers
--   -> turn OFF "Allow new users to sign up".
--   Employees are created only by the owner, through the invite-employee
--   Edge Function.
--
-- DESIGN RULES (these are load-bearing; read before changing anything)
--
--  1. ONE OWNER. public.profiles.is_owner marks exactly one row (enforced
--     by a unique index). The owner implicitly holds every permission, can
--     never be deactivated, demoted, or deleted by any client, and cannot
--     accidentally remove their own access. Ownership is immutable from the
--     client; transferring it is an SQL-Editor-only operation.
--     is_owner is an IDENTITY, not a permission flag.
--
--  2. STOCK IS A LEDGER (stock_movements), append-only. Quantity on hand is
--     always the sum of movements, so two devices syncing offline records
--     never overwrite each other's numbers.
--
--  3. STOCK CAN NEVER GO NEGATIVE. record_sale and adjust_stock take a
--     per-product advisory lock, re-read the ledger inside the transaction,
--     and refuse the write if it would push on-hand below zero. This is
--     atomic and correct under concurrent sales. There is no override, for
--     anyone, including the owner. Direct INSERTs into the ledger are not
--     granted to any client role, so the RPCs are the only write path.
--
--  4. CLIENTS NEVER WRITE sales / receipts / movements / permissions
--     directly. They call the RPCs below, which check permissions and are
--     idempotent (a client-generated UUID makes a retried sync a no-op).
--
--  5. COSTS AND PROFIT live in separate tables readable only with
--     can_view_costs, and every report RPC nulls cost columns server-side
--     for employees without it. Hiding columns in the UI is not relied on.
--
--  6. REPORT ACCESS is explicit: profiles.allowed_reports lists the report
--     slugs an employee may run. The owner may run all of them. Financial
--     reports additionally require can_view_costs.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- 1. Employees, the owner, and permissions
-- ---------------------------------------------------------------------

-- Report slugs usable in profiles.allowed_reports. Keep in sync with the
-- report_* functions in section 8.
create or replace function public.known_reports()
returns text[] language sql immutable as $$
  select array['inventory','sales','receiving','adjustments','movements',
               'low_stock','valuation','profit','employee_activity']::text[];
$$;

create table public.profiles (
  id                 uuid primary key references auth.users(id) on delete cascade,
  email              text not null,
  full_name          text not null default '',
  -- IDENTITY of the single owner/administrator. Not a permission flag.
  is_owner           boolean not null default false,
  is_active          boolean not null default false,   -- must be activated by the owner
  can_record_sales   boolean not null default false,
  can_receive_stock  boolean not null default false,
  can_view_costs     boolean not null default false,   -- costs AND profit
  can_edit_products  boolean not null default false,   -- also stock adjustments
  -- Reports this employee may run. The owner may run everything.
  allowed_reports    text[] not null default '{}',
  invited_at         timestamptz,
  created_at         timestamptz not null default now(),
  constraint profiles_allowed_reports_known
    check (allowed_reports <@ public.known_reports())
);

-- Exactly one owner, ever.
create unique index profiles_one_owner on public.profiles ((1)) where is_owner;
create index profiles_active_idx on public.profiles (is_active);

-- True only for the single active owner. SECURITY DEFINER so it can read
-- profiles without recursing through profiles' own RLS.
create or replace function public.is_owner_user()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((
    select p.is_owner and p.is_active from public.profiles p where p.id = auth.uid()
  ), false);
$$;

-- Permission check used by every policy and RPC. The owner implicitly has
-- every permission, so the owner can never lock themselves out.
create or replace function public.has_perm(perm text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((
    select case
      when not p.is_active then false
      when p.is_owner     then true
      else case perm
        when 'active'        then true
        when 'record_sales'  then p.can_record_sales
        when 'receive_stock' then p.can_receive_stock
        when 'view_costs'    then p.can_view_costs
        when 'edit_products' then p.can_edit_products
        else false
      end
    end
    from public.profiles p where p.id = auth.uid()
  ), false);
$$;

-- New auth user -> profile row. The FIRST user becomes the owner, fully
-- active with every permission. Everyone after starts INACTIVE with no
-- permissions and no reports until the owner activates them.
-- The advisory lock closes the race when two accounts are created at once.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
declare is_first boolean;
begin
  perform pg_advisory_xact_lock(hashtext('stockpilot:owner_bootstrap'));
  is_first := not exists (select 1 from public.profiles where is_owner);
  insert into public.profiles (
    id, email, full_name, is_owner, is_active,
    can_record_sales, can_receive_stock, can_view_costs, can_edit_products,
    allowed_reports, invited_at
  ) values (
    new.id,
    new.email,
    coalesce(nullif(trim(new.raw_user_meta_data->>'full_name'), ''), ''),
    is_first, is_first,
    is_first, is_first, is_first, is_first,
    case when is_first then public.known_reports() else '{}'::text[] end,
    case when is_first then null else now() end
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Protects the owner and blocks privilege self-escalation.
--
-- From any client (auth.uid() is not null) this trigger makes it impossible
-- to: delete the owner, deactivate the owner, change who the owner is, or
-- change your OWN access (is_active / can_* / allowed_reports). Changing
-- your own full_name is always allowed.
--
-- When auth.uid() is null the caller is a trusted server-side context (the
-- Supabase SQL Editor or the service role), which is the documented escape
-- hatch for transferring ownership. See ADMIN_GUIDE.md.
create or replace function public.protect_profiles()
returns trigger language plpgsql security definer set search_path = public as $$
declare acting uuid := auth.uid();
begin
  if tg_op = 'DELETE' then
    if old.is_owner and acting is not null then
      raise exception 'The owner account cannot be deleted' using errcode = '42501';
    end if;
    return old;
  end if;

  if acting is not null then
    if new.is_owner is distinct from old.is_owner then
      raise exception 'Ownership cannot be changed from the app' using errcode = '42501';
    end if;
    if old.is_owner and not new.is_active then
      raise exception 'The owner account cannot be deactivated' using errcode = '42501';
    end if;
    if old.id = acting and (
         new.is_active        is distinct from old.is_active
      or new.can_record_sales  is distinct from old.can_record_sales
      or new.can_receive_stock is distinct from old.can_receive_stock
      or new.can_view_costs    is distinct from old.can_view_costs
      or new.can_edit_products is distinct from old.can_edit_products
      or new.allowed_reports   is distinct from old.allowed_reports
    ) then
      raise exception 'You cannot change your own permissions' using errcode = '42501';
    end if;
  end if;

  -- email and created_at are never client-editable
  new.email      := old.email;
  new.created_at := old.created_at;
  return new;
end;
$$;

create trigger profiles_protect
  before update or delete on public.profiles
  for each row execute function public.protect_profiles();

-- ---------------------------------------------------------------------
-- 2. Products, barcodes, costs
-- ---------------------------------------------------------------------
create table public.products (
  id                uuid primary key default gen_random_uuid(),
  part_number       text not null check (length(trim(part_number)) > 0),
  part_number_norm  text generated always as
                      (upper(regexp_replace(part_number, '[^A-Za-z0-9]', '', 'g'))) stored,
  name              text not null check (length(trim(name)) > 0),
  brand             text,
  category          text,
  vehicle_fitment   text,           -- free text: "Toyota Corolla 2008-2013"
  shelf_location    text,
  sell_price        numeric(12,2) not null default 0 check (sell_price >= 0),
  min_stock         integer not null default 0 check (min_stock >= 0),
  is_active         boolean not null default true,   -- archive, never hard-delete
  created_by        uuid references public.profiles(id),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (part_number_norm)
);
create index products_category_idx on public.products (category);
create index products_active_idx on public.products (is_active);

create table public.product_barcodes (
  barcode     text primary key check (length(trim(barcode)) > 0),
  product_id  uuid not null references public.products(id) on delete cascade,
  created_by  uuid references public.profiles(id),
  created_at  timestamptz not null default now()
);
create index product_barcodes_product_idx on public.product_barcodes (product_id);

-- SENSITIVE: purchase cost. Method: LAST RECEIVED COST (receive_stock
-- overwrites this with the most recent unit_cost). A sale snapshots this
-- value into sale_item_costs, so historical profit never shifts later.
-- Separate table so it can carry its own, stricter policy.
create table public.product_costs (
  product_id  uuid primary key references public.products(id) on delete cascade,
  unit_cost   numeric(12,2) not null check (unit_cost >= 0),
  updated_at  timestamptz not null default now()
);

-- created_by / audit columns are stamped server-side so a client cannot
-- attribute its writes to somebody else.
create or replace function public.stamp_created_by()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null then new.created_by := auth.uid(); end if;
  new.created_at := now();
  return new;
end;
$$;

create trigger products_stamp before insert on public.products
  for each row execute function public.stamp_created_by();
create trigger barcodes_stamp before insert on public.product_barcodes
  for each row execute function public.stamp_created_by();

-- products.created_by and created_at are immutable once set.
create or replace function public.freeze_product_origin()
returns trigger language plpgsql as $$
begin
  new.created_by := old.created_by;
  new.created_at := old.created_at;
  new.updated_at := now();
  return new;
end;
$$;

create trigger products_touch before update on public.products
  for each row execute function public.freeze_product_origin();

-- Scan or type a code: matches an exact barcode, or a part number ignoring
-- spaces / dashes / case. Runs as the caller, so RLS applies.
create or replace function public.find_product(code text)
returns setof public.products
language sql stable set search_path = public as $$
  select p.* from public.products p
  where p.is_active and (
    p.id in (select b.product_id from public.product_barcodes b where b.barcode = trim(code))
    or p.part_number_norm = upper(regexp_replace(code, '[^A-Za-z0-9]', '', 'g'))
  );
$$;

-- ---------------------------------------------------------------------
-- 3. Receipts, sales, and the stock ledger
-- ---------------------------------------------------------------------
create table public.stock_receipts (
  id           uuid primary key,                       -- client-generated
  received_by  uuid not null references public.profiles(id),
  supplier     text,
  reference    text,                                   -- supplier invoice no.
  note         text,
  device_id    text,
  occurred_at  timestamptz not null,                   -- device clock (untrusted)
  created_at   timestamptz not null default now()      -- server clock
);
create index stock_receipts_occurred_idx on public.stock_receipts (occurred_at desc);
create index stock_receipts_by_idx on public.stock_receipts (received_by);

create table public.stock_receipt_items (
  id          uuid primary key,                        -- client-generated
  receipt_id  uuid not null references public.stock_receipts(id) on delete cascade,
  product_id  uuid not null references public.products(id),
  quantity    integer not null check (quantity > 0)
);
create index stock_receipt_items_receipt_idx on public.stock_receipt_items (receipt_id);
create index stock_receipt_items_product_idx on public.stock_receipt_items (product_id);

-- SENSITIVE
create table public.stock_receipt_item_costs (
  receipt_item_id uuid primary key references public.stock_receipt_items(id) on delete cascade,
  unit_cost       numeric(12,2) not null check (unit_cost >= 0)
);

create table public.sales (
  id             uuid primary key,                     -- client-generated
  sold_by        uuid not null references public.profiles(id),
  customer_name  text,
  note           text,
  device_id      text,
  occurred_at    timestamptz not null,
  created_at     timestamptz not null default now()
);
create index sales_occurred_idx on public.sales (occurred_at desc);
create index sales_by_idx on public.sales (sold_by);

create table public.sale_items (
  id          uuid primary key,                        -- client-generated
  sale_id     uuid not null references public.sales(id) on delete cascade,
  product_id  uuid not null references public.products(id),
  quantity    integer not null check (quantity > 0),
  unit_price  numeric(12,2) not null check (unit_price >= 0)
);
create index sale_items_sale_idx on public.sale_items (sale_id);
create index sale_items_product_idx on public.sale_items (product_id);

-- SENSITIVE: cost snapshot at the moment of sale, used for profit.
create table public.sale_item_costs (
  sale_item_id uuid primary key references public.sale_items(id) on delete cascade,
  unit_cost    numeric(12,2) not null check (unit_cost >= 0)
);

-- The ledger. Append-only: no update/delete policies, no write privileges.
create table public.stock_movements (
  id               uuid primary key,                   -- client-generated
  product_id       uuid not null references public.products(id),
  movement_type    text not null check (movement_type in ('receipt','sale','adjustment')),
  quantity         integer not null check (quantity <> 0),   -- + in, - out
  sale_item_id     uuid references public.sale_items(id),
  receipt_item_id  uuid references public.stock_receipt_items(id),
  reason           text,
  created_by       uuid not null references public.profiles(id),
  device_id        text,
  occurred_at      timestamptz not null,
  created_at       timestamptz not null default now(),
  check (movement_type <> 'receipt' or quantity > 0),
  check (movement_type <> 'sale'    or quantity < 0),
  check (movement_type <> 'adjustment' or (reason is not null and length(trim(reason)) > 0))
);
-- Covering index for the on-hand sum, which runs inside every sale.
create index stock_movements_product_qty_idx on public.stock_movements (product_id) include (quantity);
create index stock_movements_occurred_idx on public.stock_movements (occurred_at desc);
create index stock_movements_by_idx on public.stock_movements (created_by);
create index stock_movements_type_idx on public.stock_movements (movement_type);

-- Current quantity on hand, derived from the ledger.
-- security_invoker = the caller's RLS applies to the underlying tables.
create view public.stock_levels with (security_invoker = true) as
select
  p.id as product_id,
  p.part_number,
  p.name,
  p.min_stock,
  coalesce(sum(m.quantity), 0)::integer as on_hand,
  coalesce(sum(m.quantity), 0) < 0 as is_oversold,   -- must never happen; kept as an alarm
  coalesce(sum(m.quantity), 0) <= p.min_stock as is_low
from public.products p
left join public.stock_movements m on m.product_id = p.id
where p.is_active
group by p.id;

-- Profit per sold line. Inner join to a cost-restricted table, so an
-- employee without can_view_costs sees zero rows.
create view public.sale_item_profit with (security_invoker = true) as
select
  s.id as sale_id,
  s.occurred_at,
  s.sold_by,
  si.id as sale_item_id,
  si.product_id,
  si.quantity,
  si.unit_price,
  c.unit_cost,
  (si.unit_price - c.unit_cost) * si.quantity as profit
from public.sale_items si
join public.sales s on s.id = si.sale_id
join public.sale_item_costs c on c.sale_item_id = si.id;

-- ---------------------------------------------------------------------
-- 4. Audit log
-- ---------------------------------------------------------------------
create table public.audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_id    uuid,
  action      text not null,       -- INSERT / UPDATE / DELETE
  table_name  text not null,
  record_id   text,
  old_data    jsonb,
  new_data    jsonb
);
create index audit_log_at_idx on public.audit_log (at desc);
create index audit_log_actor_idx on public.audit_log (actor_id);
create index audit_log_table_idx on public.audit_log (table_name);

-- Pass 'redact' as the trigger argument for cost tables: the fact that a
-- cost changed is logged, the amounts are not, so the log cannot leak them.
create or replace function public.audit_trigger()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  redact boolean := (tg_nargs > 0 and tg_argv[0] = 'redact');
  r jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
begin
  insert into public.audit_log (actor_id, action, table_name, record_id, old_data, new_data)
  values (
    auth.uid(), tg_op, tg_table_name,
    coalesce(r->>'id', r->>'product_id', r->>'barcode', r->>'receipt_item_id', r->>'sale_item_id'),
    case when redact or tg_op = 'INSERT' then null else to_jsonb(old) end,
    case when redact or tg_op = 'DELETE' then null else to_jsonb(new) end
  );
  return null;
end;
$$;

create trigger audit_profiles  after insert or update or delete on public.profiles
  for each row execute function public.audit_trigger();
create trigger audit_products  after insert or update or delete on public.products
  for each row execute function public.audit_trigger();
create trigger audit_barcodes  after insert or update or delete on public.product_barcodes
  for each row execute function public.audit_trigger();
create trigger audit_costs     after insert or update or delete on public.product_costs
  for each row execute function public.audit_trigger('redact');
create trigger audit_sales     after insert or update or delete on public.sales
  for each row execute function public.audit_trigger();
create trigger audit_receipts  after insert or update or delete on public.stock_receipts
  for each row execute function public.audit_trigger();
create trigger audit_movements after insert or update or delete on public.stock_movements
  for each row execute function public.audit_trigger();

-- ---------------------------------------------------------------------
-- 5. Row Level Security  (default deny; allow only what is listed)
-- ---------------------------------------------------------------------
alter table public.profiles                 enable row level security;
alter table public.products                 enable row level security;
alter table public.product_barcodes         enable row level security;
alter table public.product_costs            enable row level security;
alter table public.stock_receipts           enable row level security;
alter table public.stock_receipt_items      enable row level security;
alter table public.stock_receipt_item_costs enable row level security;
alter table public.sales                    enable row level security;
alter table public.sale_items               enable row level security;
alter table public.sale_item_costs          enable row level security;
alter table public.stock_movements          enable row level security;
alter table public.audit_log                enable row level security;

-- profiles: you see yourself; the owner sees everyone. You may edit only
-- your own row, and only full_name is granted (see section 6). Permissions
-- are changed exclusively through set_employee_access().
create policy profiles_select on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_owner_user());
create policy profiles_update_self on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
-- (no insert/delete policies: rows come from the auth trigger)

-- products and barcodes: any active employee reads; edit_products writes.
create policy products_select on public.products for select to authenticated
  using (public.has_perm('active'));
create policy products_insert on public.products for insert to authenticated
  with check (public.has_perm('edit_products'));
create policy products_update on public.products for update to authenticated
  using (public.has_perm('edit_products'))
  with check (public.has_perm('edit_products'));

create policy barcodes_select on public.product_barcodes for select to authenticated
  using (public.has_perm('active'));
create policy barcodes_insert on public.product_barcodes for insert to authenticated
  with check (public.has_perm('edit_products'));
create policy barcodes_delete on public.product_barcodes for delete to authenticated
  using (public.has_perm('edit_products'));

-- costs: only cost viewers read; changing needs cost access AND product edit.
create policy costs_select on public.product_costs for select to authenticated
  using (public.has_perm('view_costs'));
create policy costs_write on public.product_costs for all to authenticated
  using (public.has_perm('view_costs') and public.has_perm('edit_products'))
  with check (public.has_perm('view_costs') and public.has_perm('edit_products'));

create policy sale_item_costs_select on public.sale_item_costs for select to authenticated
  using (public.has_perm('view_costs'));
create policy receipt_item_costs_select on public.stock_receipt_item_costs for select to authenticated
  using (public.has_perm('view_costs'));

-- ledger and documents: any active employee reads; writes only via RPC.
create policy receipts_select      on public.stock_receipts      for select to authenticated using (public.has_perm('active'));
create policy receipt_items_select on public.stock_receipt_items for select to authenticated using (public.has_perm('active'));
create policy sales_select         on public.sales               for select to authenticated using (public.has_perm('active'));
create policy sale_items_select    on public.sale_items          for select to authenticated using (public.has_perm('active'));
create policy movements_select     on public.stock_movements     for select to authenticated using (public.has_perm('active'));

-- audit log: owner reads; nobody writes directly.
create policy audit_select on public.audit_log for select to authenticated
  using (public.is_owner_user());

-- ---------------------------------------------------------------------
-- 6. Table privileges
--
-- RLS is the main wall. These GRANTs are a second, independent one: even a
-- policy mistake cannot let a client write a table it has no privilege on.
-- Supabase grants ALL to anon/authenticated by default, so revoke first and
-- then hand back exactly what the app needs.
-- ---------------------------------------------------------------------
revoke all on all tables in schema public from anon, authenticated;

-- anon (not signed in) gets nothing at all.

grant select on
  public.profiles, public.products, public.product_barcodes, public.product_costs,
  public.stock_receipts, public.stock_receipt_items, public.stock_receipt_item_costs,
  public.sales, public.sale_items, public.sale_item_costs,
  public.stock_movements, public.audit_log,
  public.stock_levels, public.sale_item_profit
to authenticated;

grant insert, update on public.products          to authenticated;  -- RLS: edit_products
grant insert, delete on public.product_barcodes  to authenticated;  -- RLS: edit_products
grant insert, update, delete on public.product_costs to authenticated; -- RLS: view_costs + edit_products

-- Only your own display name is directly writable. is_owner, is_active,
-- can_*, allowed_reports, email and created_at have NO update privilege for
-- any client role, on any row.
grant update (full_name) on public.profiles to authenticated;

-- No client role may ever write the ledger, sales, receipts or audit log.
-- (Covered by the blanket revoke above; stated here so it is explicit.)
revoke insert, update, delete on
  public.stock_receipts, public.stock_receipt_items, public.stock_receipt_item_costs,
  public.sales, public.sale_items, public.sale_item_costs,
  public.stock_movements, public.audit_log
from anon, authenticated;

-- ---------------------------------------------------------------------
-- 7. RPCs: the only way to record sales, receipts, adjustments, and to
--    change an employee's access.
--    All are idempotent: re-sending the same client UUID changes nothing.
--
--    Error contract for the app (PostgREST maps these to HTTP status):
--      errcode 42501                 -> 403, "not allowed"       (permanent)
--      errcode P0001 + hint          -> 400, validation          (permanent)
--        hint 'INSUFFICIENT_STOCK'   -> blocked by rule 3
--        hint 'ID_IN_USE'            -> that client UUID belongs to someone else
-- ---------------------------------------------------------------------

-- Locks this product's stock for the rest of the transaction and returns the
-- current on-hand quantity. Callers MUST lock products in ascending
-- product_id order so concurrent multi-line sales cannot deadlock.
create or replace function public.lock_stock(p_product_id uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare v integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('stockpilot:stock:' || p_product_id::text, 0));
  select coalesce(sum(quantity), 0)::integer into v
    from public.stock_movements where product_id = p_product_id;
  return v;
end;
$$;

-- p_items: [{"item_id":"<uuid>","product_id":"<uuid>","quantity":2,"unit_price":450}]
create or replace function public.record_sale(
  p_sale_id      uuid,
  p_occurred_at  timestamptz,
  p_items        jsonb,
  p_customer     text default null,
  p_note         text default null,
  p_device_id    text default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  existing_owner uuid;
  r              record;
  v_on_hand      integer;
  v_label        text;
begin
  if not public.has_perm('record_sales') then
    raise exception 'You are not allowed to record sales' using errcode = '42501';
  end if;

  -- Idempotency. The advisory lock serialises two simultaneous retries of
  -- the same sale, so one records it and the other sees it and returns.
  perform pg_advisory_xact_lock(hashtextextended('stockpilot:sale:' || p_sale_id::text, 0));
  select sold_by into existing_owner from public.sales where id = p_sale_id;
  if found then
    if existing_owner <> auth.uid() then
      raise exception 'That sale reference is already used'
        using errcode = 'P0001', hint = 'ID_IN_USE';
    end if;
    return p_sale_id;                            -- already synced: no-op
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'A sale needs at least one item'
      using errcode = 'P0001', hint = 'NO_ITEMS';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(p_items)
      as i(item_id uuid, product_id uuid, quantity int, unit_price numeric)
    where i.item_id is null or i.product_id is null
       or i.quantity is null or i.quantity < 1
       or i.unit_price is null or i.unit_price < 0
  ) then
    raise exception 'Every sale line needs a product, a quantity of 1 or more, and a price'
      using errcode = 'P0001', hint = 'BAD_ITEMS';
  end if;

  -- RULE 3: never let stock go negative. Lock each product (ascending id,
  -- so concurrent sales cannot deadlock), re-read the ledger inside this
  -- transaction, and refuse the whole sale if any line does not fit.
  for r in
    select i.product_id, sum(i.quantity)::integer as qty
    from jsonb_to_recordset(p_items)
      as i(item_id uuid, product_id uuid, quantity int, unit_price numeric)
    group by i.product_id
    order by i.product_id
  loop
    v_on_hand := public.lock_stock(r.product_id);
    if v_on_hand < r.qty then
      select coalesce(p.part_number, '?') || ' ' || coalesce(p.name, '')
        into v_label from public.products p where p.id = r.product_id;
      raise exception 'Not enough stock for %: % in stock, % requested',
            coalesce(trim(v_label), r.product_id::text), v_on_hand, r.qty
        using errcode = 'P0001',
              hint    = 'INSUFFICIENT_STOCK',
              detail  = format('product_id=%s;on_hand=%s;requested=%s',
                               r.product_id, v_on_hand, r.qty);
    end if;
  end loop;

  insert into public.sales (id, sold_by, customer_name, note, device_id, occurred_at)
  values (p_sale_id, auth.uid(), p_customer, p_note, p_device_id, p_occurred_at);

  insert into public.sale_items (id, sale_id, product_id, quantity, unit_price)
  select i.item_id, p_sale_id, i.product_id, i.quantity, i.unit_price
  from jsonb_to_recordset(p_items)
       as i(item_id uuid, product_id uuid, quantity int, unit_price numeric);

  insert into public.stock_movements
    (id, product_id, movement_type, quantity, sale_item_id, created_by, device_id, occurred_at)
  select gen_random_uuid(), si.product_id, 'sale', -si.quantity, si.id,
         auth.uid(), p_device_id, p_occurred_at
  from public.sale_items si where si.sale_id = p_sale_id;

  -- Cost snapshot for later profit reports. Taken regardless of the
  -- seller's own cost permission (they never see it), and frozen here so
  -- later cost changes cannot rewrite historical profit.
  insert into public.sale_item_costs (sale_item_id, unit_cost)
  select si.id, pc.unit_cost
  from public.sale_items si
  join public.product_costs pc on pc.product_id = si.product_id
  where si.sale_id = p_sale_id;

  return p_sale_id;
end;
$$;

-- p_items: [{"item_id":"<uuid>","product_id":"<uuid>","quantity":10,"unit_cost":120}]
-- unit_cost is optional and is silently ignored for employees without
-- can_view_costs, so they can receive stock without touching cost data.
create or replace function public.receive_stock(
  p_receipt_id   uuid,
  p_occurred_at  timestamptz,
  p_items        jsonb,
  p_supplier     text default null,
  p_reference    text default null,
  p_note         text default null,
  p_device_id    text default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare existing_owner uuid;
begin
  if not public.has_perm('receive_stock') then
    raise exception 'You are not allowed to receive stock' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('stockpilot:receipt:' || p_receipt_id::text, 0));
  select received_by into existing_owner from public.stock_receipts where id = p_receipt_id;
  if found then
    if existing_owner <> auth.uid() then
      raise exception 'That receipt reference is already used'
        using errcode = 'P0001', hint = 'ID_IN_USE';
    end if;
    return p_receipt_id;
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'A receipt needs at least one item'
      using errcode = 'P0001', hint = 'NO_ITEMS';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(p_items)
      as i(item_id uuid, product_id uuid, quantity int, unit_cost numeric)
    where i.item_id is null or i.product_id is null
       or i.quantity is null or i.quantity < 1
       or (i.unit_cost is not null and i.unit_cost < 0)
  ) then
    raise exception 'Every received line needs a product and a quantity of 1 or more'
      using errcode = 'P0001', hint = 'BAD_ITEMS';
  end if;

  insert into public.stock_receipts
    (id, received_by, supplier, reference, note, device_id, occurred_at)
  values (p_receipt_id, auth.uid(), p_supplier, p_reference, p_note, p_device_id, p_occurred_at);

  insert into public.stock_receipt_items (id, receipt_id, product_id, quantity)
  select i.item_id, p_receipt_id, i.product_id, i.quantity
  from jsonb_to_recordset(p_items)
       as i(item_id uuid, product_id uuid, quantity int, unit_cost numeric);

  insert into public.stock_movements
    (id, product_id, movement_type, quantity, receipt_item_id, created_by, device_id, occurred_at)
  select gen_random_uuid(), ri.product_id, 'receipt', ri.quantity, ri.id,
         auth.uid(), p_device_id, p_occurred_at
  from public.stock_receipt_items ri where ri.receipt_id = p_receipt_id;

  if public.has_perm('view_costs') then
    insert into public.stock_receipt_item_costs (receipt_item_id, unit_cost)
    select i.item_id, i.unit_cost
    from jsonb_to_recordset(p_items)
         as i(item_id uuid, product_id uuid, quantity int, unit_cost numeric)
    where i.unit_cost is not null;

    -- COST METHOD: last received cost. The most recent unit_cost on this
    -- receipt becomes the product's current cost. Past sales keep the cost
    -- snapshot they were recorded with, so history never changes.
    insert into public.product_costs (product_id, unit_cost)
    select distinct on (i.product_id) i.product_id, i.unit_cost
    from jsonb_to_recordset(p_items)
         as i(item_id uuid, product_id uuid, quantity int, unit_cost numeric)
    where i.unit_cost is not null
    order by i.product_id, i.item_id
    on conflict (product_id)
      do update set unit_cost = excluded.unit_cost, updated_at = now();
  end if;

  return p_receipt_id;
end;
$$;

-- Manual correction (stocktake, damage, write-off).
-- p_delta is signed: +3 adds three, -2 removes two. A reason is mandatory.
-- A negative adjustment is subject to RULE 3 like a sale: it can never push
-- on-hand below zero.
create or replace function public.adjust_stock(
  p_movement_id  uuid,
  p_product_id   uuid,
  p_delta        integer,
  p_reason       text,
  p_device_id    text default null,
  p_occurred_at  timestamptz default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_on_hand integer;
  v_label   text;
begin
  if not public.has_perm('edit_products') then
    raise exception 'You are not allowed to adjust stock' using errcode = '42501';
  end if;

  -- Idempotency first: a retried adjustment must not be re-validated.
  perform pg_advisory_xact_lock(hashtextextended('stockpilot:mov:' || p_movement_id::text, 0));
  if exists (select 1 from public.stock_movements where id = p_movement_id) then
    return p_movement_id;
  end if;

  if p_delta is null or p_delta = 0 or p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'An adjustment needs a non-zero quantity and a reason'
      using errcode = 'P0001', hint = 'BAD_ADJUSTMENT';
  end if;

  if p_delta < 0 then
    v_on_hand := public.lock_stock(p_product_id);
    if v_on_hand + p_delta < 0 then
      select coalesce(p.part_number, '?') || ' ' || coalesce(p.name, '')
        into v_label from public.products p where p.id = p_product_id;
      raise exception 'Cannot remove % from %: only % in stock',
            abs(p_delta), coalesce(trim(v_label), p_product_id::text), v_on_hand
        using errcode = 'P0001',
              hint    = 'INSUFFICIENT_STOCK',
              detail  = format('product_id=%s;on_hand=%s;requested=%s',
                               p_product_id, v_on_hand, abs(p_delta));
    end if;
  end if;

  insert into public.stock_movements
    (id, product_id, movement_type, quantity, reason, created_by, device_id, occurred_at)
  values (p_movement_id, p_product_id, 'adjustment', p_delta, trim(p_reason),
          auth.uid(), p_device_id, coalesce(p_occurred_at, now()));

  return p_movement_id;
end;
$$;

-- The ONLY way an employee's access changes. Owner only. The owner cannot
-- target their own row, so they can never remove their own access, and
-- nobody can grant themselves anything.
create or replace function public.set_employee_access(
  p_user_id           uuid,
  p_is_active         boolean,
  p_can_record_sales  boolean,
  p_can_receive_stock boolean,
  p_can_view_costs    boolean,
  p_can_edit_products boolean,
  p_allowed_reports   text[] default '{}',
  p_full_name         text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare bad text[];
begin
  if not public.is_owner_user() then
    raise exception 'Only the owner can change employee access' using errcode = '42501';
  end if;
  if p_user_id is null then
    raise exception 'Which employee?' using errcode = 'P0001', hint = 'NO_TARGET';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'You cannot change your own access'
      using errcode = 'P0001', hint = 'SELF_TARGET';
  end if;
  if exists (select 1 from public.profiles where id = p_user_id and is_owner) then
    raise exception 'The owner account cannot be changed here'
      using errcode = '42501';
  end if;
  if not exists (select 1 from public.profiles where id = p_user_id) then
    raise exception 'That employee was not found' using errcode = 'P0001', hint = 'NOT_FOUND';
  end if;

  select array_agg(x) into bad
  from unnest(coalesce(p_allowed_reports, '{}'::text[])) as x
  where not (x = any (public.known_reports()));
  if bad is not null then
    raise exception 'Unknown report(s): %', array_to_string(bad, ', ')
      using errcode = 'P0001', hint = 'BAD_REPORT';
  end if;

  update public.profiles set
    is_active         = coalesce(p_is_active, false),
    can_record_sales  = coalesce(p_can_record_sales, false),
    can_receive_stock = coalesce(p_can_receive_stock, false),
    can_view_costs    = coalesce(p_can_view_costs, false),
    can_edit_products = coalesce(p_can_edit_products, false),
    allowed_reports   = coalesce(p_allowed_reports, '{}'::text[]),
    full_name         = coalesce(nullif(trim(p_full_name), ''), full_name)
  where id = p_user_id;
end;
$$;

-- ---------------------------------------------------------------------
-- 8. Reports
--
-- Authorisation is enforced HERE, not in the UI, and not in the export
-- code. The owner may run every report. An employee may run only the
-- slugs listed in their profiles.allowed_reports. Cost and profit columns
-- are additionally gated on can_view_costs and come back NULL without it,
-- so an employee cannot obtain them through a direct API call or an export.
-- ---------------------------------------------------------------------
create or replace function public.report_guard(p_report text)
returns void language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_owner_user() then return; end if;              -- owner: everything
  if not public.has_perm('active') then
    raise exception 'Your account is not active' using errcode = '42501';
  end if;
  if p_report = 'employee_activity' then
    raise exception 'Only the owner can see employee activity' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p_report = any (p.allowed_reports)
  ) then
    raise exception 'You are not allowed to run the % report', p_report
      using errcode = '42501';
  end if;
  if p_report in ('valuation','profit') and not public.has_perm('view_costs') then
    raise exception 'That report contains cost information you are not allowed to see'
      using errcode = '42501';
  end if;
end;
$$;

-- 1. Complete inventory ------------------------------------------------
create or replace function public.report_inventory(p_category text default null)
returns table (
  part_number text, name text, brand text, category text, vehicle_fitment text,
  shelf_location text, on_hand integer, min_stock integer, is_low boolean,
  sell_price numeric, stock_retail_value numeric,
  unit_cost numeric, stock_cost_value numeric, product_id uuid
) language plpgsql stable security definer set search_path = public as $$
declare v_costs boolean;
begin
  perform public.report_guard('inventory');
  v_costs := public.has_perm('view_costs');
  return query
  select p.part_number, p.name, p.brand, p.category, p.vehicle_fitment,
         p.shelf_location, coalesce(m.on_hand, 0), p.min_stock,
         coalesce(m.on_hand, 0) <= p.min_stock,
         p.sell_price,
         round(coalesce(m.on_hand, 0) * p.sell_price, 2),
         case when v_costs then pc.unit_cost end,
         case when v_costs then round(coalesce(m.on_hand, 0) * coalesce(pc.unit_cost, 0), 2) end,
         p.id
  from public.products p
  left join (select sm.product_id, sum(sm.quantity)::integer as on_hand
             from public.stock_movements sm group by sm.product_id) m on m.product_id = p.id
  left join public.product_costs pc on pc.product_id = p.id
  where p.is_active and (p_category is null or p.category = p_category)
  order by p.part_number;
end;
$$;

-- 2. Sales -------------------------------------------------------------
create or replace function public.report_sales(
  p_from timestamptz default null, p_to timestamptz default null,
  p_product uuid default null, p_category text default null,
  p_employee uuid default null
) returns table (
  occurred_at timestamptz, recorded_at timestamptz, sale_ref uuid,
  employee text, customer_name text, note text,
  part_number text, product_name text, category text,
  quantity integer, unit_price numeric, line_total numeric,
  unit_cost numeric, line_cost numeric, line_profit numeric
) language plpgsql stable security definer set search_path = public as $$
declare v_costs boolean;
begin
  perform public.report_guard('sales');
  v_costs := public.has_perm('view_costs');
  return query
  select s.occurred_at, s.created_at, s.id,
         coalesce(nullif(pr.full_name, ''), pr.email), s.customer_name, s.note,
         p.part_number, p.name, p.category,
         si.quantity, si.unit_price, round(si.quantity * si.unit_price, 2),
         case when v_costs then sc.unit_cost end,
         case when v_costs then round(si.quantity * coalesce(sc.unit_cost, 0), 2) end,
         case when v_costs then round(si.quantity * (si.unit_price - coalesce(sc.unit_cost, 0)), 2) end
  from public.sale_items si
  join public.sales s     on s.id = si.sale_id
  join public.products p  on p.id = si.product_id
  join public.profiles pr on pr.id = s.sold_by
  left join public.sale_item_costs sc on sc.sale_item_id = si.id
  where (p_from is null or s.occurred_at >= p_from)
    and (p_to   is null or s.occurred_at <  p_to)
    and (p_product  is null or si.product_id = p_product)
    and (p_category is null or p.category = p_category)
    and (p_employee is null or s.sold_by = p_employee)
  order by s.occurred_at desc, p.part_number;
end;
$$;

-- 3. Stock receiving ---------------------------------------------------
create or replace function public.report_receiving(
  p_from timestamptz default null, p_to timestamptz default null,
  p_product uuid default null, p_category text default null,
  p_employee uuid default null
) returns table (
  occurred_at timestamptz, recorded_at timestamptz, receipt_ref uuid,
  employee text, supplier text, reference text, note text,
  part_number text, product_name text, category text,
  quantity integer, unit_cost numeric, line_cost numeric
) language plpgsql stable security definer set search_path = public as $$
declare v_costs boolean;
begin
  perform public.report_guard('receiving');
  v_costs := public.has_perm('view_costs');
  return query
  select r.occurred_at, r.created_at, r.id,
         coalesce(nullif(pr.full_name, ''), pr.email), r.supplier, r.reference, r.note,
         p.part_number, p.name, p.category, ri.quantity,
         case when v_costs then rc.unit_cost end,
         case when v_costs then round(ri.quantity * coalesce(rc.unit_cost, 0), 2) end
  from public.stock_receipt_items ri
  join public.stock_receipts r on r.id = ri.receipt_id
  join public.products p       on p.id = ri.product_id
  join public.profiles pr      on pr.id = r.received_by
  left join public.stock_receipt_item_costs rc on rc.receipt_item_id = ri.id
  where (p_from is null or r.occurred_at >= p_from)
    and (p_to   is null or r.occurred_at <  p_to)
    and (p_product  is null or ri.product_id = p_product)
    and (p_category is null or p.category = p_category)
    and (p_employee is null or r.received_by = p_employee)
  order by r.occurred_at desc, p.part_number;
end;
$$;

-- 4. Stock adjustments -------------------------------------------------
create or replace function public.report_adjustments(
  p_from timestamptz default null, p_to timestamptz default null,
  p_product uuid default null, p_category text default null,
  p_employee uuid default null
) returns table (
  occurred_at timestamptz, recorded_at timestamptz, movement_ref uuid,
  employee text, part_number text, product_name text, category text,
  quantity integer, reason text, device_id text
) language plpgsql stable security definer set search_path = public as $$
begin
  perform public.report_guard('adjustments');
  return query
  select m.occurred_at, m.created_at, m.id,
         coalesce(nullif(pr.full_name, ''), pr.email),
         p.part_number, p.name, p.category, m.quantity, m.reason, m.device_id
  from public.stock_movements m
  join public.products p  on p.id = m.product_id
  join public.profiles pr on pr.id = m.created_by
  where m.movement_type = 'adjustment'
    and (p_from is null or m.occurred_at >= p_from)
    and (p_to   is null or m.occurred_at <  p_to)
    and (p_product  is null or m.product_id = p_product)
    and (p_category is null or p.category = p_category)
    and (p_employee is null or m.created_by = p_employee)
  order by m.occurred_at desc;
end;
$$;

-- 5. Low stock ---------------------------------------------------------
create or replace function public.report_low_stock(p_category text default null)
returns table (
  part_number text, name text, brand text, category text, shelf_location text,
  on_hand integer, min_stock integer, shortfall integer, sell_price numeric,
  product_id uuid
) language plpgsql stable security definer set search_path = public as $$
begin
  perform public.report_guard('low_stock');
  return query
  select p.part_number, p.name, p.brand, p.category, p.shelf_location,
         coalesce(m.on_hand, 0), p.min_stock,
         greatest(p.min_stock - coalesce(m.on_hand, 0), 0), p.sell_price, p.id
  from public.products p
  left join (select sm.product_id, sum(sm.quantity)::integer as on_hand
             from public.stock_movements sm group by sm.product_id) m on m.product_id = p.id
  where p.is_active
    and coalesce(m.on_hand, 0) <= p.min_stock
    and (p_category is null or p.category = p_category)
  order by (p.min_stock - coalesce(m.on_hand, 0)) desc, p.part_number;
end;
$$;

-- 6. Inventory valuation (financial: needs can_view_costs) -------------
create or replace function public.report_valuation(p_category text default null)
returns table (
  part_number text, name text, category text, on_hand integer,
  unit_cost numeric, cost_value numeric,
  sell_price numeric, retail_value numeric, potential_margin numeric,
  product_id uuid
) language plpgsql stable security definer set search_path = public as $$
begin
  perform public.report_guard('valuation');
  return query
  select p.part_number, p.name, p.category, coalesce(m.on_hand, 0),
         pc.unit_cost,
         round(coalesce(m.on_hand, 0) * coalesce(pc.unit_cost, 0), 2),
         p.sell_price,
         round(coalesce(m.on_hand, 0) * p.sell_price, 2),
         round(coalesce(m.on_hand, 0) * (p.sell_price - coalesce(pc.unit_cost, 0)), 2),
         p.id
  from public.products p
  left join (select sm.product_id, sum(sm.quantity)::integer as on_hand
             from public.stock_movements sm group by sm.product_id) m on m.product_id = p.id
  left join public.product_costs pc on pc.product_id = p.id
  where p.is_active and (p_category is null or p.category = p_category)
  order by round(coalesce(m.on_hand, 0) * coalesce(pc.unit_cost, 0), 2) desc, p.part_number;
end;
$$;

-- 7. Revenue and profit (financial: needs can_view_costs) --------------
create or replace function public.report_profit(
  p_from timestamptz default null, p_to timestamptz default null,
  p_product uuid default null, p_category text default null,
  p_employee uuid default null
) returns table (
  part_number text, product_name text, category text,
  quantity_sold integer, revenue numeric, cost_of_sales numeric,
  profit numeric, margin_pct numeric, product_id uuid
) language plpgsql stable security definer set search_path = public as $$
begin
  perform public.report_guard('profit');
  return query
  select p.part_number, p.name, p.category,
         sum(si.quantity)::integer,
         round(sum(si.quantity * si.unit_price), 2),
         round(sum(si.quantity * coalesce(sc.unit_cost, 0)), 2),
         round(sum(si.quantity * (si.unit_price - coalesce(sc.unit_cost, 0))), 2),
         case when sum(si.quantity * si.unit_price) > 0
              then round(100 * sum(si.quantity * (si.unit_price - coalesce(sc.unit_cost, 0)))
                             / sum(si.quantity * si.unit_price), 2)
         end,
         p.id
  from public.sale_items si
  join public.sales s    on s.id = si.sale_id
  join public.products p on p.id = si.product_id
  left join public.sale_item_costs sc on sc.sale_item_id = si.id
  where (p_from is null or s.occurred_at >= p_from)
    and (p_to   is null or s.occurred_at <  p_to)
    and (p_product  is null or si.product_id = p_product)
    and (p_category is null or p.category = p_category)
    and (p_employee is null or s.sold_by = p_employee)
  group by p.id, p.part_number, p.name, p.category
  order by round(sum(si.quantity * (si.unit_price - coalesce(sc.unit_cost, 0))), 2) desc;
end;
$$;

-- 8. Employee activity (owner only) ------------------------------------
create or replace function public.report_employee_activity(
  p_from timestamptz default null, p_to timestamptz default null,
  p_employee uuid default null
) returns table (
  employee text, email text, is_active boolean, is_owner boolean,
  sales_count bigint, items_sold bigint, revenue numeric,
  receipts_count bigint, items_received bigint,
  adjustments_count bigint, adjustment_net bigint,
  last_activity timestamptz, employee_id uuid
) language plpgsql stable security definer set search_path = public as $$
begin
  perform public.report_guard('employee_activity');
  return query
  with sold as (
    select s.sold_by as uid, count(distinct s.id) as n_sales,
           coalesce(sum(si.quantity), 0) as n_items,
           coalesce(sum(si.quantity * si.unit_price), 0) as revenue,
           max(s.occurred_at) as last_at
    from public.sales s join public.sale_items si on si.sale_id = s.id
    where (p_from is null or s.occurred_at >= p_from)
      and (p_to   is null or s.occurred_at <  p_to)
    group by s.sold_by
  ), recv as (
    select r.received_by as uid, count(distinct r.id) as n_receipts,
           coalesce(sum(ri.quantity), 0) as n_items, max(r.occurred_at) as last_at
    from public.stock_receipts r join public.stock_receipt_items ri on ri.receipt_id = r.id
    where (p_from is null or r.occurred_at >= p_from)
      and (p_to   is null or r.occurred_at <  p_to)
    group by r.received_by
  ), adj as (
    select m.created_by as uid, count(*) as n_adj,
           coalesce(sum(m.quantity), 0) as net, max(m.occurred_at) as last_at
    from public.stock_movements m
    where m.movement_type = 'adjustment'
      and (p_from is null or m.occurred_at >= p_from)
      and (p_to   is null or m.occurred_at <  p_to)
    group by m.created_by
  )
  select coalesce(nullif(pr.full_name, ''), pr.email), pr.email, pr.is_active, pr.is_owner,
         coalesce(sold.n_sales, 0), coalesce(sold.n_items, 0)::bigint, coalesce(sold.revenue, 0),
         coalesce(recv.n_receipts, 0), coalesce(recv.n_items, 0)::bigint,
         coalesce(adj.n_adj, 0), coalesce(adj.net, 0)::bigint,
         greatest(sold.last_at, recv.last_at, adj.last_at), pr.id
  from public.profiles pr
  left join sold on sold.uid = pr.id
  left join recv on recv.uid = pr.id
  left join adj  on adj.uid  = pr.id
  where (p_employee is null or pr.id = p_employee)
  order by pr.is_owner desc, coalesce(nullif(pr.full_name, ''), pr.email);
end;
$$;

-- 9. Stock movement ledger, every type, with a transaction-type filter ---
create or replace function public.report_movements(
  p_from timestamptz default null, p_to timestamptz default null,
  p_product uuid default null, p_category text default null,
  p_employee uuid default null, p_type text default null
) returns table (
  occurred_at timestamptz, recorded_at timestamptz, movement_type text,
  part_number text, product_name text, category text,
  quantity integer, reason text, employee text, device_id text, movement_ref uuid
) language plpgsql stable security definer set search_path = public as $$
begin
  perform public.report_guard('movements');
  if p_type is not null and p_type not in ('receipt','sale','adjustment') then
    raise exception 'Unknown transaction type: %', p_type
      using errcode = 'P0001', hint = 'BAD_TYPE';
  end if;
  return query
  select m.occurred_at, m.created_at, m.movement_type,
         p.part_number, p.name, p.category, m.quantity, m.reason,
         coalesce(nullif(pr.full_name, ''), pr.email), m.device_id, m.id
  from public.stock_movements m
  join public.products p  on p.id = m.product_id
  join public.profiles pr on pr.id = m.created_by
  where (p_from is null or m.occurred_at >= p_from)
    and (p_to   is null or m.occurred_at <  p_to)
    and (p_product  is null or m.product_id = p_product)
    and (p_category is null or p.category = p_category)
    and (p_employee is null or m.created_by = p_employee)
    and (p_type     is null or m.movement_type = p_type)
  order by m.occurred_at desc;
end;
$$;

-- Stock movement ledger for one product (any active employee).
create or replace function public.product_ledger(p_product_id uuid, p_limit integer default 200)
returns table (
  occurred_at timestamptz, recorded_at timestamptz, movement_type text,
  quantity integer, running_total bigint, reason text, employee text, device_id text
) language plpgsql stable security definer set search_path = public as $$
begin
  if not public.has_perm('active') then
    raise exception 'Your account is not active' using errcode = '42501';
  end if;
  return query
  select * from (
    select m.occurred_at, m.created_at, m.movement_type, m.quantity,
           sum(m.quantity) over (order by m.occurred_at, m.created_at, m.id)::bigint,
           m.reason, coalesce(nullif(pr.full_name, ''), pr.email), m.device_id
    from public.stock_movements m
    join public.profiles pr on pr.id = m.created_by
    where m.product_id = p_product_id
  ) t order by t.occurred_at desc
  limit greatest(coalesce(p_limit, 200), 1);
end;
$$;

-- Recent audit-log entries, owner only (activity history screen).
create or replace function public.recent_activity(p_limit integer default 200)
returns table (
  at timestamptz, actor text, action text, table_name text, record_id text,
  summary text
) language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner_user() then
    raise exception 'Only the owner can read the activity log' using errcode = '42501';
  end if;
  return query
  select a.at,
         coalesce(nullif(pr.full_name, ''), pr.email, 'system'),
         a.action, a.table_name, a.record_id,
         coalesce(a.new_data->>'part_number', a.new_data->>'name',
                  a.new_data->>'email', a.old_data->>'part_number',
                  a.old_data->>'email', a.record_id)
  from public.audit_log a
  left join public.profiles pr on pr.id = a.actor_id
  order by a.at desc
  limit greatest(coalesce(p_limit, 200), 1);
end;
$$;

-- ---------------------------------------------------------------------
-- 9. Function privileges
-- ---------------------------------------------------------------------
-- Supabase's default privileges grant EXECUTE on new public functions
-- directly to anon AND authenticated, so both must be revoked here - not
-- just `public` - or the internal helpers stay callable. (See migration
-- 0002, which fixed exactly that omission on the first deployment.)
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

-- lock_stock, report_guard and the trigger functions are internal: they are
-- reachable only from the functions above, never directly from a client.

-- =====================================================================
-- Done. Next: create the owner account (see README.md "Create the owner"),
-- then run database/tests/security_tests.sql to verify the rules above.
-- =====================================================================
