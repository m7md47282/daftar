-- VAT settings (handoff «شاشة إعدادات ضريبة القيمة المضافة» v1.0). A tax definition holds what never changes
-- (code, category, mechanism); its dated versions hold the rate, names, usage, reason rule and the two accounts.
-- Versions are never rewritten. Documents keep a snapshot of the version they used.

create table tax_definitions (
  id serial primary key,
  company_id int not null references companies(id),
  code text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
  category text not null check (category in ('S','Z','E','O')),
  mechanism text not null check (mechanism in ('domestic','import_paid','reverse_charge','import_return')),
  active boolean not null default true,
  version int not null default 1,
  created_by int not null,
  created_at timestamptz not null default now(),
  updated_by int,
  updated_at timestamptz,
  unique (company_id, code),
  check (mechanism = 'domestic' or category = 'S')
);

create table tax_definition_versions (
  id serial primary key,
  company_id int not null references companies(id),
  definition_id int not null references tax_definitions(id),
  effective_from date not null,
  rate numeric(5,2) not null check (rate >= 0 and rate <= 100),
  name_ar text not null check (length(name_ar) between 1 and 160),
  name_en text check (name_en is null or length(name_en) between 1 and 160),
  for_purchase boolean not null,
  for_sale boolean not null,
  reason_required boolean not null,
  input_account_id int not null references accounts(id),
  output_account_id int not null references accounts(id),
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (definition_id, effective_from),
  check (for_purchase or for_sale)
);

-- The company's reference for paying import VAT through the return. Each change is a new row; the newest is current.
create table tax_import_authorizations (
  id serial primary key,
  company_id int not null references companies(id),
  enabled boolean not null,
  reference text check (reference is null or length(reference) between 1 and 160),
  valid_from date,
  valid_to date,
  created_by int not null,
  created_at timestamptz not null default now(),
  check (not enabled or (reference is not null and valid_from is not null and valid_to is not null and valid_to >= valid_from))
);

-- A customs declaration is one tax event per company, whichever invoice or treatment used it first.
create table customs_declarations (
  id serial primary key,
  company_id int not null references companies(id),
  customs_key text not null,
  reference text not null,
  declaration_date date not null,
  document_id int not null references pur_documents(id),
  mechanism text not null check (mechanism in ('import_paid','import_return')),
  base_halalas bigint not null check (base_halalas > 0),
  tax_halalas bigint not null check (tax_halalas >= 0),
  created_at timestamptz not null default now(),
  unique (company_id, customs_key)
);

-- What a purchase document applied: the definition version as it was, the amounts, and for the unpaid import
-- the disclosure prepared for the return. The disclosure is never posted from the invoice.
create table purchase_tax_snapshots (
  company_id int not null references companies(id),
  document_id int primary key references pur_documents(id),
  definition_id int not null references tax_definitions(id),
  version_id int not null references tax_definition_versions(id),
  mechanism text not null,
  snapshot jsonb not null,
  disclosure jsonb,
  created_at timestamptz not null default now()
);
create index purchase_tax_disclosure on purchase_tax_snapshots(company_id, mechanism);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['tax_definitions','tax_definition_versions','tax_import_authorizations','customs_declarations','purchase_tax_snapshots'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  foreach t in array array['tax_definition_versions','tax_import_authorizations','customs_declarations','purchase_tax_snapshots'] loop
    execute format('create trigger %I_immutable before update or delete on public.%I for each row execute function public.forbid_evidence_change()', t, t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.tax_definitions to %I', app_role);
    foreach t in array array['tax_definitions','tax_definition_versions','tax_import_authorizations','customs_declarations'] loop
      execute format('grant usage,select on sequence public.%I_id_seq to %I', t, app_role);
    end loop;
    foreach t in array array['tax_definition_versions','tax_import_authorizations','customs_declarations','purchase_tax_snapshots'] loop
      execute format('grant select,insert on public.%I to %I', t, app_role);
      execute format('revoke update,delete,truncate,trigger on public.%I from %I', t, app_role);
    end loop;
  end if;
end $$;
