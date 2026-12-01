-- Stock balances as of a date (retest 2026-11-19, «أرصدة المخزون»: an item whose first movement is on 19 Nov showed its
-- current 20 m / 240 on 18 Nov). Stock events carry no date of their own and stock places hold only today's metres, so
-- nothing could be read back to a date. Two append-only companions fix that:
--   stock_event_dates  the date each stock event belongs to (its document's date)
--   stock_place_log    every change of metres at a place (warehouse, or 0 = owned in transit), dated
-- The engine stamps both when it posts. History is filled here: an event takes the date of its linked document, else
-- the date of the journal lines written in the same transaction (every engine posting writes both together), else the
-- earliest date of its item. Older moves between warehouses that made no stock event cannot be dated and are not
-- logged: they move metres between places, never the item's total, quantity or value.

create table stock_event_dates (
  company_id int not null references companies(id),
  event_id int primary key references stock_events(id),
  date date not null
);

create table stock_place_log (
  id serial primary key,
  company_id int not null references companies(id),
  item_id int not null references items(id),
  warehouse_id int not null default 0,
  qty bigint not null,
  date date,
  event_id int references stock_events(id)
);
create index stock_place_log_item on stock_place_log(company_id, item_id, date);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.stock_event_dates enable row level security;
  alter table public.stock_event_dates force row level security;
  create policy company_only on public.stock_event_dates using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  alter table public.stock_place_log enable row level security;
  alter table public.stock_place_log force row level security;
  create policy company_only on public.stock_place_log using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.stock_event_dates to %I', app_role);
    -- update only fills the date of a move logged earlier in the same posting
    execute format('grant select,insert,update on public.stock_place_log to %I', app_role);
    execute format('grant usage,select on sequence public.stock_place_log_id_seq to %I', app_role);
  end if;
end $$;

-- history: the date of each existing event
insert into stock_event_dates(company_id, event_id, date)
with jx as (select company_id, xmin::text as xm, min(date) as date from journal_lines group by 1, 2)
select company_id, id, date from (
  select e.company_id, e.id, coalesce(
    (select min(d.date) from pur_document_links k join pur_documents d on d.id = k.document_id where k.event_id = e.id),
    (select min(d.date) from sales_issue_lines s join sal_documents d on d.id = s.document_id where s.event_id = e.id),
    (select min(r.date) from sales_return_lines s join sales_returns r on r.id = s.return_id where s.event_id = e.id),
    (select j.date from jx j where j.company_id = e.company_id and j.xm = e.xmin::text)) as date
  from stock_events e where exists (select 1 from companies k where k.id = e.company_id)) x
where date is not null;

-- an event nothing dates takes its item's earliest known date (it stays inside every reading, as before)
insert into stock_event_dates(company_id, event_id, date)
select e.company_id, e.id, coalesce(
  (select min(d.date) from stock_event_dates d join stock_events x on x.id = d.event_id where x.item_id = e.item_id),
  current_date)
from stock_events e where not exists (select 1 from stock_event_dates d where d.event_id = e.id)
  and exists (select 1 from companies k where k.id = e.company_id);

-- history: each event's metres at its place (receipts and customer returns add; issues, damage and supplier returns take)
insert into stock_place_log(company_id, item_id, warehouse_id, qty, date, event_id)
select e.company_id, e.item_id, e.warehouse_id,
  case when e.kind in ('receipt', 'customer_return') then e.qty else -e.qty end, d.date, e.id
from stock_events e join stock_event_dates d on d.event_id = e.id
order by e.id;
