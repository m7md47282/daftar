-- Sales cycle on the shared stock events and journal.
-- Posted sales documents are not updated. Open balances, reservations and payment state may change.

alter table parties add column billing jsonb not null default '{}';
alter table parties add column credit_limit bigint;
alter table parties add column credit_days int;
alter table parties add column stopped boolean not null default false;

alter table stock_events add column pending_qty bigint not null default 0;
alter table stock_events add column pending_cost bigint not null default 0;

do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.stock_events'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%kind%'
  loop
    execute format('alter table public.stock_events drop constraint %I', r.conname);
  end loop;
end $$;

alter table stock_events add constraint stock_events_kind_check
  check (kind in ('receipt','issue','damage','supplier_return','customer_return'));

create table sal_documents (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null,
  number int not null,
  date date not null,
  branch_id int references branches(id),
  party_id int references parties(id),
  entry_id int references journal_entries(id),
  request_id text,
  payload jsonb not null,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, kind, number),
  unique (company_id, request_id)
);
create index sal_documents_company on sal_documents(company_id, id desc);

create table sal_open (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  party_id int not null references parties(id),
  item_id int references items(id),
  kind text not null check (kind in ('ar','deferred','unbilled','advance','credit')),
  remaining_base bigint not null,
  remaining_metres bigint not null default 0,
  vat_remaining bigint not null default 0
);

create table sal_reservations (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  item_id int not null references items(id),
  roll_id int references rolls(id),
  warehouse_id int references warehouses(id),
  metres bigint not null,
  used bigint not null default 0,
  released bigint not null default 0,
  status text not null default 'open' check (status in ('open','closed'))
);

create table sal_payments (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  method text not null check (method in ('cash','transfer','mada')),
  status text not null check (status in ('pending','confirmed','failed','cancelled')),
  amount bigint not null,
  account_id int references accounts(id),
  provider_ref text,
  settled bigint not null default 0
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['sal_documents','sal_open','sal_reservations','sal_payments'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  create trigger sal_documents_immutable before update or delete on sal_documents
    for each row execute function public.forbid_evidence_change();
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.sal_documents to %I', app_role);
    execute format('grant select,insert,update,delete on public.sal_open to %I', app_role);
    execute format('grant select,insert,update on public.sal_reservations to %I', app_role);
    execute format('grant select,insert,update on public.sal_payments to %I', app_role);
    execute format('grant usage,select on sequence public.sal_documents_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.sal_open_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.sal_reservations_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.sal_payments_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.sal_documents from %I', app_role);
  end if;
end $$;
