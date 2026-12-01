-- IAS 7 is a declared design basis for direct cash-flow reports, not an IFRS
-- compliance certificate. No account code/name inference or historical
-- financial backfill is performed: existing companies need explicit metadata.
alter table report_snapshots drop constraint report_snapshots_report_type_check;
alter table report_snapshots add constraint report_snapshots_report_type_check
  check (report_type in ('trial_balance','income_statement','balance_sheet','equity_changes','worksheet','ledger','cash_flow'));

create table cash_flow_policies (
  id serial primary key,
  company_id int not null references companies(id),
  valid_from date not null,
  valid_to date not null,
  annual_period_start date not null,
  regime text not null check (regime in ('ias7_before_ifrs18','ias7_ifrs18_general')),
  entity_basis text not null check (entity_basis='general_no_specified_main_activity'),
  method text not null default 'direct' check (method = 'direct'),
  framework text not null default 'ias7_design_basis' check (framework = 'ias7_design_basis'),
  interest_paid text not null check (interest_paid in ('operating','financing')),
  interest_received text not null check (interest_received in ('operating','investing')),
  dividends_received text not null check (dividends_received in ('operating','investing')),
  dividends_paid text not null check (dividends_paid in ('operating','financing')),
  -- Investing/financing tax attribution needs underlying-operation evidence
  -- beyond this bounded design; the supported policy is operating only.
  income_taxes text not null check (income_taxes = 'operating'),
  rationale text not null check (length(btrim(rationale)) between 1 and 4000),
  created_by int not null references users(id),
  created_at timestamptz not null default clock_timestamp(),
  check (valid_to >= valid_from),
  -- IFRS 18 changes the general-entity options for annual periods beginning
  -- from 2027. The explicit annual period and entity basis prevent silently
  -- borrowing an older or sector-specific policy.
  check ((regime='ias7_before_ifrs18' and annual_period_start<date '2027-01-01')
    or (regime='ias7_ifrs18_general' and annual_period_start>=date '2027-01-01'
      and interest_paid='financing' and dividends_paid='financing'
      and interest_received='investing' and dividends_received='investing')),
  exclude using gist (company_id with =, daterange(valid_from,valid_to,'[]') with &&)
);

-- A new dated definition takes effect from its stated date. Earlier definitions
-- stay present, allowing old snapshots to retain their original metadata.
create table cash_flow_account_definitions (
  id serial primary key,
  company_id int not null references companies(id),
  account_id int not null,
  valid_from date not null,
  kind text not null check (kind in ('cash','cash_equivalent','non_cash')),
  activity text check (activity in ('operating','investing','financing')),
  semantic text not null default 'general' check (semantic in
    ('general','interest_paid','interest_received','dividends_received','dividends_paid','income_taxes')),
  rationale text not null check (length(btrim(rationale)) between 1 and 4000),
  created_by int not null references users(id),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (company_id,account_id) references accounts(company_id,id),
  unique (company_id,account_id,valid_from),
  check (kind='non_cash' or (activity is null and semantic='general'))
);

-- Explicit allocations describe an existing immutable entry; they never alter
-- its amount, line, author, date or source. Latest id is the current revision.
create table cash_flow_entry_classifications (
  id serial primary key,
  company_id int not null references companies(id),
  entry_id int not null,
  allocations jsonb not null default '[]'::jsonb check (jsonb_typeof(allocations)='array'),
  noncash_note text,
  reason text not null check (length(btrim(reason)) between 1 and 4000),
  created_by int not null references users(id),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (company_id,entry_id) references journal_entries(company_id,id)
);
create index cash_flow_entry_classification_revision on cash_flow_entry_classifications(company_id,entry_id,id desc);

create function guard_cash_flow_metadata() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
declare actor int := nullif(current_setting('app.user_id',true),'')::int;
  a public.accounts%rowtype; annual_start date; allocation jsonb; cash_id bigint; other_id bigint;
