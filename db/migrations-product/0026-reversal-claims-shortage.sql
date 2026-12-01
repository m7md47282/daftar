-- Reversing a posted purchasing document, shipment shortages and quantity amendments, and a claims ledger
-- (handoff 2026-10-20, files 05 §12 PINV-18, 06 §11–12, 09 §4).

-- A posted purchasing document stays evidence: its only change is being marked reversed once, by the document that
-- reverses it. Every other update, and every delete, is still refused.
create function public.pur_document_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'المستند المرحّل سجل إثبات ولا يُحذف'; end if;
  if (to_jsonb(new) - 'reversed_by' - 'state') <> (to_jsonb(old) - 'reversed_by' - 'state')
     or old.reversed_by is not null or new.reversed_by is null or new.state <> 'reversed' then
    raise exception 'المستند المرحّل لا يُعدل؛ التصحيح بمستند عكس أو تسوية';
  end if;
  return new;
end $$;
drop trigger if exists pur_documents_immutable on pur_documents;
create trigger pur_documents_immutable before update or delete on pur_documents for each row execute function public.pur_document_guard();

-- What a shipment settled without receiving it: a shortage (to loss or to a claim) or an accepted amendment of the
-- source quantity. A shortage moves its share of the shipment's clearing balance; an amendment posts nothing.
create table shipment_adjustments (
  id serial primary key,
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  item_id int not null references items(id),
  kind text not null check (kind in ('shortage','amend')),
  metres bigint not null,
  amount bigint not null default 0,
  outcome text check (outcome in ('loss','claim')),
  reason text not null,
  document_id int references pur_documents(id),
  claim_id int,
  created_by int references users(id),
  created_at timestamptz not null default now()
);

-- One claim per counterparty and source: what is owed to the company by a supplier or carrier, what was collected
-- and what was written off. Collections and write-offs never exceed the claim's own open amount.
create table supplier_claims (
  id serial primary key,
  company_id int not null references companies(id),
  number int not null,
  party_id int not null references parties(id),
  shipment_id int references shipments(id),
  source_document_id int references pur_documents(id),
  reason text not null,
  amount bigint not null check (amount > 0),
  collected bigint not null default 0,
  written_off bigint not null default 0,
  status text not null default 'open' check (status in ('open','partial','closed')),
  date date not null,
  document_id int references pur_documents(id),
  created_by int references users(id),
  created_at timestamptz not null default now(),
  unique (company_id, number),
  check (collected + written_off <= amount)
);
create table supplier_claim_moves (
  id serial primary key,
  company_id int not null references companies(id),
  claim_id int not null references supplier_claims(id),
  kind text not null check (kind in ('collect','write_off')),
  amount bigint not null check (amount > 0),
  date date not null,
  document_id int references pur_documents(id),
  created_by int references users(id),
  created_at timestamptz not null default now()
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['shipment_adjustments','supplier_claims','supplier_claim_moves'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant update (reversed_by, state) on public.pur_documents to %I', app_role);
    execute format('grant select,insert on public.shipment_adjustments to %I', app_role);
    execute format('grant usage,select on sequence public.shipment_adjustments_id_seq to %I', app_role);
    execute format('grant select,insert,update on public.supplier_claims to %I', app_role);
    execute format('grant usage,select on sequence public.supplier_claims_id_seq to %I', app_role);
    execute format('grant select,insert on public.supplier_claim_moves to %I', app_role);
    execute format('grant usage,select on sequence public.supplier_claim_moves_id_seq to %I', app_role);
    execute format('grant delete on public.shipment_sources to %I', app_role);
  end if;
end $$;
