-- A service card says how its purchase cost is treated (2026-11-16): 'expense' — charged to the service's expense account
-- (the purchase-invoice 'ineligible' line), or 'inventory' — capitalised into the goods: on a shipment it is a shared
-- cost spread over the items by the shipment's approved allocation method (the 'shared' line). The invoice line still
-- decides; the card only sets the default. Existing services keep what they did: expense.
alter table items add column cost_treatment text check (cost_treatment is null or cost_treatment in ('expense','inventory'));
update items set cost_treatment = 'expense' where kind = 'service';
alter table items add constraint items_service_cost_treatment check (kind <> 'service' or cost_treatment is not null);
