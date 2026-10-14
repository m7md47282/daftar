-- Stage 3A: preserve historical finance; add ownership and immutable-event guards.
-- The migration runner holds an exclusive upgrade lock and rejects unsafe legacy
-- rows before this DDL. NULL construction_xid means an already sealed legacy
-- entry, not an invented historical transaction or author.
alter table journal_entries add column construction_xid xid8;

-- Creation identity is optional; editing an existing draft keeps its separate
-- optimistic version contract. Existing drafts have no fabricated request.
alter table drafts add column request_id text;
alter table drafts add column request_hash text;
alter table drafts add constraint drafts_request_identity unique (company_id, request_id);
alter table drafts add constraint drafts_request_pair check ((request_id is null) = (request_hash is null));

create unique index one_company_opening on journal_entries(company_id) where purpose = 'opening';

create function stamp_journal_construction() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  -- A caller-supplied value can never authorize a later append transaction.
  new.construction_xid := pg_catalog.pg_current_xact_id();
  return new;
end $$;
create trigger journal_construction before insert on journal_entries
  for each row execute function stamp_journal_construction();

-- Commit ordering is represented by a monotonic revision, never now()'s
-- transaction-start timestamp. Every accepted new head owns one increment,
-- including constrained raw app INSERTs; a failed construction rolls it back.
create function guard_book_revision() returns trigger language plpgsql as $$
begin
  if new.book_version < old.book_version then raise exception 'مرجع الدفتر لا يعود إلى إصدار سابق'; end if;
  return new;
end $$;
create trigger companies_book_revision before update of book_version on companies
  for each row execute function guard_book_revision();
create function advance_journal_revision() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  update public.companies set book_version = book_version + 1 where id = new.company_id;
  if not found then raise exception 'شركة القيد غير موجودة في النطاق المسموح'; end if;
  return new;
end $$;
create trigger journal_book_revision after insert on journal_entries
  for each row execute function advance_journal_revision();

create function guard_journal_line_insert() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
declare h public.journal_entries%rowtype;
begin
  select * into h from public.journal_entries where id = new.entry_id;
  if not found or h.construction_xid is distinct from pg_catalog.pg_current_xact_id() then
    raise exception 'أسطر القيد تُبنى مع رأسه في معاملة واحدة؛ القيد الملتزم ثابت';
  end if;
  if new.company_id is distinct from h.company_id or new.date is distinct from h.date
     or new.purpose is distinct from h.purpose or new.batch_id is distinct from h.batch_id then
    raise exception 'شركة سطر القيد وتاريخه وغرضه ودفعة تسويته يجب أن تطابق الرأس';
  end if;
  return new;
end $$;
create trigger journal_lines_construction before insert on journal_lines
  for each row execute function guard_journal_line_insert();

-- Check the head at commit as well: a transaction with no line INSERT must fail.
-- Every line is one-sided/nonzero by the existing CHECK constraints.
drop trigger entry_balanced on journal_lines;
create or replace function check_entry_balanced() returns trigger language plpgsql security definer
set search_path = pg_catalog, public set row_security = off as $$
declare d numeric; c numeric; n int; original public.journal_entries%rowtype;
begin
  select coalesce(sum(debit),0), coalesce(sum(credit),0), count(*) into d, c, n
    from public.journal_lines where entry_id = new.id and company_id = new.company_id;
  if d <> c then raise exception 'القيد غير متوازن: المدين % لا يساوي الدائن %', d, c; end if;
  if n < 2 then raise exception 'القيد يحتاج سطرين مؤثرين على الأقل'; end if;
  if new.reverses_entry_id is not null then
    select * into original from public.journal_entries
      where id = new.reverses_entry_id and company_id = new.company_id;
    if not found or original.purpose = 'closing'
       or new.purpose is distinct from (case when original.purpose = 'adjustment' then 'adjustment' else 'normal' end)
       or new.branch_id is distinct from original.branch_id
       or new.equity_class is distinct from original.equity_class then
      raise exception 'العكس المرتبط لا يطابق الأصل كاملًا في الشركة والأبعاد والغرض';
    end if;
    -- EXCEPT ALL retains duplicate lines and their multiplicity. An employee
    -- seeing a balanced subset of a multi-branch original cannot label it a
    -- full reversal. This private trigger reads only the two fixed entry ids
    -- in NEW.company_id and returns no hidden line, amount, or dimension.
    if exists (
      (select account_id, debit, credit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = original.id and company_id = new.company_id
       except all
       select account_id, credit, debit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = new.id and company_id = new.company_id)
      union all
      (select account_id, credit, debit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = new.id and company_id = new.company_id
       except all
       select account_id, debit, credit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = original.id and company_id = new.company_id)
    ) then raise exception 'العكس المرتبط يجب أن يعكس جميع أسطر الأصل وأبعاده دون سقوط أو تكرار'; end if;
  end if;
  return null;
