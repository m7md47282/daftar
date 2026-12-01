-- Logistics shipments. They track a delivery and may point at an invoice.
-- They do not post a journal entry, do not move stock, and do not change invoice totals.

create table cargo_shipments (
  id serial primary key,
  company_id int not null references companies(id),
  direction text not null check (direction in ('sale', 'purchase')),
  number int not null,
  date date not null,
  status text not null default 'draft' check (status in ('draft', 'prepared', 'in_transit', 'delivered', 'cancelled')),
  party_id int references parties(id),
  invoice_id int references invoices(id),
  branch_id int references branches(id),
  carrier text,
  tracking_no text,
  from_place text,
  to_place text,
  notes text,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, direction, number)
);
create index cargo_shipments_company on cargo_shipments(company_id, direction, id desc);
create index cargo_shipments_invoice on cargo_shipments(company_id, invoice_id);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.cargo_shipments enable row level security;
  alter table public.cargo_shipments force row level security;
  create policy company_only on public.cargo_shipments
    using (company_id = public.ctx_company())
    with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select, insert, update, delete on public.cargo_shipments to %I', app_role);
    execute format('grant usage, select on sequence public.cargo_shipments_id_seq to %I', app_role);
  end if;
end $$;
