-- Deleting a sales invoice from the list (2026-11-18): an invoice nothing has touched yet (no payment, note, return,
-- dispatch, and not sent to the authority) is cancelled by a reversing entry. The invoice document itself stays as
-- issued (sales documents are immutable evidence); the cancellation is its own record, and every screen reads the
-- invoice as «deleted» from it. Its tax record is marked cancelled so the e-invoice sweep never sends it.
alter table sales_tax_documents drop constraint if exists sales_tax_documents_status_check;
alter table sales_tax_documents add constraint sales_tax_documents_status_check
  check (status in ('internal','pending_clearance','cleared','reported','rejected','unknown','cancelled'));

create table sales_invoice_cancellations (
  id          serial primary key,
  company_id  int not null references companies(id),
  document_id int not null unique references sal_documents(id),
  reason      text not null,
  entry_id    int references journal_entries(id),
  returns     jsonb not null default '[]',
  created_by  int not null references users(id),
  created_at  timestamptz not null default now()
);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.sales_invoice_cancellations enable row level security;
  alter table public.sales_invoice_cancellations force row level security;
  create policy company_only on public.sales_invoice_cancellations
    using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.sales_invoice_cancellations to %I', app_role);
    execute format('grant usage,select on sequence public.sales_invoice_cancellations_id_seq to %I', app_role);
  end if;
end $$;