end $$;
create constraint trigger entry_complete after insert on journal_entries
  deferrable initially deferred for each row execute function check_entry_balanced();

-- Global identities are retained. A composite FK additionally proves ownership
-- without relying on visibility or a caller-controlled company context.
do $$
declare t text;
begin
  foreach t in array array['branches','accounts','parties','cost_centers','fiscal_years','periods',
    'review_cycles','adjustment_batches','journal_entries','drafts','closing_runs','sales_reps',
    'warehouses','items','invoices','vouchers'] loop
    execute format('alter table public.%I add constraint %I unique (company_id, id)', t, t || '_company_identity');
  end loop;
end $$;

do $$
declare r record;
begin
  for r in select * from (values
    ('memberships','branch_id','branches'), ('invitations','branch_id','branches'),
    ('branches','cash_account_id','accounts'), ('warehouses','branch_id','branches'), ('sales_reps','branch_id','branches'),
    ('accounts','parent_id','accounts'), ('accounts','branch_id','branches'),
    ('account_definitions','account_id','accounts'), ('account_codes','account_id','accounts'),
    ('periods','year_id','fiscal_years'), ('period_events','year_id','fiscal_years'), ('period_events','period_id','periods'),
    ('review_cycles','year_id','fiscal_years'), ('adjustment_batches','cycle_id','review_cycles'),
    ('parties','branch_id','branches'),
    ('journal_entries','year_id','fiscal_years'), ('journal_entries','batch_id','adjustment_batches'),
    ('journal_entries','source_entry_id','journal_entries'), ('journal_entries','reverses_entry_id','journal_entries'),
    ('journal_entries','branch_id','branches'), ('journal_entries','closing_run_id','closing_runs'), ('journal_entries','draft_id','drafts'),
    ('journal_lines','entry_id','journal_entries'), ('journal_lines','account_id','accounts'), ('journal_lines','batch_id','adjustment_batches'),
    ('journal_lines','branch_id','branches'), ('journal_lines','party_id','parties'), ('journal_lines','cost_center_id','cost_centers'),
    ('drafts','batch_id','adjustment_batches'), ('drafts','source_entry_id','journal_entries'), ('drafts','reverses_entry_id','journal_entries'),
    ('drafts','branch_id','branches'), ('drafts','entry_id','journal_entries'),
    ('attachments','draft_id','drafts'), ('attachments','entry_id','journal_entries'),
    ('report_snapshots','year_id','fiscal_years'), ('report_snapshots','closing_run_id','closing_runs'),
    ('report_snapshots','last_entry_id','journal_entries'),
    ('closing_runs','year_id','fiscal_years'), ('closing_runs','result_account_id','accounts'), ('closing_runs','entry_id','journal_entries'),
    ('fiscal_years','last_closing_run_id','closing_runs'),
    ('invoices','branch_id','branches'), ('invoices','party_id','parties'), ('invoices','sales_rep_id','sales_reps'),
    ('invoices','cost_center_id','cost_centers'), ('invoices','original_invoice_id','invoices'), ('invoices','entry_id','journal_entries'),
    ('vouchers','branch_id','branches'), ('vouchers','sales_rep_id','sales_reps'), ('vouchers','cost_center_id','cost_centers'),
    ('vouchers','cash_account_id','accounts'), ('vouchers','entry_id','journal_entries'), ('vouchers','void_entry_id','journal_entries'),
    ('voucher_lines','voucher_id','vouchers'), ('voucher_lines','branch_id','branches'), ('voucher_lines','account_id','accounts'),
    ('voucher_lines','party_id','parties'), ('voucher_lines','cost_center_id','cost_centers'),
    ('invoice_lines','invoice_id','invoices'), ('invoice_lines','branch_id','branches'), ('invoice_lines','item_id','items'),
    ('invoice_lines','warehouse_id','warehouses'), ('item_units','item_id','items'),
    ('item_stock','item_id','items'), ('item_stock','warehouse_id','warehouses'), ('item_stock','branch_id','branches'),
    ('invoice_shares','invoice_id','invoices'), ('invoice_shares','branch_id','branches'),
    ('send_log','invoice_id','invoices'), ('send_log','branch_id','branches')
  ) as refs(source_table, source_column, target_table) loop
    execute format('alter table public.%I add constraint %I foreign key (company_id, %I) references public.%I(company_id, id)',
      r.source_table, r.source_table || '_' || r.source_column || '_company_fk', r.source_column, r.target_table);
  end loop;
