-- E-invoicing straight to the authority's Fatoora gateway (2026-11-03). A company's connection is its device (EGS):
-- the private key and production certificate (the key and secret encrypted with the platform key), the environment it
-- was onboarded in, and the device's own invoice chain — its counter and the hash of the last document it signed.
create table einvoice_connections (
  company_id   int primary key references companies(id),
  provider     text not null default 'zatca',
  environment  text not null check (environment in ('sandbox','simulation','production')),
  credentials  jsonb not null,
  seller       jsonb not null,
  summary      jsonb not null default '{}',
  chain_icv    int not null default 0,
  chain_hash   text,                          -- null: the first document uses the initial hash
  since        timestamptz not null default now(), -- documents issued from here on are sent by the sweep
  connected_by int not null references users(id),
  connected_at timestamptz not null default now()
);

-- Each tax document keeps what was signed (and the authority's stamped copy once cleared), its place in the device
-- chain, and the authority's last answer. The internal hash/icv columns stay as they were (the system's own record).
alter table sales_tax_documents
  add column provider       text,
  add column signed_xml     text,
  add column cleared_xml    text,
  add column chain_icv      int,
  add column chain_hash     text,
  add column chain_previous text,
  add column warnings       jsonb not null default '[]',
  add column errors         jsonb not null default '[]',
  add column submitted_at   timestamptz;
create index sales_tax_documents_waiting on sales_tax_documents(company_id, icv) where status in ('internal','unknown');

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.einvoice_connections enable row level security;
  alter table public.einvoice_connections force row level security;
  create policy company_only on public.einvoice_connections
    using (company_id = public.ctx_company() or current_setting('app.platform', true) = 'on')
    with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.einvoice_connections to %I', app_role);
  end if;
end $$;
