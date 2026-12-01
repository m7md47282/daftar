-- Sales additions (handoff 2026-10-21, files 01–04): customer card and credit, price lists, quotes and sales orders,
-- roll reservations, dispatch to owned transit, delivery parts with control evidence, physical returns, samples, the
-- three invoice paths, notes, customer credits, receipt allocation, representative custody, commissions, impairment and
-- the internal e-invoice log. Commercial documents post nothing. Posted documents stay in sal_documents (immutable);
-- the tables here keep their lines, the source each line consumed and the progress that later events change.
-- Quantities in a contract unit are numeric(20,8); stock metres stay the engine's ten-thousandths (bigint).

-- ---------------------------------------------------------------- customers
alter table parties add column rep_id int references sales_reps(id);
alter table parties add column category text check (category is null or length(category) <= 100);
alter table parties add column allowed_currencies text[] not null default '{}';
alter table parties add column price_list_id int;
alter table parties add column contract_discount_bp int check (contract_discount_bp is null or contract_discount_bp between 0 and 10000);
-- a zero or empty credit limit means no uncovered credit; unlimited credit is its own authorised choice
alter table parties add column credit_unlimited boolean not null default false;
alter table parties add column credit_policy text check (credit_policy is null or credit_policy in ('block','warn'));
alter table parties add column guarantee jsonb not null default '{}';
alter table parties add column stop_reason text;

