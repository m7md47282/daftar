-- A purchase invoice becomes a document with lines instead of a payload blob.
-- A draft may be rewritten; once it posts, the rows are evidence and never change.
-- Nothing here rewrites what 0007 already posted: old documents keep their payload
-- and keep reading, and the engine fills the lines for every new document.

create table purchasing_document_lines (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  line_no int not null,
  kind text not null check (kind in ('goods','direct','shared','ineligible')),
  item_id int references items(id),
  description text,
  pricing_unit text not null default 'metre' check (pricing_unit in ('metre','roll')),
  metres bigint not null default 0,
  rolls int not null default 0,
  -- the supplier's own numbers, before anything is converted
  original_net bigint not null default 0,
  original_discount bigint not null default 0,
  original_tax bigint not null default 0,
  -- the same line in company money
  net_base bigint not null default 0,
  discount_base bigint not null default 0,
  tax_base bigint not null default 0,
  recoverable_ppm bigint not null default 1000000,
  allocation_method text,
  margin_group text,
  unique (document_id, line_no)
);

-- One invoice line can belong to two shipments (PUR-AT35, SET-38). The shares
-- are stored, not recomputed, so a later rate change cannot silently move cost.
create table purchase_line_shipment_allocations (
  id serial primary key,
  company_id int not null references companies(id),
  line_id int not null references purchasing_document_lines(id),
  shipment_id int references shipments(id),
  scope text not null default 'shipment' check (scope in ('shipment','unallocated')),
  base_amount bigint not null,
  metres bigint not null default 0,
  rolls int not null default 0
);

-- Tax is a component of the document, not a rate in code. Import VAT, reverse
-- charge and withholding each arrive as their own component with their own base.
create table document_tax_components (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  line_id int references purchasing_document_lines(id),
  kind text not null check (kind in ('vat','import_vat','reverse_charge','withholding','other')),
  code text,
  rate_ppm bigint not null default 0,
  original_base bigint not null default 0,
  original_amount bigint not null default 0,
  taxable_base bigint not null default 0,
  amount_base bigint not null default 0,
  recoverable_base bigint not null default 0,
  conversion_difference bigint not null default 0
);

-- Where a later cost landed. A cost that arrives after the metres moved cannot
-- all go to stock; these buckets are what the replay actually decided.
create table source_cost_adjustments (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  source_document_id int references pur_documents(id),
  shipment_id int references shipments(id),
  item_id int references items(id),
  bucket text not null check (bucket in ('unreceived','stock','cogs','return','damage','rounding')),
  amount bigint not null
);

alter table pur_documents add column if not exists state text not null default 'posted';
alter table pur_documents add column if not exists reversed_by int references pur_documents(id);
alter table pur_documents add column if not exists reverses int references pur_documents(id);
alter table pur_documents add column if not exists issue_date date;
alter table pur_documents add column if not exists supply_date date;
alter table pur_documents add column if not exists due_date date;
alter table pur_documents add column if not exists tax_point_date date;
alter table pur_documents add column if not exists supplier_snapshot jsonb;

do $$ begin
  alter table pur_documents add constraint pur_documents_state_ck
    check (state in ('draft','review','approved','posted','reversed'));
exception when duplicate_object then null; end $$;

-- A draft is not evidence. The immutability trigger from 0007 refuses every
-- update, so drafts live in their own table until they post.
create table pur_drafts (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null,
  state text not null default 'draft' check (state in ('draft','review','approved')),
  date date not null,
  branch_id int references branches(id),
  party_id int references parties(id),
  shipment_id int references shipments(id),
  external_ref text,
  currency text not null default 'SAR',
  fx_rate bigint not null default 1000000,
  body jsonb not null,
  posted_document_id int references pur_documents(id),
  created_by int not null,
  created_at timestamptz not null default now(),
  updated_by int,
  updated_at timestamptz not null default now()
);

-- Several allocation drafts can sit side by side for comparison. Only one is
-- approved, and it goes stale the moment its sources, rates or quantities move.
alter table allocation_versions add column if not exists label text;
alter table allocation_versions add column if not exists plan jsonb;
alter table allocation_versions add column if not exists planning_only boolean not null default false;
alter table allocation_versions add column if not exists superseded_by int references allocation_versions(id);

alter table allocation_rows add column if not exists method text;
alter table allocation_rows add column if not exists revenue bigint not null default 0;

-- The scope that holds eligible cost nobody has assigned to a shipment yet
-- (PUR-S07, PUR-AT36). It is reclassed into shipments by one later document.
create table unallocated_cost (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  line_id int references purchasing_document_lines(id),
  party_id int references parties(id),
  base_amount bigint not null,
  remaining_base bigint not null,
  reclassed_by int references pur_documents(id)
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array[
    'purchasing_document_lines','purchase_line_shipment_allocations','document_tax_components',
    'source_cost_adjustments','pur_drafts','unallocated_cost'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  foreach t in array array[
    'purchasing_document_lines','purchase_line_shipment_allocations','document_tax_components','source_cost_adjustments'
  ] loop
    execute format('create trigger %I_immutable before update or delete on public.%I for each row execute function public.forbid_evidence_change()', t, t);
  end loop;
  if coalesce(app_role, '') <> '' then
    foreach t in array array['pur_drafts','unallocated_cost'] loop
      execute format('grant select,insert,update,delete on public.%I to %I', t, app_role);
      execute format('grant usage,select on sequence public.%I_id_seq to %I', t, app_role);
    end loop;
    foreach t in array array[
      'purchasing_document_lines','purchase_line_shipment_allocations','document_tax_components','source_cost_adjustments'
    ] loop
      execute format('grant select,insert on public.%I to %I', t, app_role);
      execute format('grant usage,select on sequence public.%I_id_seq to %I', t, app_role);
      execute format('revoke update,delete,truncate,trigger on public.%I from %I', t, app_role);
    end loop;
  end if;
end $$;

create index purchasing_document_lines_doc on purchasing_document_lines(company_id, document_id);
create index purchase_line_shipment_allocations_line on purchase_line_shipment_allocations(company_id, line_id);
create index document_tax_components_doc on document_tax_components(company_id, document_id);
create index source_cost_adjustments_doc on source_cost_adjustments(company_id, document_id);
create index pur_drafts_open on pur_drafts(company_id, kind, state) where posted_document_id is null;
create index unallocated_cost_open on unallocated_cost(company_id) where reclassed_by is null;
