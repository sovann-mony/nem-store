-- =====================================================================
-- Nem Store — database schema (Supabase / Postgres)
-- Paste this whole file into Supabase → SQL Editor → New query → Run.
-- Everything is created in its own schema "nem"; other apps in the same
-- project are not touched. Safe to run again.
--
-- Security model (same idea as Credit Card Hub):
--   * Customers and dealers never talk to the database directly. The Telegram
--     mini app calls the `tg` Edge Function, which checks Telegram's signature
--     and works with the service-role key. So the anon key has NO access here.
--   * Admins sign in on the website (Supabase Auth) and work under row-level
--     security: every table is admin-only.
--   * Prices are always worked out in the database (create_order), never taken
--     from the browser, so nobody can send a fake price or a dealer price they
--     are not approved for.
-- =====================================================================

create extension if not exists pgcrypto;

-- Nem Store lives in its own schema "nem", so it can share a Supabase project
-- (e.g. mymoney) without touching that project's tables.
-- After running this file: Project Settings → Data API → Exposed schemas → add "nem".
create schema if not exists nem;
grant usage on schema nem to anon, authenticated, service_role;
alter default privileges in schema nem grant all on tables to authenticated, service_role;
alter default privileges in schema nem grant all on sequences to authenticated, service_role;
alter default privileges in schema nem grant execute on functions to authenticated, service_role;

-- ---------- admins ---------------------------------------------------
create table if not exists nem.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text,
  full_name   text,
  role        text not null default 'staff' check (role in ('staff','admin')),
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create or replace function nem.handle_new_user() returns trigger
language plpgsql security definer set search_path = nem, public as $$
begin
  insert into nem.profiles (id, email) values (new.id, new.email)
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists nem_on_auth_user_created on auth.users;
create trigger nem_on_auth_user_created after insert on auth.users
  for each row execute function nem.handle_new_user();

-- true when the signed-in user is an active admin
-- users who signed up before this file ran (e.g. your mymoney login)
insert into nem.profiles (id, email) select id, email from auth.users on conflict (id) do nothing;

create or replace function nem.is_admin() returns boolean
language sql stable security definer set search_path = nem, public as $$
  select exists (select 1 from nem.profiles
                 where id = auth.uid() and role = 'admin' and active);
$$;

-- ---------- shop settings (one row) ---------------------------------
create table if not exists nem.settings (
  id                 int primary key default 1 check (id = 1),
  shop_name          text not null default 'ហាងណែម',
  shop_phone         text,
  khqr_image_url     text,               -- public URL of your KHQR picture
  khqr_account_name  text,               -- name shown under the QR
  delivery_fee       numeric(10,2) not null default 0,
  dealer_min_qty     int not null default 0,   -- minimum pieces per dealer order (0 = none)
  admin_chat_id      text,               -- Telegram group/chat that gets new-order alerts
  updated_at         timestamptz not null default now()
);
insert into nem.settings (id) values (1) on conflict (id) do nothing;

-- ---------- products -------------------------------------------------
create table if not exists nem.products (
  id            bigint generated always as identity primary key,
  name          text not null,
  description   text,
  image_url     text,
  price_retail  numeric(10,2) not null check (price_retail >= 0),  -- price per piece, customers
  price_dealer  numeric(10,2) not null check (price_dealer >= 0),  -- price per piece, approved dealers
  stock         int not null default 0 check (stock >= 0),
  low_stock_at  int not null default 10,
  has_spice     boolean not null default true,   -- show the spice choice (មិនហឹរ / ហឹរតិច / ហឹរខ្លាំង)
  active        boolean not null default true,   -- off = hidden from the shop
  sort          int not null default 0,
  created_at    timestamptz not null default now()
);