create table customer_addresses (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  label text not null check (length(label) between 1 and 100),
  country text, city text, district text, street text, building text, postal_code text, extra text,
  recipient text, phone text,
  is_default boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index customer_addresses_party on customer_addresses(party_id);

create table sales_settings (
  company_id int primary key references companies(id),
  credit_policy text not null default 'block' check (credit_policy in ('block','warn')),
  credit_include_orders boolean not null default true,
  quote_days int not null default 15 check (quote_days between 0 and 3650),
  payment_days int not null default 0 check (payment_days between 0 and 3650),
  allow_negative boolean not null default false,
  unit_discount boolean not null default true,
  separate_approver boolean not null default false,
  updated_by int,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- representatives and commission plans
alter table sales_reps add column code text check (code is null or length(code) between 1 and 30);
alter table sales_reps add column kind text not null default 'employee' check (kind in ('employee','external'));
alter table sales_reps add column status text not null default 'active' check (status in ('active','stopped'));
alter table sales_reps add column valid_from date;
alter table sales_reps add column custody_account_id int references accounts(id);
alter table sales_reps add column plan_root_id int;
alter table sales_reps add column phone text;
alter table sales_reps add column email text;
alter table sales_reps add column notes text;
alter table sales_reps add column branch_access text not null default 'all' check (branch_access in ('all','selected'));
alter table sales_reps add column stop_reason text;
alter table sales_reps add column version int not null default 1;
alter table sales_reps add column created_by int;
alter table sales_reps add column updated_at timestamptz;
create unique index sales_reps_code on sales_reps(company_id, upper(btrim(code))) where code is not null;
create table sales_rep_branches (
  company_id int not null references companies(id),
  rep_id int not null references sales_reps(id),
  branch_id int not null references branches(id),
  primary key (rep_id, branch_id)
);

create table commission_plans (
  id serial primary key,
  company_id int not null references companies(id),
  root_id int references commission_plans(id),
  version int not null default 1,
  code text not null,
  name text not null,
  basis text check (basis is null or basis in ('revenue','collection','margin')),
  rate_bp int check (rate_bp is null or rate_bp between 0 and 10000),
  tiers jsonb not null default '[]',
  valid_from date,
  valid_to date,
  include_services boolean not null default true,
  clawback boolean not null default true,
  status text not null default 'draft' check (status in ('draft','approved','stopped')),
  reason text,
  approved_by int, approved_at timestamptz,
  created_by int, created_at timestamptz not null default now()
);
create unique index commission_plans_version on commission_plans(company_id, upper(code), version);

create table commission_accruals (
  id serial primary key,
  company_id int not null references companies(id),
  rep_id int not null references sales_reps(id),
  plan_id int references commission_plans(id),
  kind text not null check (kind in ('accrual','adjustment')),
  date date not null,
  basis_amount bigint not null default 0,
  amount bigint not null,
  paid bigint not null default 0,
  document_id int,
  adjusts_id int references commission_accruals(id),
  reason text,
  request_id text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
-- one source counts once per plan family and kind: an invoice is not accrued twice, a note is not clawed back twice
create table commission_sources (
  id serial primary key,
  company_id int not null references companies(id),
  accrual_id int not null references commission_accruals(id),
  plan_root_id int not null,
  source_document_id int not null,
  kind text not null,
  basis bigint not null,
  amount bigint not null,
  unique (plan_root_id, source_document_id, kind)
);

-- ---------------------------------------------------------------- price lists
create table price_lists (
  id serial primary key,
  company_id int not null references companies(id),
  root_id int references price_lists(id),
  version int not null default 1,
  code text not null check (length(code) between 1 and 40),
  name text not null check (length(name) between 1 and 200),
  status text not null default 'draft' check (status in ('draft','approved','stopped','superseded')),
  currency text not null default 'SAR',
  branch_id int references branches(id),
  scope text not null default 'general' check (scope in ('general','group','customer')),
  party_id int references parties(id),
  customer_group text,
  valid_from date not null,
  valid_to date,
  tax_inclusive boolean not null default false,
  note text,
  reason text,
  stopped_from date,
  stop_reason text,
  approved_by int, approved_at timestamptz,
  created_by int, created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (valid_to is null or valid_to >= valid_from),
  check ((scope = 'customer') = (party_id is not null)),
  check ((scope = 'group') = (customer_group is not null))
);
create unique index price_lists_version on price_lists(company_id, upper(code), version);
alter table parties add constraint parties_price_list foreign key (price_list_id) references price_lists(id);

create table price_list_lines (
  id serial primary key,
  company_id int not null references companies(id),
  list_id int not null references price_lists(id) on delete cascade,
  line_no int not null,
  item_id int references items(id),
  unit_id int references units(id),
  price bigint check (price is null or price > 0),
  -- the tier threshold in its own declared unit, and its exact metres for fabric so 10 yd is never read as 10 m
  min_qty numeric(20,8) not null default 0 check (min_qty >= 0),
  min_unit_id int references units(id),
  min_base numeric(24,8) not null default 0,
  max_discount_bp int check (max_discount_bp is null or max_discount_bp between 0 and 10000),
  min_price bigint check (min_price is null or min_price >= 0),
  unique (list_id, line_no)
);

-- ---------------------------------------------------------------- quotes
create table sales_quotes (
  id serial primary key,
  company_id int not null references companies(id),
  root_id int references sales_quotes(id),
  version int not null default 1,
  reference text not null,
  date date not null,
  valid_until date,
  party_id int references parties(id),
  prospect jsonb,
  branch_id int not null references branches(id),
  rep_id int references sales_reps(id),
  currency text not null default 'SAR',
  rate bigint not null default 1000000 check (rate > 0),
  address jsonb,
  terms_days int,
  payment_terms text,
  delivery_terms text,
  need_date date,
  notes text,
  header_discount bigint not null default 0 check (header_discount >= 0),
  status text not null default 'saved' check (status in ('saved','submitted','accepted','rejected','superseded','cancelled')),
  accept_ref text, accept_note text, reject_reason text,
  decided_by int, decided_at timestamptz,
  submitted_at timestamptz,
  remainder_reason text,
  copied_from int references sales_quotes(id),
  renewed_from int references sales_quotes(id),
  snapshot jsonb,
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create unique index sales_quotes_reference on sales_quotes(company_id, upper(reference), version);

create table sales_quote_lines (
  id serial primary key,
  company_id int not null references companies(id),
  quote_id int not null references sales_quotes(id) on delete cascade,
  line_no int not null,
  -- the commercial identity of a line across versions of one quote
  line_key int not null,
  kind text not null check (kind in ('fabric','service')),
  item_id int not null references items(id),
  unit_id int references units(id),
  unit_snapshot jsonb,
  item_snapshot jsonb,
  qty numeric(20,8) not null check (qty > 0),
  base_metres numeric(24,8),
  planned_lengths jsonb,
  price bigint not null check (price >= 0),
  price_source jsonb not null default '{"type":"manual"}',
  discount_type text not null default 'amount' check (discount_type in ('amount','percent','unit')),
  discount_value bigint not null default 0,
  discount bigint not null default 0,
  header_share bigint not null default 0,
  tax_definition_id int references tax_definitions(id),
  tax_snapshot jsonb,
  tax_inclusive boolean not null default false,
  net bigint not null,
  vat bigint not null,
  alternative_of int,
  note text,
  need_date date,
  cancelled_qty numeric(20,8) not null default 0,
  unique (quote_id, line_no)
);

-- what an order took from a quote line, in the quote line's contract unit; a release is explicit and recorded
create table sales_quote_conversions (
  id serial primary key,
  company_id int not null references companies(id),
  quote_line_id int not null references sales_quote_lines(id),
  order_id int not null,
  order_line_id int not null,
  qty numeric(20,8) not null check (qty > 0),
  released boolean not null default false,
  release_reason text,
  created_at timestamptz not null default now()
);
create index sales_quote_conversions_line on sales_quote_conversions(quote_line_id);

-- ---------------------------------------------------------------- orders
create table sales_orders (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  revision int not null default 1,
  date date not null,
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  rep_id int references sales_reps(id),
  quote_id int references sales_quotes(id),
  quote_version int,
  currency text not null default 'SAR',
  rate bigint not null default 1000000 check (rate > 0),
  terms_days int,
  address jsonb,
  recipient text,
  control_terms text not null default 'delivery' check (control_terms in ('delivery','shipment')),
  need_date date,
  warehouse_id int references warehouses(id),
  notes text,
  header_discount bigint not null default 0 check (header_discount >= 0),
  status text not null default 'draft' check (status in ('draft','pending','approved','rejected','revision')),
  credit_status text check (credit_status in ('accepted','warning','blocked','override')),
  credit_snapshot jsonb,
  remainder_status text not null default 'active' check (remainder_status in ('active','cancelled','closed')),
  remainder_reason text,
  approved_by int, approved_at timestamptz,
  snapshot jsonb,
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create unique index sales_orders_reference on sales_orders(company_id, upper(reference));

create table sales_order_lines (
  id serial primary key,
  company_id int not null references companies(id),
  order_id int not null references sales_orders(id) on delete cascade,
  line_no int not null,
  kind text not null check (kind in ('fabric','service')),
  item_id int not null references items(id),
  unit_id int references units(id),
  unit_snapshot jsonb,
  item_snapshot jsonb,
  qty numeric(20,8) not null check (qty > 0),
  base_metres numeric(24,8),
  price bigint not null check (price >= 0),
  price_source jsonb not null default '{"type":"manual"}',
  discount_type text not null default 'amount' check (discount_type in ('amount','percent','unit')),
  discount_value bigint not null default 0,
  discount bigint not null default 0,
  header_share bigint not null default 0,
  tax_definition_id int references tax_definitions(id),
  tax_snapshot jsonb,
  tax_inclusive boolean not null default false,
  net bigint not null,
  vat bigint not null,
  quote_line_id int references sales_quote_lines(id),
  need_date date,
  warehouse_id int references warehouses(id),
  cancelled_qty numeric(20,8) not null default 0 check (cancelled_qty >= 0),
  note text,
  unique (order_id, line_no)
);
create index sales_order_lines_order on sales_order_lines(order_id);

create table sales_order_revisions (
  id serial primary key,
  company_id int not null references companies(id),
  order_id int not null references sales_orders(id),
  revision int not null,
  before jsonb not null,
  reason text not null,
  created_by int, created_at timestamptz not null default now()
);

-- a commercial exception (credit, price or discount): one customer, one order revision, a ceiling, an expiry, a count
create table sales_exceptions (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  order_id int references sales_orders(id),
  order_revision int,
  kind text not null check (kind in ('credit','price','discount')),
  amount_limit bigint not null check (amount_limit > 0),
  valid_until date not null,
  uses int not null default 1 check (uses > 0),
  used int not null default 0,
  reason text not null,
  status text not null default 'requested' check (status in ('requested','approved','rejected')),
  decision_reason text,
  requested_by int, requested_at timestamptz not null default now(),
  decided_by int, decided_at timestamptz
);

-- ---------------------------------------------------------------- reservations
create table sales_reservations (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  date date not null,
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  order_id int references sales_orders(id),
  order_line_id int references sales_order_lines(id),
  item_id int not null references items(id),
  warehouse_id int not null references warehouses(id),
  unit_snapshot jsonb,
  metres bigint not null check (metres > 0),
  used bigint not null default 0,
  released bigint not null default 0,
  expires date,
  note text,
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  check (used + released <= metres),
  unique (company_id, request_id)
);
create table sales_reservation_rolls (
  id serial primary key,
  company_id int not null references companies(id),
  reservation_id int not null references sales_reservations(id),
  roll_id int not null references rolls(id),
  metres bigint not null check (metres > 0),
  used bigint not null default 0,
  released bigint not null default 0,
  check (used + released <= metres)
);
create index sales_reservation_rolls_roll on sales_reservation_rolls(roll_id);
create table sales_reservation_events (
  id serial primary key,
  company_id int not null references companies(id),
  reservation_id int not null references sales_reservations(id),
  kind text not null check (kind in ('release','use','renew')),
  metres bigint not null default 0,
  reason text,
  dispatch_id int,
  request_id text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);

-- ---------------------------------------------------------------- dispatch to owned transit
create table sales_dispatches (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  date date not null,
  branch_id int not null references branches(id),
  party_id int not null references parties(id),
  order_id int references sales_orders(id),
  invoice_document_id int references sal_documents(id),
  reservation_id int references sales_reservations(id),
  warehouse_id int not null references warehouses(id),
  carrier text, waybill text, recipient text, expected_date date, notes text,
  document_id int references sal_documents(id),
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create table sales_dispatch_lines (
  id serial primary key,
  company_id int not null references companies(id),
  dispatch_id int not null references sales_dispatches(id),
  line_no int not null,
  item_id int not null references items(id),
  order_line_id int references sales_order_lines(id),
  invoice_line_id int,
  reservation_id int references sales_reservations(id),
  unit_snapshot jsonb,
  contract_qty numeric(20,8) not null check (contract_qty > 0),
  metres bigint not null check (metres > 0),
  delivered bigint not null default 0,
  returned bigint not null default 0,
  delivered_qty numeric(20,8) not null default 0,
  returned_qty numeric(20,8) not null default 0,
  check (delivered + returned <= metres)
);
create table sales_dispatch_rolls (
  id serial primary key,
  company_id int not null references companies(id),
  dispatch_line_id int not null references sales_dispatch_lines(id),
  source_roll_id int references rolls(id),
  roll_id int not null references rolls(id),
  metres bigint not null check (metres > 0),
  delivered bigint not null default 0,
  returned bigint not null default 0
);
create table sales_dispatch_returns (
  id serial primary key,
  company_id int not null references companies(id),
  dispatch_id int not null references sales_dispatches(id),
  date date not null,
  warehouse_id int not null references warehouses(id),
  reason text not null,
  evidence text,
  lines jsonb not null,
  document_id int references sal_documents(id),
  request_id text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);

-- ---------------------------------------------------------------- delivery parts and every stock exit of a sale
create table sales_delivery_parts (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  dispatch_id int not null references sales_dispatches(id),
  date date not null,
  branch_id int not null references branches(id),
  party_id int not null references parties(id),
  evidence_ref text not null,
  recipient text,
  attachment_id int,
  control_basis text not null,
  document_id int references sal_documents(id),
  -- the invoice that bills this part; a part is billed once
  invoice_document_id int references sal_documents(id),
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create unique index sales_delivery_parts_invoice on sales_delivery_parts(invoice_document_id) where invoice_document_id is not null;

-- one exit of fabric to a customer (a delivery part, a direct sale or a sample): what left, at what cost, from which rolls
create table sales_issue_lines (
  id serial primary key,
  company_id int not null references companies(id),
  source_type text not null check (source_type in ('delivery','direct','sample')),
  document_id int references sal_documents(id),
  party_id int references parties(id),
  item_id int not null references items(id),
  warehouse_id int not null,
  metres bigint not null check (metres > 0),
  covered_qty bigint not null,
  covered_cost bigint not null,
  pending_qty bigint not null default 0,
  pending_cost bigint not null default 0,
  cost_source text,
  event_id int references stock_events(id),
  rolls jsonb not null default '[]',
  returned bigint not null default 0,
  returned_pending bigint not null default 0,
  created_at timestamptz not null default now(),
  check (returned <= metres)
);

create table sales_delivery_lines (
  id serial primary key,
  company_id int not null references companies(id),
  part_id int not null references sales_delivery_parts(id),
  dispatch_line_id int not null references sales_dispatch_lines(id),
  order_line_id int references sales_order_lines(id),
  invoice_line_id int,
  issue_line_id int not null references sales_issue_lines(id),
  item_id int not null references items(id),
  contract_qty numeric(20,8) not null,
  metres bigint not null,
  net bigint not null,
  vat bigint not null,
  -- what part of the recognised consideration is still unbilled, after corrections of FIN09.2
  unbilled_net bigint not null default 0,
  unbilled_vat bigint not null default 0,
  billed boolean not null default false
);

-- ---------------------------------------------------------------- invoices, notes and their lines
create table sales_invoice_lines (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  line_no int not null,
  path text not null check (path in ('direct','before','after')),
  kind text not null check (kind in ('fabric','service')),
  item_id int not null references items(id),
  unit_snapshot jsonb,
  item_snapshot jsonb,
  contract_qty numeric(20,8) not null check (contract_qty > 0),
  base_metres numeric(24,8),
  metres bigint,
  price bigint not null,
  discount_type text not null default 'amount',
  discount_value bigint not null default 0,
  discount bigint not null default 0,
  header_share bigint not null default 0,
  tax_definition_id int references tax_definitions(id),
  tax_snapshot jsonb,
  tax_inclusive boolean not null default false,
  net bigint not null,
  vat bigint not null,
  revenue_account_id int references accounts(id),
  order_line_id int references sales_order_lines(id),
  delivery_line_id int references sales_delivery_lines(id),
  issue_line_id int references sales_issue_lines(id),
  -- progress of a line billed before delivery: what was fulfilled and how much of its contract liability was released
  fulfilled_qty numeric(20,8) not null default 0,
  fulfilled_metres bigint not null default 0,
  released_net bigint not null default 0,
  dispatched_qty numeric(20,8) not null default 0,
  -- what notes took from the line
  credited_net bigint not null default 0,
  credited_vat bigint not null default 0,
  unique (document_id, line_no)
);
create index sales_invoice_lines_order_line on sales_invoice_lines(order_line_id) where order_line_id is not null;

create table sales_returns (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  date date not null,
  branch_id int not null references branches(id),
  party_id int not null references parties(id),
  invoice_document_id int references sal_documents(id),
  delivery_part_id int references sales_delivery_parts(id),
  warehouse_id int not null references warehouses(id),
  reason text not null,
  receipt_ref text,
  document_id int references sal_documents(id),
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create table sales_return_lines (
  id serial primary key,
  company_id int not null references companies(id),
  return_id int not null references sales_returns(id),
  issue_line_id int not null references sales_issue_lines(id),
  invoice_line_id int references sales_invoice_lines(id),
  delivery_line_id int references sales_delivery_lines(id),
  item_id int not null references items(id),
  condition text not null check (condition in ('sound','quarantine','damaged')),
  metres bigint not null check (metres > 0),
  contract_qty numeric(20,8),
  actual_qty bigint not null,
  actual_cost bigint not null,
  pending_qty bigint not null default 0,
  pending_cost bigint not null default 0,
  -- the consideration this return can still settle by a note, and what notes have settled
  net bigint not null default 0,
  vat bigint not null default 0,
  settled_net bigint not null default 0,
  settled_vat bigint not null default 0,
  roll_id int references rolls(id),
  -- the stock event this return line made and the rolls (by the roll the sale took) it restored
  event_id int references stock_events(id),
  rolls jsonb not null default '[]'
);

create table sales_note_lines (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  invoice_line_id int references sales_invoice_lines(id),
  return_line_id int references sales_return_lines(id),
  delivery_line_id int references sales_delivery_lines(id),
  target text not null check (target in ('revenue','contract','unbilled')),
  account_id int not null references accounts(id),
  net bigint not null,
  vat bigint not null
);

-- ---------------------------------------------------------------- money: allocations, requests, custody, impairment
create table sales_allocations (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  source_kind text not null check (source_kind in ('receipt','advance','credit')),
  source_document_id int not null references sal_documents(id),
  target_document_id int not null references sal_documents(id),
  amount bigint not null check (amount > 0),
  reversed bigint not null default 0,
  created_at timestamptz not null default now()
);
create index sales_allocations_target on sales_allocations(target_document_id);

create table sales_advance_requests (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  date date not null,
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  order_id int references sales_orders(id),
  amount bigint not null check (amount > 0),
  currency text not null default 'SAR',
  note text,
  status text not null default 'open' check (status in ('open','received','cancelled')),
  advance_document_id int references sal_documents(id),
  created_by int, created_at timestamptz not null default now()
);

create table sales_custody (
  id serial primary key,
  company_id int not null references companies(id),
  rep_id int not null references sales_reps(id),
  document_id int not null references sal_documents(id),
  kind text not null check (kind in ('receipt','deposit','transfer_out','transfer_in')),
  amount bigint not null,
  created_at timestamptz not null default now()
);

create table sales_ecl (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  date date not null,
  scope jsonb not null,
  previous bigint not null,
  target bigint not null check (target >= 0),
  delta bigint not null,
  method text,
  evidence text,
  document_id int references sal_documents(id),
  created_by int, created_at timestamptz not null default now()
);
create table sales_writeoffs (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  source_document_id int not null references sal_documents(id),
  document_id int not null references sal_documents(id),
  amount bigint not null check (amount > 0),
  allowance_used bigint not null,
  loss bigint not null,
  recovered bigint not null default 0,
  reason text not null,
  created_at timestamptz not null default now(),
  check (recovered <= amount)
);

-- the internal tax record of an invoice, advance or note; submission to the authority is a separate integration
create table sales_tax_documents (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null unique references sal_documents(id),
  doc_kind text not null,
  invoice_type text not null,
  uuid uuid not null,
  icv int not null,
  hash text not null,
  previous_hash text,
  qr text,
  status text not null default 'internal' check (status in ('internal','pending_clearance','cleared','reported','rejected','unknown')),
  original_document_id int references sal_documents(id),
  attempts jsonb not null default '[]',
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- engine tables the new events extend
alter table sal_payments drop constraint sal_payments_method_check;
alter table sal_payments add constraint sal_payments_method_check check (method in ('cash','transfer','mada','card','rep'));
alter table sal_payments add column rep_id int references sales_reps(id);
alter table sal_payments add column reversed bigint not null default 0;
alter table sal_open add column due_date date;
alter table sal_open add column line_id int;
alter table sal_documents add column branch_note text;

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['customer_addresses','sales_settings','sales_rep_branches','commission_plans','commission_accruals','commission_sources',
    'price_lists','price_list_lines','sales_quotes','sales_quote_lines','sales_quote_conversions','sales_orders','sales_order_lines',
    'sales_order_revisions','sales_exceptions','sales_reservations','sales_reservation_rolls','sales_reservation_events',
    'sales_dispatches','sales_dispatch_lines','sales_dispatch_rolls','sales_dispatch_returns','sales_delivery_parts','sales_issue_lines',
    'sales_delivery_lines','sales_invoice_lines','sales_returns','sales_return_lines','sales_note_lines','sales_allocations',
    'sales_advance_requests','sales_custody','sales_ecl','sales_writeoffs','sales_tax_documents'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
    if coalesce(app_role, '') <> '' then
      execute format('grant select,insert,update on public.%I to %I', t, app_role);
    end if;
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant delete on public.customer_addresses, public.sales_rep_branches, public.price_list_lines, public.sales_quote_lines, public.sales_order_lines to %I', app_role);
    foreach t in array array['customer_addresses','commission_plans','commission_accruals','commission_sources','price_lists','price_list_lines',
      'sales_quotes','sales_quote_lines','sales_quote_conversions','sales_orders','sales_order_lines','sales_order_revisions','sales_exceptions',
      'sales_reservations','sales_reservation_rolls','sales_reservation_events','sales_dispatches','sales_dispatch_lines','sales_dispatch_rolls',
      'sales_dispatch_returns','sales_delivery_parts','sales_issue_lines','sales_delivery_lines','sales_invoice_lines','sales_returns',
      'sales_return_lines','sales_note_lines','sales_allocations','sales_advance_requests','sales_custody','sales_ecl','sales_writeoffs',
      'sales_tax_documents'] loop
      execute format('grant usage,select on sequence public.%I to %I', t || '_id_seq', app_role);
    end loop;
  end if;
end $$;

-- a returned piece is linked to the roll it was cut from
alter table roll_events drop constraint roll_events_kind_check;
alter table roll_events add constraint roll_events_kind_check check (kind in ('hold','release','split','move','reconcile','return'));

-- An incomplete screen draft of a sales document (COM-02): kept as typed, never a source for another document. Once its
-- operation succeeds it points to the result and cannot produce it again.
create table sales_drafts (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null check (kind in ('customer','price_list','quote','order','reservation','dispatch','delivery','invoice','return','note','receipt','advance','sample','rep','plan')),
  title text,
  payload jsonb not null,
  result_kind text,
  result_id int,
  created_by int not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index sales_drafts_owner on sales_drafts(company_id, kind, created_by);
do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.sales_drafts enable row level security;
  alter table public.sales_drafts force row level security;
  create policy company_only on public.sales_drafts using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update,delete on public.sales_drafts to %I', app_role);
    execute format('grant usage,select on sequence public.sales_drafts_id_seq to %I', app_role);
  end if;
end $$;
