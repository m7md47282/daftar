-- Receipts against a sale invoice of the older invoice screen (spec 2026-10-21 D03): the invoice's own remaining
-- balance falls with each receipt, the customer's ledger with it, and the same request posts once.
create table invoice_collections (
  id serial primary key,
  company_id int not null references companies(id),
  invoice_id int not null references invoices(id),
  amount bigint not null check (amount > 0),
  date date not null,
  cash_account_id int not null references accounts(id),
  entry_id int references journal_entries(id),
  ref text,
  request_id text,
  created_by int references users(id),
  created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create index invoice_collections_invoice on invoice_collections(invoice_id);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.invoice_collections enable row level security;
  alter table public.invoice_collections force row level security;
  create policy company_only on public.invoice_collections using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.invoice_collections to %I', app_role);
    execute format('grant usage,select on sequence public.invoice_collections_id_seq to %I', app_role);
  end if;
end $$;
