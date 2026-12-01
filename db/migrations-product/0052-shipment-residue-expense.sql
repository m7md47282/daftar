-- Differences left by the distribution (2026-11-16): an item fully received or settled whose distributed cost is not all
-- taken out of the shipment clearing account. The user charges them to an expense, which clears the shipment.
alter table shipment_adjustments drop constraint if exists shipment_adjustments_kind_check;
alter table shipment_adjustments add constraint shipment_adjustments_kind_check check (kind in ('shortage','amend','residue'));
alter table shipment_adjustments drop constraint if exists shipment_adjustments_outcome_check;
alter table shipment_adjustments add constraint shipment_adjustments_outcome_check check (outcome in ('loss','claim','expense'));
