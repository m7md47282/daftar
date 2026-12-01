-- The supplier card (handoff «قائمة الموردين وبطاقة إضافة مورد» v1.0). One card per supplier for the whole company.
-- Saving a card posts nothing. Documents keep their own snapshot; a later edit never rewrites them.
-- Address, legal name and VAT status stay in billing (as customers already keep them); the tax number stays in vat_number.

alter table parties add column reference text check (reference is null or length(reference) between 1 and 30);
alter table parties add column trade_name text;
alter table parties add column contact_name text;
alter table parties add column phone2 text;
alter table parties add column email2 text;
alter table parties add column website text;
alter table parties add column currency text;
alter table parties add column payables_account_id int references accounts(id);
alter table parties add column advance_account_id int references accounts(id);
alter table parties add column terms_mode text check (terms_mode in ('settings','custom'));
alter table parties add column terms_days int check (terms_days between 0 and 3650);
alter table parties add column branch_access text not null default 'all' check (branch_access in ('all','selected'));
alter table parties add column bank jsonb not null default '{}';
alter table parties add column custom_fields jsonb not null default '[]';
alter table parties add column notes text;
alter table parties add column linked_customer_id int references parties(id);
alter table parties add column request_id text;
alter table parties add column version int not null default 1;
alter table parties add column created_by int;
alter table parties add column updated_by int;
alter table parties add column updated_at timestamptz;

-- A reference belongs to one supplier forever, stopped ones included; case and outer spaces do not make a new one.
create unique index parties_reference on parties(company_id, kind, upper(btrim(reference))) where reference is not null;
create unique index parties_request on parties(company_id, request_id) where request_id is not null;

-- Explicit day counts kept by older cards stay explicit; nothing is turned into a moving policy.
update parties set terms_mode = 'custom', terms_days = credit_days where kind = 'supplier' and credit_days is not null and credit_days between 0 and 3650;
update parties set terms_mode = 'settings' where kind = 'supplier' and terms_mode is null;

-- Chosen branches. "All branches" is its own mode, so a branch opened later is included without a new snapshot.
create table party_branches (
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  primary key (party_id, branch_id)
);
-- A card created inside one branch before this release keeps that branch as its scope.
insert into party_branches(company_id, party_id, branch_id)
  select company_id, id, branch_id from parties where kind = 'supplier' and branch_id is not null;
update parties set branch_access = 'selected' where kind = 'supplier' and branch_id is not null;

-- Who changed a supplier's accounts or classification, when, why, from what to what. Never edited.
create table party_account_log (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  before jsonb not null,
  after jsonb not null,
  reason text not null,
  created_by int not null,
  created_at timestamptz not null default now()
);

-- Extra posting accounts the company marks as supplier advances (besides 11401). The mark is the permission, not the name.
create table account_tags (
  company_id int not null references companies(id),
  account_id int not null references accounts(id),
  tag text not null check (tag in ('supplier_advance')),
  created_by int not null,
  created_at timestamptz not null default now(),
  primary key (account_id, tag)
);

-- Purchasing defaults. A null term means no company default yet: documents then keep their own due date.
create table purchase_settings (
  company_id int primary key references companies(id),
  payment_days int check (payment_days between 0 and 3650),
  updated_by int,
  updated_at timestamptz not null default now()
);

-- Supplier files reuse the attachment store and its type and size policy.
alter table attachments add column party_id int references parties(id);
alter table attachments drop constraint attachments_check;
alter table attachments add constraint attachments_target check (draft_id is not null or entry_id is not null or party_id is not null);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['party_branches','party_account_log','account_tags','purchase_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  execute 'create trigger party_account_log_immutable before update or delete on public.party_account_log for each row execute function public.forbid_evidence_change()';
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,delete on public.party_branches to %I', app_role);
    execute format('grant select,insert,delete on public.account_tags to %I', app_role);
    execute format('grant select,insert,update on public.purchase_settings to %I', app_role);
    execute format('grant select,insert on public.party_account_log to %I', app_role);
    execute format('grant usage,select on sequence public.party_account_log_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.party_account_log from %I', app_role);
  end if;
end $$;
