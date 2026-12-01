-- Purchase orders, and the links the purchasing handoff of 2026-10-20 asks for (files 03, 04, 05, 06, 08).
-- An order plans quantities and prices; it posts nothing, moves no stock and opens no supplier balance.
-- Invoices consume an order line by its identity; only posted, unreversed invoices reduce what is left to bill.

create table purchase_orders (
  id serial primary key,
  company_id int not null references companies(id),
  -- editable while the order is a draft; unique per company after trimming, NFKC and case folding
  reference text not null check (length(reference) between 1 and 40),
  reference_key text not null,
  date date not null,
  party_id int references parties(id),
  branch_id int not null references branches(id),
  warehouse_id int references warehouses(id),
  description text check (description is null or length(description) <= 2000),
  valid_until date,
  expected_date date,
  terms_mode text not null default 'supplier' check (terms_mode in ('supplier','custom')),
  terms_days int check (terms_days is null or terms_days between 0 and 3650),
  currency text not null default 'SAR',
  -- SAR per unit of the order currency, integer millionths like the engine's RATE; planning only
  rate bigint not null default 1000000 check (rate > 0),
  rate_date date,
  route text not null default 'undecided' check (route in ('undecided','direct','shipment')),
  delivery_address text check (delivery_address is null or length(delivery_address) <= 1000),
  payment_conditions text check (payment_conditions is null or length(payment_conditions) <= 2000),
  delivery_conditions text check (delivery_conditions is null or length(delivery_conditions) <= 2000),
  notes text check (notes is null or length(notes) <= 4000),
  state text not null default 'draft' check (state in ('draft','approved','cancelled')),
  revision int not null default 1,
  copied_from int references purchase_orders(id),
  cancel_reason text,
  -- the supplier, branch and warehouse as they were at approval; reading an approved order never uses today's cards
  snapshot jsonb,
  request_id text,
  created_by int references users(id),
  created_at timestamptz not null default now(),
  updated_by int references users(id),
  updated_at timestamptz not null default now(),
  approved_by int references users(id),
  approved_at timestamptz,
  cancelled_by int references users(id),
  cancelled_at timestamptz,
  unique (company_id, request_id)
);
create unique index purchase_orders_reference on purchase_orders(company_id, reference_key);
create index purchase_orders_party on purchase_orders(company_id, party_id, state);

create table purchase_order_lines (
  id serial primary key,
  company_id int not null references companies(id),
  order_id int not null references purchase_orders(id) on delete cascade,
  line_no int not null,
  kind text not null check (kind in ('fabric','service')),
  item_id int references items(id),
  unit_id int references units(id),
  -- the order's own quantity in its contract unit, up to three places; a roll count is whole
  quantity numeric(18,3) check (quantity is null or quantity > 0),
  -- money in the order currency's hundredths
  price bigint check (price is null or price >= 0),
  discount bigint not null default 0 check (discount >= 0),
  tax_definition_id int references tax_definitions(id),
  tax_reason text check (tax_reason is null or length(tax_reason) <= 1000),
  deductible_percent numeric(5,2) not null default 100 check (deductible_percent between 0 and 100),
  planned_metres bigint check (planned_metres is null or planned_metres > 0),
  planned_rolls int check (planned_rolls is null or planned_rolls > 0),
  note text check (note is null or length(note) <= 1000),
  price_source text not null default 'manual' check (price_source in ('manual','card')),
  item_snapshot jsonb,
  unit_snapshot jsonb,
  tax_snapshot jsonb,
  unique (order_id, line_no)
);
create index purchase_order_lines_order on purchase_order_lines(order_id);

-- An order can serve several shipments and a shipment several orders (and suppliers). Linking is not billing.
create table purchase_order_shipments (
  company_id int not null references companies(id),
  order_id int not null references purchase_orders(id),
  shipment_id int not null references shipments(id),
  order_revision int not null,
  linked_by int references users(id),
  linked_at timestamptz not null default now(),
  primary key (order_id, shipment_id)
);

-- The invoice line knows the order line it bills and how much of it, in the order's unit.
alter table purchasing_document_lines add column order_id int references purchase_orders(id);
alter table purchasing_document_lines add column order_line_id int references purchase_order_lines(id);
alter table purchasing_document_lines add column order_quantity numeric(18,3) check (order_quantity is null or order_quantity > 0);
create index purchasing_document_lines_order_line on purchasing_document_lines(order_line_id) where order_line_id is not null;
alter table pur_documents add column order_id int references purchase_orders(id);

-- One supplier invoice number per supplier whatever its spaces, letter case or Unicode form (PINV-17).
create unique index pur_supplier_invoice_key on pur_documents(company_id, party_id, lower(normalize(regexp_replace(external_ref, '\s+', '', 'g'), NFKC)))
  where external_ref is not null and kind = 'invoice';
-- A cost paid directly from the journal screen carries its document reference once per company (JRN-09).
create unique index pur_cash_cost_ref on pur_documents(company_id, lower(normalize(regexp_replace(external_ref, '\s+', '', 'g'), NFKC)))
  where external_ref is not null and kind = 'cash_cost';

-- Ownership, close and reopen of a shipment are recorded with who, when and why (file 04 §9).
create table shipment_events (
  id serial primary key,
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  action text not null check (action in ('ownership','close','reopen','link_order','unlink_order')),
  reason text,
  evidence text,
  before jsonb,
  after jsonb,
  created_by int references users(id),
  created_at timestamptz not null default now()
);

-- A goods receipt before the invoice records the documented exception when it goes beyond the ordered quantity (RCV-04).
alter table grni_lines add column exception_reason text;

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['purchase_orders','purchase_order_lines','purchase_order_shipments','shipment_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.purchase_orders to %I', app_role);
    execute format('grant usage,select on sequence public.purchase_orders_id_seq to %I', app_role);
    execute format('grant select,insert,update,delete on public.purchase_order_lines to %I', app_role);
    execute format('grant usage,select on sequence public.purchase_order_lines_id_seq to %I', app_role);
    execute format('grant select,insert,delete on public.purchase_order_shipments to %I', app_role);
    execute format('grant select,insert on public.shipment_events to %I', app_role);
    execute format('grant usage,select on sequence public.shipment_events_id_seq to %I', app_role);
  end if;
end $$;
