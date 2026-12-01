-- Rolls keep a supplier number and a reserved state. A GRNI match stores the
-- acquisition / carrying / FX split so a later revaluation cannot be rewritten
-- into inventory. Estimates are dated; only one row wins a given scope.

alter table rolls add column if not exists supplier_roll_no text;
alter table rolls add column if not exists energy_group text;

do $$ begin
  alter table rolls drop constraint if exists rolls_status_check;
exception when undefined_object then null; end $$;

alter table rolls add constraint rolls_status_check
  check (status in ('available','in_transit','quarantine','reserved','exhausted','returned','consignment'));

create table grni_match_bridge (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  grni_id int not null references grni_lines(id),
  historical_acquisition_base bigint not null,
  monetary_carrying_base bigint not null,
  fx_revaluation_released bigint not null,
  unique (document_id)
);

create table item_estimates (
  id serial primary key,
  company_id int not null references companies(id),
  item_id int not null references items(id),
  shipment_id int references shipments(id),
  warehouse_id int references warehouses(id),
  estimate bigint not null,
  effective_from date not null,
  effective_to date,
  reason text not null,
  created_by int not null,
  created_at timestamptz not null default now()
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['grni_match_bridge','item_estimates'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  execute 'create trigger grni_match_bridge_immutable before update or delete on public.grni_match_bridge for each row execute function public.forbid_evidence_change()';
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.grni_match_bridge to %I', app_role);
    execute format('grant usage,select on sequence public.grni_match_bridge_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.grni_match_bridge from %I', app_role);
    execute format('grant select,insert,update on public.item_estimates to %I', app_role);
    execute format('grant usage,select on sequence public.item_estimates_id_seq to %I', app_role);
  end if;
end $$;

create index item_estimates_scope on item_estimates(company_id, item_id, effective_from desc);
