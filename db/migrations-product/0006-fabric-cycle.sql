-- Fabric purchase and sales documents. Posted amounts stay in the journal.
-- Valuation rows are the company moving average and may change.
-- A posted fabric document is not updated; a correction is a new reversal row.

alter table memberships add column operation_grants text[];
alter table memberships add constraint memberships_operation_grants_known
  check (operation_grants is null or operation_grants <@ array['journal','invoice','fabric']::text[]);

create table item_valuations (
  company_id int not null references companies(id),
  item_id int not null references items(id),
  qty bigint not null default 0,
  value bigint not null default 0,
  average bigint not null default 0,
  last_actual bigint,
  pending_qty bigint not null default 0,
  pending_value bigint not null default 0,
  estimate bigint,
  version int not null default 0,
  primary key (company_id, item_id)
);

create table fabric_documents (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null check (kind in ('shipment','receipt','sale','advance','collection','reversal')),
  number int not null,
  date date not null,
  branch_id int references branches(id),
  party_id int references parties(id),
  entry_id int references journal_entries(id),
  reverses_id int references fabric_documents(id),
  request_id text,
  payload jsonb not null,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, kind, number),
  unique (company_id, request_id)
);
create index fabric_documents_company on fabric_documents(company_id, id desc);

create table fabric_open (
  document_id int primary key references fabric_documents(id),
  company_id int not null references companies(id),
  item_id int references items(id),
  remaining_net bigint not null,
  remaining_gross bigint not null,
  remaining_metres bigint not null
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['item_valuations','fabric_documents','fabric_open'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  create trigger fabric_documents_immutable before update or delete on fabric_documents
    for each row execute function public.forbid_evidence_change();
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.item_valuations to %I', app_role);
    execute format('grant select,insert,update,delete on public.fabric_open to %I', app_role);
    execute format('grant select,insert on public.fabric_documents to %I', app_role);
    execute format('grant usage,select on sequence public.fabric_documents_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.fabric_documents from %I', app_role);
    execute format('revoke delete,truncate,trigger on public.item_valuations from %I', app_role);
    execute format('revoke truncate,trigger on public.fabric_open from %I', app_role);
  end if;
end $$;