-- ---------- customers & dealers (identified by Telegram) -------------
create table if not exists nem.customers (
  tg_user_id     bigint primary key,
  tg_username    text,
  name           text,
  phone          text,
  address        text,
  dealer_status  text not null default 'none'
                 check (dealer_status in ('none','pending','approved','rejected')),
  shop_name      text,              -- dealer application
  shop_location  text,              -- dealer application
  dealer_applied_at  timestamptz,
  dealer_decided_at  timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- ---------- orders ---------------------------------------------------
create sequence if not exists nem.order_no_seq start 1001;

create table if not exists nem.orders (
  id              uuid primary key default gen_random_uuid(),
  order_no        bigint not null unique default nextval('nem.order_no_seq'),
  tg_user_id      bigint not null references nem.customers(tg_user_id),
  price_type      text not null check (price_type in ('retail','dealer')),
  status          text not null default 'new'
                  check (status in ('new','confirmed','delivering','done','cancelled')),
  payment_method  text not null default 'khqr' check (payment_method in ('khqr')),
  payment_status  text not null default 'unpaid'
                  check (payment_status in ('unpaid','submitted','paid')),
  slip_path       text,                -- path in the private 'nem-slips' bucket
  name            text not null,
  phone           text not null,
  address         text not null,
  note            text,
  subtotal        numeric(10,2) not null,
  delivery_fee    numeric(10,2) not null default 0,
  total           numeric(10,2) not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists orders_status_idx on nem.orders(status, created_at desc);
create index if not exists orders_customer_idx on nem.orders(tg_user_id, created_at desc);

create table if not exists nem.order_items (
  id          bigint generated always as identity primary key,
  order_id    uuid not null references nem.orders(id) on delete cascade,
  product_id  bigint references nem.products(id) on delete set null,
  name        text not null,           -- copied at order time
  spice       text check (spice in ('none','mild','hot')),
  qty         int not null check (qty > 0),
  unit_price  numeric(10,2) not null,
  line_total  numeric(10,2) not null
);
create index if not exists order_items_order_idx on nem.order_items(order_id);

-- keep updated_at fresh
create or replace function nem.touch_updated_at() returns trigger
language plpgsql as $$ begin new.updated_at := now(); return new; end $$;
drop trigger if exists trg_orders_touch on nem.orders;
create trigger trg_orders_touch before update on nem.orders
  for each row execute function nem.touch_updated_at();
drop trigger if exists trg_customers_touch on nem.customers;
create trigger trg_customers_touch before update on nem.customers
  for each row execute function nem.touch_updated_at();

-- Allowed status moves; stock goes back when an order is cancelled.
create or replace function nem.guard_order_status() returns trigger
language plpgsql security definer set search_path = nem, public as $$
begin
  if new.status = old.status then return new; end if;
  if old.status in ('done','cancelled') then
    raise exception 'Order % is already %', old.order_no, old.status;
  end if;
  if not (
       (old.status = 'new'        and new.status in ('confirmed','cancelled'))
    or (old.status = 'confirmed'  and new.status in ('delivering','cancelled'))
    or (old.status = 'delivering' and new.status in ('done','cancelled'))
  ) then
    raise exception 'Cannot move order from % to %', old.status, new.status;
  end if;
  if new.status = 'cancelled' then
    update nem.products p set stock = p.stock + i.qty
      from nem.order_items i
     where i.order_id = new.id and i.product_id = p.id;
  end if;
  return new;
end $$;
drop trigger if exists trg_orders_status on nem.orders;
create trigger trg_orders_status before update of status on nem.orders
  for each row execute function nem.guard_order_status();

-- ---------- placing an order (called only by the tg Edge Function) -----
-- p_items: [{"product_id": 1, "qty": 5, "spice": "mild"}, ...]
create or replace function nem.create_order(
  p_tg_user_id bigint, p_items jsonb, p_name text, p_phone text,
  p_address text, p_note text
) returns nem.orders
language plpgsql security definer set search_path = nem, public as $$
declare
  v_cust   nem.customers;
  v_set    nem.settings;
  v_type   text;
  v_order  nem.orders;
  v_item   jsonb;
  v_prod   nem.products;
  v_qty    int;
  v_price  numeric(10,2);
  v_spice  text;
  v_sub    numeric(10,2) := 0;
  v_pieces int := 0;
begin
  select * into v_cust from nem.customers where tg_user_id = p_tg_user_id;
  if not found then raise exception 'Customer not found'; end if;
  select * into v_set from nem.settings where id = 1;

  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Cart is empty';
  end if;
  if jsonb_array_length(p_items) > 50 then raise exception 'Too many items'; end if;
  if coalesce(trim(p_name),'') = '' or coalesce(trim(p_phone),'') = '' or coalesce(trim(p_address),'') = '' then
    raise exception 'Name, phone and address are required';
  end if;

  v_type := case when v_cust.dealer_status = 'approved' then 'dealer' else 'retail' end;

  insert into nem.orders (tg_user_id, price_type, name, phone, address, note,
                             subtotal, delivery_fee, total)
  values (p_tg_user_id, v_type, left(trim(p_name),100), left(trim(p_phone),40),
          left(trim(p_address),300), nullif(left(trim(coalesce(p_note,'')),500),''),
          0, coalesce(v_set.delivery_fee,0), 0)
  returning * into v_order;

  for v_item in select * from jsonb_array_elements(p_items) loop
    v_qty := (v_item->>'qty')::int;
    if v_qty is null or v_qty < 1 or v_qty > 10000 then raise exception 'Bad quantity'; end if;
    v_spice := nullif(v_item->>'spice','');
    if v_spice is not null and v_spice not in ('none','mild','hot') then raise exception 'Bad spice level'; end if;

    -- lock the product row so two orders cannot oversell the same stock
    select * into v_prod from nem.products
     where id = (v_item->>'product_id')::bigint and active
     for update;
    if not found then raise exception 'A product is no longer available'; end if;
    if v_prod.stock < v_qty then
      raise exception 'Not enough stock for % (only % left)', v_prod.name, v_prod.stock;
    end if;

    v_price := case when v_type = 'dealer' then v_prod.price_dealer else v_prod.price_retail end;
    update nem.products set stock = stock - v_qty where id = v_prod.id;
    insert into nem.order_items (order_id, product_id, name, spice, qty, unit_price, line_total)
    values (v_order.id, v_prod.id, v_prod.name, case when v_prod.has_spice then v_spice end,
            v_qty, v_price, v_price * v_qty);
    v_sub := v_sub + v_price * v_qty;
    v_pieces := v_pieces + v_qty;
  end loop;

  if v_type = 'dealer' and coalesce(v_set.dealer_min_qty,0) > 0 and v_pieces < v_set.dealer_min_qty then
    raise exception 'Dealer orders need at least % pieces', v_set.dealer_min_qty;
  end if;

  update nem.orders
     set subtotal = v_sub, total = v_sub + delivery_fee
   where id = v_order.id
  returning * into v_order;
  return v_order;
end $$;

revoke all on function nem.create_order(bigint, jsonb, text, text, text, text) from public, anon, authenticated;
grant execute on function nem.create_order(bigint, jsonb, text, text, text, text) to service_role;

-- ---------- dashboard numbers for the admin website -------------------
create or replace function nem.admin_stats() returns jsonb
language plpgsql stable security definer set search_path = nem, public as $$
declare r jsonb;
begin
  if not nem.is_admin() then raise exception 'Admins only'; end if;
  select jsonb_build_object(
    'today_revenue', coalesce((select sum(total) from orders
        where status <> 'cancelled'
          and (created_at at time zone 'Asia/Phnom_Penh')::date = (now() at time zone 'Asia/Phnom_Penh')::date),0),
    'month_revenue', coalesce((select sum(total) from orders
        where status <> 'cancelled'
          and date_trunc('month', created_at at time zone 'Asia/Phnom_Penh') = date_trunc('month', now() at time zone 'Asia/Phnom_Penh')),0),
    'new_orders',        (select count(*) from orders where status = 'new'),
    'active_orders',     (select count(*) from orders where status in ('confirmed','delivering')),
    'slips_to_check',    (select count(*) from orders where payment_status = 'submitted' and status <> 'cancelled'),
    'pending_dealers',   (select count(*) from customers where dealer_status = 'pending'),
    'last7', coalesce((select jsonb_agg(jsonb_build_object('day', d::date, 'total', coalesce(t.total,0)) order by d)
        from generate_series((now() at time zone 'Asia/Phnom_Penh')::date - 6, (now() at time zone 'Asia/Phnom_Penh')::date, interval '1 day') d
        left join (select (created_at at time zone 'Asia/Phnom_Penh')::date as d0, sum(total) as total
                     from orders where status <> 'cancelled' group by 1) t on t.d0 = d::date), '[]'::jsonb),
    'low_stock', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'stock', stock) order by stock)
        from products where active and stock <= low_stock_at), '[]'::jsonb)
  ) into r;
  return r;
