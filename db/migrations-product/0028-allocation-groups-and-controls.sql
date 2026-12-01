-- AI implementation spec of 2026-10-20: allocation groups per order line with a second rounding level, the price
-- variance reason against the order, cancelling an order's remainder, attachments on purchasing records, a price
-- change log with an effective date, roll release events, and the currency of a claim.

-- Each shipment source knows the invoice line it came from and its allocation group: the order line it bills
-- ('ol:<id>') or, without an order, the invoice line itself ('dl:<id>'). A direct cost names the group it serves.
alter table shipment_sources add column line_id int references purchasing_document_lines(id);
alter table shipment_sources add column group_key text check (group_key is null or group_key ~ '^(ol|dl):[0-9]+$');

-- The shares a saved allocation version gives each group, and each group's share split over its acquisition lines
-- (the second rounding level). Item totals stay in allocation_rows.
create table allocation_line_shares (
  id serial primary key,
  company_id int not null references companies(id),
  version_id int not null references allocation_versions(id),
  group_key text not null,
  item_id int not null references items(id),
  source_id int references shipment_sources(id),
  line_id int references purchasing_document_lines(id),
  group_share bigint not null,
  share bigint not null,
  weight bigint not null
);
create index allocation_line_shares_version on allocation_line_shares(version_id);

-- A price that differs from the order line's price is billed only with its reason, by a manager.
alter table purchasing_document_lines add column price_reason text check (price_reason is null or length(price_reason) <= 1000);

-- What is left of an approved order can be cancelled with a reason; billed and received history stays.
alter table purchase_order_lines add column cancelled_quantity numeric(18,3) not null default 0 check (cancelled_quantity >= 0);
alter table purchase_orders add column remainder_cancelled_at timestamptz;
alter table purchase_orders add column remainder_cancelled_by int references users(id);
alter table purchase_orders add column remainder_cancel_reason text check (remainder_cancel_reason is null or length(remainder_cancel_reason) <= 1000);

-- Evidence attached to a purchasing record (an order, a shipment, a purchasing document, a claim). Files are kept
-- like journal attachments: by content hash, never edited; a wrong file is excluded with a reason, not deleted.
create table record_attachments (
  id serial primary key,
  company_id int not null references companies(id),
  owner_kind text not null check (owner_kind in ('purchase_order','shipment','pur_document','claim')),
  owner_id int not null,
  filename text not null check (length(filename) between 1 and 200),
  mime text not null check (mime in ('application/pdf','image/jpeg','image/png')),
  size int not null check (size > 0 and size <= 10485760),
  sha256 text not null,
  storage_key text not null,
  uploaded_by int not null references users(id),
  uploaded_at timestamptz not null default now(),
  excluded_at timestamptz, excluded_by int references users(id), exclusion_reason text
);
create index record_attachments_owner on record_attachments(company_id, owner_kind, owner_id);

-- Card prices changed from a pricing scenario: before and after, unit, tier and the date they apply from.
create table item_price_changes (
  id serial primary key,
  company_id int not null references companies(id),
  item_id int not null references items(id),
  unit_id int not null references units(id),
  tier text not null check (tier in ('purchase_price','wholesale_price','retail_price')),
  before_price bigint,
  after_price bigint not null check (after_price >= 0),
  effective_from date not null,
  shipment_id int references shipments(id),
  reason text,
  changed_by int references users(id),
  changed_at timestamptz not null default now()
);

-- Holding and releasing rolls (inspection and quarantine). Moves no value and no company quantity.
create table roll_events (
  id serial primary key,
  company_id int not null references companies(id),
  roll_id int not null references rolls(id),
  kind text not null check (kind in ('hold','release','split')),
  metres bigint not null check (metres > 0),
  from_status text not null,
  to_status text not null,
  new_roll_id int references rolls(id),
  reason text,
  created_by int references users(id),
  created_at timestamptz not null default now()
);

alter table supplier_claims add column currency text not null default 'SAR';

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['allocation_line_shares','record_attachments','item_price_changes','roll_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.allocation_line_shares to %I', app_role);
    execute format('grant usage,select on sequence public.allocation_line_shares_id_seq to %I', app_role);
    execute format('grant select,insert,update on public.record_attachments to %I', app_role);
    execute format('grant usage,select on sequence public.record_attachments_id_seq to %I', app_role);
    execute format('grant select,insert on public.item_price_changes to %I', app_role);
    execute format('grant usage,select on sequence public.item_price_changes_id_seq to %I', app_role);
    execute format('grant select,insert on public.roll_events to %I', app_role);
    execute format('grant usage,select on sequence public.roll_events_id_seq to %I', app_role);
  end if;
end $$;
