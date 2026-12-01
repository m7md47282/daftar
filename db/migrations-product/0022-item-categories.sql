-- Item categories (handoff «تصنيفات الأصناف» step 2 of 4). An optional organising group for fabric and service cards:
-- no account, tax, price, unit or balance. Items point at a category by its identity, never by its name.
-- code_key and name_key hold the uniqueness form (NFKC, case folded, spaces collapsed); search folding is wider and
-- lives in the application only.

create table item_categories (
  id serial primary key,
  company_id int not null references companies(id),
  code text not null check (length(code) between 1 and 60 and code !~ '[[:cntrl:]]'),
  code_key text not null,
  name text not null check (length(name) between 1 and 160),
  name_key text not null,
  description text check (description is null or length(description) <= 2000),
  active boolean not null default true,
  version int not null default 1,
  -- the sample set's stable key (DEMO-CAT-*), so loading the samples again never duplicates or overwrites
  demo_key text,
  created_by int,
  created_at timestamptz not null default now(),
  updated_by int,
  updated_at timestamptz,
  unique (company_id, code_key),
  unique (company_id, name_key),
  unique (company_id, demo_key)
);

alter table items add column category_id int references item_categories(id);

-- The free-text categories items carried before become real categories (CAT-0001…, by name), linked by identity.
-- «عام» was the blank default and stays as no category.
insert into item_categories(company_id, code, code_key, name, name_key)
select company_id, 'CAT-' || lpad(n::text, 4, '0'), 'cat-' || lpad(n::text, 4, '0'), name, key
from (
  select company_id, min(btrim(category)) as name, lower(regexp_replace(btrim(normalize(category, NFKC)), '\s+', ' ', 'g')) as key,
         row_number() over (partition by company_id order by min(btrim(category))) as n
  from items where btrim(coalesce(category, '')) not in ('', 'عام')
  group by company_id, lower(regexp_replace(btrim(normalize(category, NFKC)), '\s+', ' ', 'g'))
) legacy;
update items i set category_id = k.id from item_categories k
where k.company_id = i.company_id and k.name_key = lower(regexp_replace(btrim(normalize(i.category, NFKC)), '\s+', ' ', 'g'));

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.item_categories enable row level security;
  alter table public.item_categories force row level security;
  create policy company_only on public.item_categories using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.item_categories to %I', app_role);
    execute format('grant usage,select on sequence public.item_categories_id_seq to %I', app_role);
  end if;
end $$;
