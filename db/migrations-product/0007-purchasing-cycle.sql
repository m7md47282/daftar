-- Fabric purchasing cycle. Posted amounts stay in the journal.
-- Valuations, rolls and open supplier lots are projections and may change.
-- A posted purchasing document is not updated; a correction is a new document.

alter table items add column model text;
alter table items add column color text;
alter table items add column width_cm int;

alter table item_valuations add column bucket_cogs bigint not null default 0;
alter table item_valuations add column bucket_loss bigint not null default 0;
alter table item_valuations add column bucket_rounding bigint not null default 0;
alter table item_valuations add column bucket_variance bigint not null default 0;
alter table item_valuations add column transit_value bigint not null default 0;
alter table item_valuations add column allowance bigint not null default 0;

create table account_role_bindings (
  company_id int not null references companies(id),
  role_key text not null,
  account_id int not null references accounts(id),
  effective_from date not null,
  effective_to date,
  primary key (company_id, role_key, effective_from)
);

create table trade_plans (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null check (kind in ('request','quote','order')),
  number int not null,
  party_id int references parties(id),
  branch_id int references branches(id),
  status text not null default 'draft' check (status in ('draft','approved','cancelled')),
  note text,
  unique (company_id, kind, number)
);

create table shipments (
  id serial primary key,
  company_id int not null references companies(id),
  number int not null,
  name text not null,
  supplier_id int references parties(id),
  branch_id int references branches(id),
  ownership text not null default 'before_control' check (ownership in ('before_control','in_transit','received')),
  closed boolean not null default false,
  unique (company_id, number)
);

create table pur_documents (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null,
  number int not null,
  date date not null,
  branch_id int references branches(id),
  party_id int references parties(id),
  shipment_id int references shipments(id),
  entry_id int references journal_entries(id),
  request_id text,
  external_ref text,
  currency text not null default 'SAR',
  fx_rate bigint not null default 1000000,
  payload jsonb not null,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, kind, number),
  unique (company_id, request_id)
);
create unique index pur_supplier_invoice_ref on pur_documents(company_id, party_id, external_ref)
  where external_ref is not null and kind = 'invoice';

create table shipment_sources (
  id serial primary key,
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  document_id int not null references pur_documents(id),
  item_id int references items(id),
  kind text not null check (kind in ('goods','direct','shared','ineligible')),
  pricing_unit text not null default 'metre' check (pricing_unit in ('metre','roll')),
  base_amount bigint not null,
  metres bigint not null default 0,
  rolls int not null default 0
);

create table item_caps (
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  item_id int not null references items(id),
  pricing_unit text not null default 'metre' check (pricing_unit in ('metre','roll')),
  metres bigint not null default 0,
  rolls int not null default 0,
  revenue bigint not null default 0,
  goods_base bigint not null default 0,
  shared_base bigint not null default 0,
  goods_taken bigint not null default 0,
  shared_taken bigint not null default 0,
  taken_metres bigint not null default 0,
  taken_rolls int not null default 0,
  primary key (shipment_id, item_id)
);

create table allocation_versions (
  id serial primary key,
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  method text not null,
  basis text not null,
  status text not null check (status in ('draft','approved','stale')),
  signature text not null,
  shared_base bigint not null,
  created_by int not null,
  created_at timestamptz not null default now()
);
create table allocation_rows (
  company_id int not null references companies(id),
  version_id int not null references allocation_versions(id),
  item_id int not null references items(id),
  share_base bigint not null,
  direct_base bigint not null,
  primary key (version_id, item_id)
);

create table rolls (
  id serial primary key,
  company_id int not null references companies(id),
  barcode text not null,
  item_id int not null references items(id),
  shipment_id int references shipments(id),
  warehouse_id int references warehouses(id),
  original_length bigint not null,
  remaining_length bigint not null,
  status text not null default 'available' check (status in ('available','in_transit','quarantine','exhausted','returned','consignment')),
  unique (company_id, barcode)
);
create table roll_moves (
  id serial primary key,
  company_id int not null references companies(id),
  roll_id int not null references rolls(id),
  document_id int references pur_documents(id),
  qty bigint not null,
  reason text not null
);

create table stock_events (
  id serial primary key,
  company_id int not null references companies(id),
  item_id int not null references items(id),
  seq int not null,
  kind text not null check (kind in ('receipt','issue','damage','supplier_return')),
  qty bigint not null,
  cost bigint not null default 0,
  claim bigint not null default 0,
  warehouse_id int not null default 0,
  shipment_id int references shipments(id),
  unique (company_id, item_id, seq)
);
create table stock_cost_adjustments (
  id serial primary key,
  company_id int not null references companies(id),
  event_id int not null references stock_events(id),
  amount bigint not null,
  document_id int not null references pur_documents(id)
);

create table stock_places (
  company_id int not null references companies(id),
  item_id int not null references items(id),
  warehouse_id int not null default 0,
  qty bigint not null,
  primary key (company_id, item_id, warehouse_id)
);

create table grni_lines (
  id serial primary key,
  company_id int not null references companies(id),
  event_id int not null references stock_events(id),
  item_id int not null references items(id),
  shipment_id int references shipments(id),
  qty bigint not null,
  matched_qty bigint not null default 0,
  historical_open bigint not null,
  carrying_open bigint not null,
  currency text not null default 'SAR',
  original_open bigint not null default 0,
  rate bigint not null default 1000000
);

create table supplier_open (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  document_id int references pur_documents(id),
  shipment_id int references shipments(id),
  currency text not null,
  kind text not null check (kind in ('payable','advance','credit')),
  original bigint not null,
  remaining_original bigint not null,
  carrying_base bigint not null,
  historical_base bigint not null,
  rate bigint not null
);

create table cash_positions (
  company_id int not null references companies(id),
  account_id int not null references accounts(id),
  currency text not null,
  original bigint not null,
  carrying bigint not null,
  primary key (company_id, account_id)
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array[
    'account_role_bindings','trade_plans','shipments','pur_documents','shipment_sources','item_caps',
    'allocation_versions','allocation_rows','rolls','roll_moves','stock_events','stock_cost_adjustments',
    'stock_places','grni_lines','supplier_open','cash_positions'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  foreach t in array array['pur_documents','stock_events','stock_cost_adjustments','roll_moves'] loop
    execute format('create trigger %I_immutable before update or delete on public.%I for each row execute function public.forbid_evidence_change()', t, t);
  end loop;
  if coalesce(app_role, '') <> '' then
    foreach t in array array[
      'account_role_bindings','trade_plans','shipments','shipment_sources','item_caps','allocation_versions',
      'rolls','stock_places','grni_lines','supplier_open','cash_positions'
    ] loop
      execute format('grant select,insert,update on public.%I to %I', t, app_role);
    end loop;
    foreach t in array array['pur_documents','allocation_rows','roll_moves','stock_events','stock_cost_adjustments'] loop
      execute format('grant select,insert on public.%I to %I', t, app_role);
    end loop;
    execute format('grant usage,select on sequence public.trade_plans_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.shipments_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.pur_documents_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.shipment_sources_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.allocation_versions_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.rolls_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.roll_moves_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.stock_events_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.stock_cost_adjustments_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.grni_lines_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.supplier_open_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.pur_documents from %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.stock_events from %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.stock_cost_adjustments from %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.roll_moves from %I', app_role);
  end if;
end $$;
