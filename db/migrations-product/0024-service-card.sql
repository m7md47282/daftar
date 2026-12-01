-- The service card (handoff «بطاقة الخدمة» step 4 of 4): the same items table, kind 'service'. A service has no metres,
-- rolls, stock value or inventory account. Its unit is free text (hour, visit…), not a fabric unit, so its single price
-- row lives on the card. A blank price is null, never zero. Saving a card posts nothing.

alter table items add column service_unit text check (service_unit is null or length(service_unit) between 1 and 50);
alter table items add column expense_account_id int references accounts(id);
alter table items add column service_purchase_price bigint check (service_purchase_price >= 0);
alter table items add column service_sale_price bigint check (service_sale_price >= 0);
-- kept for compatibility with stored sample data; the service card shows one sale price
alter table items add column service_wholesale_price bigint check (service_wholesale_price >= 0);
alter table items add column service_purchase_includes_tax boolean not null default false;
alter table items add column service_sale_includes_tax boolean not null default false;
alter table items add constraint items_service_unit check (kind <> 'service' or service_unit is not null);