end $$;
alter table companies add constraint companies_result_account_company_fk
  foreign key (id, result_account_id) references accounts(company_id, id);

-- Drafts remain incomplete and unbalanced by design. Their JSON references must
-- nevertheless be owned by the company; they do not bypass relational FKs.
create function guard_draft_dimensions() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
declare l jsonb; r record; reference_id int; present boolean;
begin
  if jsonb_typeof(new.lines) is distinct from 'array' then raise exception 'أسطر المسودة يجب أن تكون مصفوفة'; end if;
  for l in select value from jsonb_array_elements(new.lines) loop
    if jsonb_typeof(l) is distinct from 'object' then raise exception 'سطر المسودة يجب أن يكون كائنًا'; end if;
    for r in select * from (values ('account_id','accounts'), ('party_id','parties'),
      ('cost_center_id','cost_centers'), ('branch_id','branches')) as refs(field, target_table) loop
      if l ->> r.field is not null then
        reference_id := (l ->> r.field)::int;
        execute format('select exists(select 1 from public.%I where id = $1 and company_id = $2)', r.target_table)
          into present using reference_id, new.company_id;
        if not present then raise exception 'مرجع % في المسودة لا يخص الشركة أو النطاق المخول', r.field; end if;
      end if;
    end loop;
  end loop;
  return new;
end $$;
create trigger drafts_dimensions before insert or update of company_id, lines on drafts
  for each row execute function guard_draft_dimensions();

-- Immutable evidence is distinct from editable operational state. Source search
-- found only INSERTs to these four evidence tables, never legitimate UPDATE/DELETE.
create function forbid_evidence_change() returns trigger language plpgsql as $$
begin raise exception 'دليل التدقيق ثابت ولا يُعدّل أو يُحذف'; end $$;
do $$
declare t text;
begin
  foreach t in array array['audit_log','access_log','period_events','platform_audit'] loop
    execute format('create trigger %I before update or delete on public.%I for each row execute function public.forbid_evidence_change()',
      t || '_immutable', t);
  end loop;
end $$;

-- Only the migration runner supplies this role name; role/table owners remain
-- separate. The application cannot update a seal, disable triggers, or erase
-- fixed evidence. Ordinary INSERTs remain subject to all database guards.
do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  if coalesce(app_role, '') <> '' then
    execute format('revoke update, delete, truncate, trigger on public.journal_entries, public.journal_lines, public.report_snapshots,
      public.audit_log, public.access_log, public.period_events, public.platform_audit from %I', app_role);
    execute format('revoke all on function public.stamp_journal_construction(), public.guard_journal_line_insert(), public.guard_draft_dimensions(),
      public.forbid_evidence_change(), public.check_entry_balanced(), public.guard_book_revision(), public.advance_journal_revision() from %I', app_role);
  end if;
end $$;
revoke all on function stamp_journal_construction(), guard_journal_line_insert(), guard_draft_dimensions(),
  forbid_evidence_change(), check_entry_balanced(), guard_book_revision(), advance_journal_revision() from public;