end $$;
revoke all on function nem.admin_stats() from public, anon;
grant execute on function nem.admin_stats() to authenticated;

-- ---------- row-level security: admins only --------------------------
alter table nem.profiles    enable row level security;
alter table nem.settings    enable row level security;
alter table nem.products    enable row level security;
alter table nem.customers   enable row level security;
alter table nem.orders      enable row level security;
alter table nem.order_items enable row level security;

drop policy if exists "own profile read" on nem.profiles;
create policy "own profile read" on nem.profiles for select to authenticated
  using (id = auth.uid() or nem.is_admin());
drop policy if exists "admin profiles write" on nem.profiles;
create policy "admin profiles write" on nem.profiles for update to authenticated
  using (nem.is_admin()) with check (nem.is_admin());

do $$
declare t text;
begin
  foreach t in array array['settings','products','customers','orders','order_items'] loop
    execute format('drop policy if exists "admin all" on nem.%I', t);
    execute format('create policy "admin all" on nem.%I for all to authenticated using (nem.is_admin()) with check (nem.is_admin())', t);
  end loop;
end $$;

-- nobody but admins (and the service role) may touch anything
grant all on all tables in schema nem to authenticated, service_role;
grant all on all sequences in schema nem to authenticated, service_role;
revoke all on all tables in schema nem from anon;

