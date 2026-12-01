-- Settlement documents keep every allocation component. Credit lots, notes and
-- dated tax files live here so an as-of statement is history, not today's remaining.
-- Withholding and tax profiles stay off until an approved dated file is named.

create table tax_files (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null check (kind in ('vat','import_vat','reverse_charge','partial_recovery','withholding')),
  version int not null,
  name text not null,
  effective_from date not null,
  effective_to date,
  rate_ppm bigint not null default 0,
  recoverable_ppm bigint not null default 1000000,
  gross_up boolean not null default false,
  state text not null default 'draft' check (state in ('draft','approved','revoked')),
  payload jsonb not null default '{}',
  approved_by int,
  approved_at timestamptz,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, kind, version)
);

create table settlement_documents (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  party_id int not null references parties(id),
  kind text not null check (kind in ('payment','collection','offset','cross','advance_cancel')),
  cash_account_id int references accounts(id),
  cash_branch_id int references branches(id),
  liability_branch_id int references branches(id),
  currency text not null,
  rate bigint not null,
  fee_base bigint not null default 0,
  fee_account_id int references accounts(id),
  tax_file_id int references tax_files(id),
  withholding_file_id int references tax_files(id),
  unique (document_id)
);

create table settlement_allocations (
  id serial primary key,
  company_id int not null references companies(id),
  settlement_id int not null references settlement_documents(id),
  lot_id int not null references supplier_open(id),
  original_amount bigint not null,
  ap_carrying_removed bigint not null default 0,
  advance_historical_removed bigint not null default 0,
  credit_carrying_removed bigint not null default 0,
  cash_base bigint not null default 0,
  acquisition_cost_adjustment bigint not null default 0,
  realized_fx bigint not null default 0,
  tax_conversion bigint not null default 0,
  fee_component bigint not null default 0
);

create table lot_ledger (
  id serial primary key,
  company_id int not null references companies(id),
  lot_id int not null references supplier_open(id),
  document_id int references pur_documents(id),
  date date not null,
  original_delta bigint not null default 0,
  remaining_delta bigint not null default 0,
  carrying_delta bigint not null default 0,
  historical_delta bigint not null default 0
);

create table supplier_notes (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  source_document_id int references pur_documents(id),
  return_document_id int references pur_documents(id),
  kind text not null check (kind in ('credit','debit')),
  scope text not null check (scope in ('source','rolls','metres','price')),
  metres bigint not null default 0,
  price_only boolean not null default false,
  unique (document_id)
);

create table supplier_note_rolls (
  company_id int not null,
  note_id int not null references supplier_notes(id),
  roll_id int not null references rolls(id),
  metres bigint not null,
  primary key (note_id, roll_id)
);

insert into lot_ledger (company_id, lot_id, document_id, date, original_delta, remaining_delta, carrying_delta, historical_delta)
select s.company_id, s.id, s.document_id, coalesce(d.date, current_date),
       s.original, s.remaining_original, s.carrying_base, s.historical_base
from supplier_open s
left join pur_documents d on d.id = s.document_id
where not exists (select 1 from lot_ledger l where l.lot_id = s.id);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array[
    'tax_files','settlement_documents','settlement_allocations','lot_ledger','supplier_notes','supplier_note_rolls'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  foreach t in array array['settlement_documents','settlement_allocations','lot_ledger','supplier_notes','supplier_note_rolls'] loop
    execute format('create trigger %I_immutable before update or delete on public.%I for each row execute function public.forbid_evidence_change()', t, t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.tax_files to %I', app_role);
    execute format('grant usage,select on sequence public.tax_files_id_seq to %I', app_role);
    foreach t in array array['settlement_documents','settlement_allocations','lot_ledger','supplier_notes','supplier_note_rolls'] loop
      execute format('grant select,insert on public.%I to %I', t, app_role);
      if t <> 'supplier_note_rolls' then
        execute format('grant usage,select on sequence public.%I_id_seq to %I', t, app_role);
      end if;
      execute format('revoke update,delete,truncate,trigger on public.%I from %I', t, app_role);
    end loop;
  end if;
end $$;

create index lot_ledger_asof on lot_ledger(company_id, lot_id, date);
create index tax_files_live on tax_files(company_id, kind, effective_from desc) where state = 'approved';
create index settlement_allocations_doc on settlement_allocations(company_id, settlement_id);
create index supplier_notes_party on supplier_notes(company_id, document_id);
