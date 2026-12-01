-- The fabric card (handoff «الأصناف وبطاقات المنتجات: بطاقة القماش» step 3 of 4). One shared items table for fabrics
-- and (later) services, so a SKU is unique across both. Saving a card creates no stock, cost or entry.

alter table items add column kind text not null default 'fabric' check (kind in ('fabric','service'));
-- SKU uniqueness form: NFKC, case folded, inner spaces collapsed. The code column stays the SKU as typed.
alter table items add column sku_key text;
update items set sku_key = lower(regexp_replace(btrim(normalize(code, NFKC)), '\s+', ' ', 'g'));
-- two older codes that only differ by case or spacing keep their own key, marked by their identity
update items i set sku_key = i.sku_key || '#' || i.id
from (select company_id, sku_key from items group by company_id, sku_key having count(*) > 1) d
where d.company_id = i.company_id and d.sku_key = i.sku_key
  and i.id <> (select min(id) from items x where x.company_id = i.company_id and x.sku_key = i.sku_key);
alter table items alter column sku_key set not null;
create unique index items_sku_key on items(company_id, sku_key);

-- model, colour and width already exist (purchasing cycle, filled once); the width takes two decimal places now
update items set model = nullif(btrim(model), ''), color = nullif(btrim(color), '');
alter table items add constraint items_model_len check (model is null or length(model) between 1 and 100);
alter table items add constraint items_color_len check (color is null or length(color) between 1 and 100);
alter table items alter column width_cm type numeric(12,2);
alter table items add constraint items_width_positive check (width_cm is null or width_cm > 0);
alter table items add column barcode text check (barcode is null or length(barcode) between 1 and 100);
alter table items add column purchasable boolean not null default true;
alter table items add column sellable boolean not null default true;
alter table items add column composition text check (composition is null or length(composition) <= 200);
alter table items add column origin text check (origin is null or length(origin) <= 100);
alter table items add column description text check (description is null or length(description) <= 2000);
alter table items add column terms text check (terms is null or length(terms) <= 2000);
alter table items add column purchase_tax_id int references tax_definitions(id);
alter table items add column sale_tax_id int references tax_definitions(id);
alter table items add column inventory_account_id int references accounts(id);
alter table items add column revenue_account_id int references accounts(id);
alter table items add column cogs_account_id int references accounts(id);
alter table items add column version int not null default 1;
alter table items add column created_by int;
alter table items add column updated_by int;
alter table items add column updated_at timestamptz;
alter table items add constraint items_usable check (purchasable or sellable);

-- Suggested prices per allowed unit, in SAR halalas. A blank price is null, never zero; each row says whether its
-- purchase and its sale prices include VAT. These are suggestions only: no conversion between units, no average.
create table item_prices (
  company_id int not null references companies(id),
  item_id int not null references items(id),
  unit_id int not null references units(id),
  purchase_price bigint check (purchase_price >= 0),
  wholesale_price bigint check (wholesale_price >= 0),
  retail_price bigint check (retail_price >= 0),
  purchase_includes_tax boolean not null default false,
  sale_includes_tax boolean not null default false,
  primary key (item_id, unit_id)
);

-- What a purchase line saw of its item when it was posted: name, SKU, specs and accounts.
alter table purchasing_document_lines add column item_snapshot jsonb;

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.item_prices enable row level security;
  alter table public.item_prices force row level security;
  create policy company_only on public.item_prices using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update,delete on public.item_prices to %I', app_role);
  end if;
end $$;