-- an admin cannot make themselves admin from the browser: role/active changes need is_admin()
-- (covered by the "admin profiles write" policy above; there is no self-update policy)

-- ---------- storage --------------------------------------------------
-- 'nem-public': product photos and your KHQR picture (anyone can view)
-- 'nem-slips': payment screenshots from customers (admins only; written by the tg function)
insert into storage.buckets (id, name, public)
values ('nem-public','nem-public', true), ('nem-slips','nem-slips', false)
on conflict (id) do nothing;

drop policy if exists "nem admin upload public" on storage.objects;
create policy "nem admin upload public" on storage.objects for insert to authenticated
  with check (bucket_id = 'nem-public' and nem.is_admin());
drop policy if exists "nem admin update public" on storage.objects;
create policy "nem admin update public" on storage.objects for update to authenticated
  using (bucket_id = 'nem-public' and nem.is_admin());
drop policy if exists "nem admin delete public" on storage.objects;
create policy "nem admin delete public" on storage.objects for delete to authenticated
  using (bucket_id = 'nem-public' and nem.is_admin());
drop policy if exists "nem admin read slips" on storage.objects;
create policy "nem admin read slips" on storage.objects for select to authenticated
  using (bucket_id = 'nem-slips' and nem.is_admin());

-- ---------- sample products (delete or edit them in the website) -------
insert into nem.products (name, description, price_retail, price_dealer, stock, sort)
select * from (values
  ('ណែមសាច់ជ្រូក', 'ណែមខ្ចប់ស្លឹកចេក ធ្វើស្រស់រៀងរាល់ថ្ងៃ', 1.00, 0.80, 100, 1),
  ('ណែមហឹរ',      'ណែមលាយម្ទេស សម្រាប់អ្នកចូលចិត្តហឹរ',  1.00, 0.80, 100, 2),
  ('ណែមត្រី',      'ណែមធ្វើពីត្រី',                          1.20, 0.95, 50, 3)
) v(name, description, price_retail, price_dealer, stock, sort)
where not exists (select 1 from nem.products);
-- ↑ SAMPLE prices only. Change them to your real prices in Admin → ផលិតផល.
