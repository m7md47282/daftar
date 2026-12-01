-- A receipt document names the stock events and rolls it created (spec 2026-10-20 C §10: the receipts list shows each
-- operation with its rolls and entry). Stock events and roll moves are append-only, so the link is its own row.
create table pur_document_links (
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  event_id int references stock_events(id),
  roll_id int references rolls(id),
  check ((event_id is null) <> (roll_id is null))
);
create index pur_document_links_document on pur_document_links(document_id);
create index pur_document_links_roll on pur_document_links(roll_id) where roll_id is not null;

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.pur_document_links enable row level security;
  alter table public.pur_document_links force row level security;
  create policy company_only on public.pur_document_links using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.pur_document_links to %I', app_role);
  end if;
end $$;
