-- New accounts reach the statements (2026-11-19). A posting account added from the chart screen (or opened by the system
-- on first use) had no statement line, so the income statement and the balance sheet left its balance out of every line
-- — a bank added under «الحسابات البنكية» never showed in «النقد وما في حكمه». From now on createAccount gives such an
-- account its family's line; this repairs the accounts already added:
--   1. a definition with no line takes the line most posting accounts under its nearest ancestor use (matching statement:
--      permanent → balance sheet 1–26, temporary → income statement 27–37). Template accounts are left as the template set them.
--   2. a posting account under the bank group with no cash-flow definition is defined as cash from its start, so receipts
--      and payments accept it and the cash-flow statement counts it.
-- A line was missing, not changed: no statement that omitted these accounts could have been approved (unmapped blocks approval).

with recursive targets as (
  select a.id, a.closing from accounts a
   where not a.is_group and a.deleted_at is null and a.template_origin is null and a.parent_id is not null and a.closing is not null
     and exists (select 1 from account_definitions d where d.account_id = a.id and d.presentation is null)),
up(target, id, depth) as (
  select t.id, a.parent_id, 0 from targets t join accounts a on a.id = t.id
  union all
  select up.target, a.parent_id, up.depth + 1 from up join accounts a on a.id = up.id where a.parent_id is not null and up.depth < 30),
roots as (select distinct id from up),
down(root, id) as (
  select id, id from roots
  union all
  select down.root, a.id from down join accounts a on a.parent_id = down.id and a.deleted_at is null),
cand as (
  select up.target, up.depth, d.presentation, count(*) as n
    from up join targets t on t.id = up.target
    join down on down.root = up.id
    join accounts b on b.id = down.id and not b.is_group and b.closing = t.closing and b.id <> t.id
    join lateral (select presentation from account_definitions x where x.account_id = b.id order by valid_from desc limit 1) d on d.presentation is not null
   where (case when d.presentation->>'type' = 'fixed' then (d.presentation->>'line')::int else (d.presentation->>'debit_line')::int end)
         between (case when t.closing = 'temporary' then 27 else 1 end) and (case when t.closing = 'temporary' then 37 else 26 end)
   group by up.target, up.depth, d.presentation),
best as (select distinct on (target) target, presentation from cand order by target, depth, n desc, presentation::text)
update account_definitions ad set presentation = best.presentation
  from best where ad.account_id = best.target and ad.presentation is null;

-- the cash-flow guard takes its actor from the transaction context: each insert runs as an active manager of that company
-- (a company with none, or no longer active, is skipped — its bank can still be defined from the cash-flow screen)
do $$
declare r record; mgr int;
begin
  for r in
    with recursive up(account_id, company_id, id, depth) as (
      select a.id, a.company_id, a.parent_id, 0 from accounts a
       where not a.is_group and a.deleted_at is null and a.template_origin is null and a.parent_id is not null
         and a.classification = 'asset' and a.closing = 'permanent'
         and not exists (select 1 from cash_flow_account_definitions f where f.account_id = a.id)
      union all
      select up.account_id, up.company_id, a.parent_id, up.depth + 1 from up join accounts a on a.id = up.id where a.parent_id is not null and up.depth < 30)
    select distinct up.account_id, up.company_id from up join companies co on co.id = up.company_id
     where up.id = (co.pack_accounts->>'bank_group')::int and up.id is distinct from (co.pack_accounts->>'cash_group')::int
  loop
    select m.user_id into mgr from memberships m join users u on u.id = m.user_id
     where m.company_id = r.company_id and m.role = 'manager' and m.status = 'active' and u.active order by m.id limit 1;
    continue when mgr is null;
    begin
      perform set_config('app.user_id', mgr::text, true);
      perform set_config('app.branch_scope', 'all', true);
      insert into cash_flow_account_definitions(company_id, account_id, valid_from, kind, rationale, created_by)
      select r.company_id, a.id, a.start_date, 'cash',
             'حساب بنكي «' || (select name from account_definitions x where x.account_id = a.id order by valid_from desc limit 1)
               || '» تحت مجموعة البنوك — عرّفه النظام نقدًا (إصلاح 2026-11-19)', mgr
        from accounts a where a.id = r.account_id;
    exception when others then
      raise notice 'bank % of company % left undefined: %', r.account_id, r.company_id, sqlerrm;
    end;
  end loop;
  perform set_config('app.user_id', '', true);
  perform set_config('app.branch_scope', '', true);
end $$;