begin
  if actor is null or current_setting('app.branch_scope',true) is distinct from 'all'
     or not exists(select 1 from public.users u join public.companies co on co.id=new.company_id
       where u.id=actor and u.active and (
         (co.status='active' and (co.expires_at is null or co.expires_at>clock_timestamp())
           and exists(select 1 from public.memberships m where m.company_id=new.company_id
             and m.user_id=actor and m.role='manager' and m.status='active'))
         -- Match resolveCtx's explicit platform-support path. A current employee
         -- membership in a live company takes precedence over global admin.
         or (u.is_platform_admin and not (co.status='active'
           and (co.expires_at is null or co.expires_at>clock_timestamp())
           and exists(select 1 from public.memberships m where m.company_id=new.company_id
             and m.user_id=actor and m.status='active'))))) then
    raise exception 'تعريفات التدفقات تحتاج مدير الشركة ونطاقها الكامل';
  end if;
  -- Metadata actor is taken from the authenticated transaction context.
  new.created_by := actor;
  new.created_at := clock_timestamp();
  if tg_table_name='cash_flow_policies' then
    select start_date into annual_start from public.fiscal_years where company_id=new.company_id
      and new.valid_from>=start_date and new.valid_to<=end_date;
    if not found or new.annual_period_start is distinct from annual_start
       or new.regime is distinct from (case when annual_start<date '2027-01-01'
         then 'ias7_before_ifrs18' else 'ias7_ifrs18_general' end) then
      raise exception 'سياسة التدفقات تحتاج سنة مالية واحدة وأساس إصدار متفقًا مع بدايتها';
    end if;
  elsif tg_table_name='cash_flow_account_definitions' then
    select * into a from public.accounts where company_id=new.company_id and id=new.account_id for share;
    if not found or a.is_group or a.deleted_at is not null or new.valid_from<a.start_date
       or (a.stop_date is not null and new.valid_from>a.stop_date) then
      raise exception 'تعريف التدفق يحتاج حسابًا فرعيًا محليًا ساريًا';
    end if;
    if new.kind in ('cash','cash_equivalent') and (a.classification<>'asset' or a.closing<>'permanent') then
      raise exception 'النقد وما في حكمه يحتاج حساب أصل دائم';
    end if;
  elsif tg_table_name='cash_flow_entry_classifications' then
    if not exists(select 1 from public.journal_entries where company_id=new.company_id
      and id=new.entry_id and purpose not in ('opening','closing')) then
      raise exception 'أرصدة الافتتاح والإقفال ليست أنشطة تدفق';
    end if;
    for allocation in select value from jsonb_array_elements(new.allocations) loop
      if jsonb_typeof(allocation) is distinct from 'object'
         or coalesce(allocation->>'cash_line_id','') !~ '^[1-9][0-9]*$'
         or coalesce(allocation->>'counterpart_line_id','') !~ '^[1-9][0-9]*$'
         or jsonb_typeof(allocation->'amount') is distinct from 'string'
         or coalesce(allocation->>'amount','') !~ '^[0-9]{1,18}(\.[0-9]{1,2})?$'
         or (allocation->>'amount')::numeric<=0 or (allocation->>'amount')::numeric>9999999999999999.99
         or coalesce(allocation->>'activity','') not in ('operating','investing','financing','internal_transfer') then
        raise exception 'تخصيص التدفق يحتاج سطرين ومبلغًا عشريًا موجبًا ونشاطًا معلومًا';
      end if;
      cash_id := (allocation->>'cash_line_id')::bigint;
      other_id := (allocation->>'counterpart_line_id')::bigint;
      if cash_id=other_id or not exists(select 1 from public.journal_lines
           where company_id=new.company_id and entry_id=new.entry_id and id=cash_id)
         or not exists(select 1 from public.journal_lines
           where company_id=new.company_id and entry_id=new.entry_id and id=other_id) then
        raise exception 'أسطر التخصيص يجب أن تنتمي إلى القيد والشركة نفسيهما';
      end if;
    end loop;
  end if;
  return new;
end $$;

create function advance_cash_flow_revision() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  update public.companies set book_version=book_version+1 where id=new.company_id;
  if not found then raise exception 'شركة تعريف التدفق غير موجودة في النطاق المسموح'; end if;
  return new;
end $$;

-- A dated cash meaning already promises an asset leaf. Even an account with
-- no journal use yet must not lose that meaning through a concurrent chart
-- edit. Keeping historical cash definitions also preserves snapshot tracing.
create function guard_cash_flow_account_structure() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  if (new.is_group or new.classification<>'asset' or new.closing is distinct from 'permanent'
      or new.deleted_at is not null) and exists(select 1 from public.cash_flow_account_definitions
        where company_id=old.company_id and account_id=old.id and kind in ('cash','cash_equivalent')) then
    raise exception 'الحساب ذو تعريف نقدي تاريخي يبقى أصلًا دائمًا فرعيًا';
  end if;
  return new;
end $$;
create trigger cash_flow_account_structure before update of classification,closing,is_group,deleted_at on accounts
  for each row execute function guard_cash_flow_account_structure();

do $$
declare t text; app_role text := current_setting('daftar.app_role',true);
begin
  foreach t in array array['cash_flow_policies','cash_flow_account_definitions','cash_flow_entry_classifications'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('alter table public.%I force row level security',t);
    execute format('create policy company_only on public.%I using (company_id=public.ctx_company()) with check (company_id=public.ctx_company())',t);
    execute format('create trigger %I before insert on public.%I for each row execute function public.guard_cash_flow_metadata()',t||'_valid',t);
    execute format('create trigger %I before update or delete on public.%I for each row execute function public.forbid_evidence_change()',t||'_immutable',t);
    execute format('create trigger %I after insert on public.%I for each row execute function public.advance_cash_flow_revision()',t||'_revision',t);
    if coalesce(app_role,'')<>'' then
      execute format('grant select,insert on public.%I to %I',t,app_role);
      execute format('grant usage,select on sequence public.%I to %I',t||'_id_seq',app_role);
      execute format('revoke update,delete,truncate,trigger on public.%I from %I',t,app_role);
    end if;
  end loop;
  if coalesce(app_role,'')<>'' then
    execute format('revoke all on function public.guard_cash_flow_metadata(),public.advance_cash_flow_revision(),public.guard_cash_flow_account_structure() from %I',app_role);
  end if;
end $$;
revoke all on function guard_cash_flow_metadata(),advance_cash_flow_revision(),guard_cash_flow_account_structure() from public;
