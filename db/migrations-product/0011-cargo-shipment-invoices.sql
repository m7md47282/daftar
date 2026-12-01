-- A shipment groups many invoices (goods, freight, customs, clearance …); an invoice sits in at most one shipment.
-- The grouping is for viewing the shipment's costs only: it posts no entry and does not touch item cost.
-- A shipment is open when created and is closed once all its costs are in; a closed shipment takes no more invoices.

create table cargo_shipment_invoices (
  company_id int not null references companies(id),
  shipment_id int not null references cargo_shipments(id) on delete cascade,
  invoice_id int not null references invoices(id),
  linked_by int not null,
  linked_at timestamptz not null default now(),
  primary key (invoice_id)
);
create index cargo_shipment_invoices_shipment on cargo_shipment_invoices(company_id, shipment_id);

insert into cargo_shipment_invoices(company_id, shipment_id, invoice_id, linked_by, linked_at)
select distinct on (invoice_id) company_id, id, invoice_id, created_by, created_at
from cargo_shipments where invoice_id is not null
order by invoice_id, id;

drop index cargo_shipments_invoice;
alter table cargo_shipments drop column invoice_id;

alter table cargo_shipments drop constraint cargo_shipments_status_check;
update cargo_shipments set status = case when status in ('delivered', 'cancelled') then 'closed' else 'open' end;
alter table cargo_shipments alter column status set default 'open';
alter table cargo_shipments add constraint cargo_shipments_status_check check (status in ('open', 'closed'));

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.cargo_shipment_invoices enable row level security;
  alter table public.cargo_shipment_invoices force row level security;
  create policy company_only on public.cargo_shipment_invoices
    using (company_id = public.ctx_company())
    with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select, insert, update, delete on public.cargo_shipment_invoices to %I', app_role);
  end if;
end $$;
