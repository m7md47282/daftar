-- Units and pricing units (handoff «الوحدات ووحدات التسعير» step 1 of 4). A unit is defined once per company; an item
-- picks the units it allows and its defaults. The metre is the stock and cost reference. A roll has no general length:
-- each roll's real length is recorded on receipt. Saving a unit posts nothing and adds no account.

create table units (
  id serial primary key,
  company_id int not null references companies(id),
  key text not null,
  code text not null check (code ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$'),
  name_ar text not null check (length(name_ar) between 1 and 100),
  conversion text not null check (conversion in ('base','fixed','variable')),
  dimension text not null check (dimension in ('length','count')),
  factor numeric(20,8),
  decimals smallint not null check (decimals between 0 and 3),
  active boolean not null default true,
  description text check (description is null or length(description) <= 500),
  version int not null default 1,
  -- once used by an item or a document, the unit's structure is protected for good, even if the link is removed later
  used boolean not null default false,
  created_by int,
  created_at timestamptz not null default now(),
  updated_by int,
  updated_at timestamptz,
  unique (company_id, key),
  check (
    (conversion = 'base' and dimension = 'length' and factor = 1 and decimals = 3 and active) or
    (conversion = 'fixed' and dimension = 'length' and factor > 0) or
    (conversion = 'variable' and dimension = 'count' and factor is null and decimals = 0))
);
create unique index units_code on units(company_id, upper(code));
create unique index units_one_base on units(company_id) where conversion = 'base';

-- The starting units for every company that exists now; later companies get them on first use.
insert into units(company_id, key, code, name_ar, conversion, dimension, factor, decimals, description)
select c.id, u.key, u.code, u.name_ar, u.conversion, u.dimension, u.factor, u.decimals, u.description
from companies c cross join (values
  ('metre', 'M', 'متر', 'base', 'length', 1::numeric, 3, 'مرجع مخزون الأقمشة وتكلفتها.'),
  ('yard', 'YD', 'ياردة', 'fixed', 'length', 0.9144::numeric, 3, 'كل ياردة تساوي 0.9144 متر.'),
  ('roll', 'ROLL', 'لفة / طاقة', 'variable', 'count', null::numeric, 0, 'عدد لفات؛ لكل لفة طول فعلي يسجل عند الاستلام.')
) as u(key, code, name_ar, conversion, dimension, factor, decimals, description)
on conflict do nothing;

-- An item's fabric unit profile: the allowed units (the metre always among them) and the purchase, wholesale and
-- retail defaults, each one of the allowed units.
create table item_unit_profiles (
  company_id int not null references companies(id),
  item_id int primary key references items(id),
  allowed_unit_ids int[] not null,
  purchase_unit_id int not null references units(id),
  wholesale_unit_id int not null references units(id),
  retail_unit_id int not null references units(id),
  version int not null default 1,
  updated_by int,
  updated_at timestamptz not null default now()
);

-- A purchase line keeps the unit and the item's unit profile as they were, with the quantity and price in the
-- contract unit; the metres are a separate conversion. A later rename or stop never changes what the line says.
alter table purchasing_document_lines add column unit_snapshot jsonb;

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['units','item_unit_profiles'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.units to %I', app_role);
    execute format('grant usage,select on sequence public.units_id_seq to %I', app_role);
    execute format('grant select,insert,update on public.item_unit_profiles to %I', app_role);
  end if;
end $$;
