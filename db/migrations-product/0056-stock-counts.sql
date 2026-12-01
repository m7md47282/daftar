-- Stock count and disposal documents (2026-11-19). A count (جرد) records what was found on the shelf; posting compares it
-- with the system's metres at that moment and books the difference: a shortage to «عجز وفاقد وتلف مخزون» (52001), an
-- overage to «زيادات جرد المخزون», both at the item's average cost. A disposal (إتلاف) removes named metres to the same
-- loss account. draft → posted (or cancelled while draft). The document keeps what each line posted.
create table stock_counts (
  id            serial primary key,
  company_id    int not null references companies(id),
  kind          text not null check (kind in ('count','disposal')),
  number        int not null,
  date          date not null,
  warehouse_id  int not null references warehouses(id),
  status        text not null default 'draft' check (status in ('draft','posted','cancelled')),
  reason        text,
  notes         text,
  lines         jsonb not null default '[]',
  posted_lines  jsonb not null default '[]',
  posted_at     timestamptz,
  posted_by     int references users(id),
  created_by    int not null references users(id),
  created_at    timestamptz not null default now(),
  unique (company_id, kind, number)
);
create index stock_counts_company on stock_counts(company_id, id desc);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.stock_counts enable row level security;
  alter table public.stock_counts force row level security;
  create policy company_only on public.stock_counts using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.stock_counts to %I', app_role);
    execute format('grant usage,select on sequence public.stock_counts_id_seq to %I', app_role);
  end if;
end $$;
