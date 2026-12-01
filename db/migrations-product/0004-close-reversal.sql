-- A close correction keeps the original transfer and adds a linked reversal.
-- The replacement close is a later transfer. Nothing here rewrites old runs.
alter table closing_runs drop constraint closing_runs_kind_check;
alter table closing_runs add constraint closing_runs_kind_check
  check (kind in ('transfer', 'verify', 'reversal'));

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
    if not found
       or new.branch_id is distinct from original.branch_id
       or new.equity_class is distinct from original.equity_class then
      raise exception 'العكس المرتبط لا يطابق الأصل كاملًا في الشركة والأبعاد والغرض';
    end if;
    -- A closing entry is reversed only by the close service, as another closing entry.
    if original.purpose = 'closing' then
      if new.purpose is distinct from 'closing' or new.origin is distinct from 'closing' or new.closing_run_id is null then
        raise exception 'قيد الإقفال النظامي لا يُعكس إلا بعكس إقفال مخول';
      end if;
    elsif new.purpose is distinct from (case when original.purpose = 'adjustment' then 'adjustment' else 'normal' end) then
      raise exception 'العكس المرتبط لا يطابق الأصل كاملًا في الشركة والأبعاد والغرض';
    end if;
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
