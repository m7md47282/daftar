-- Opening quantity on a new item posts its own journal line. The entry stays
-- owned by the item card, so the ledger cannot reverse the stock without the card.

do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.journal_entries'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%origin%'
  loop
    execute format('alter table public.journal_entries drop constraint %I', r.conname);
  end loop;
end $$;

alter table journal_entries add constraint journal_entries_origin_check
  check (origin in ('journal','invoice','voucher','closing','import','item'));
