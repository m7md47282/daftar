-- Stock transfer documents (2026-11-19), the Qoyod flow: one document moves many items from one warehouse to another,
-- draft → sent (the metres wait on the road, place 0) → received. «إرسال واستلام» does both at once. Each step posts
-- through the existing per-item transfer engine; the document keeps what each step posted.
create table stock_transfers (
  id            serial primary key,
  company_id    int not null references companies(id),
  number        int not null,
  date          date not null,
  from_warehouse_id int not null references warehouses(id),
  to_warehouse_id   int not null references warehouses(id),
  status        text not null default 'draft' check (status in ('draft','sent','received','cancelled')),
  notes         text,
  lines         jsonb not null default '[]',
  sent_date     date,
  sent_by       int references users(id),
  sent_docs     jsonb not null default '[]',
  received_date date,
  received_by   int references users(id),
  received_docs jsonb not null default '[]',
  created_by    int not null references users(id),
  created_at    timestamptz not null default now(),
  unique (company_id, number),
  check (from_warehouse_id <> to_warehouse_id)
);
create index stock_transfers_company on stock_transfers(company_id, id desc);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.stock_transfers enable row level security;
  alter table public.stock_transfers force row level security;
  create policy company_only on public.stock_transfers using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.stock_transfers to %I', app_role);
    execute format('grant usage,select on sequence public.stock_transfers_id_seq to %I', app_role);
  end if;
end $$;
