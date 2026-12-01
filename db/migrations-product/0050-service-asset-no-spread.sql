-- A third treatment for a service's purchase cost (2026-11-16): 'asset' — kept on an asset account of the service's own
-- (a prepayment, say) and not spread over any goods. The invoice line stays outside shipments (an 'ineligible' line)
-- and posts to that account instead of the expense account. 'inventory' remains the asset that is spread over the goods.
alter table items drop constraint if exists items_cost_treatment_check;
alter table items add constraint items_cost_treatment_check check (cost_treatment is null or cost_treatment in ('expense','inventory','asset'));
alter table items add column service_asset_account_id int references accounts(id);
alter table items add constraint items_service_asset_account check (cost_treatment is distinct from 'asset' or service_asset_account_id is not null);
