-- One purchase shipment carries its own logistics and its own progress.
-- The statuses are separate because they move independently: goods can arrive
-- before the costs are complete, and payment never gates the close.

alter table shipments add column if not exists date date;
alter table shipments add column if not exists carrier text;
alter table shipments add column if not exists tracking_no text;
alter table shipments add column if not exists bill_of_lading text;
alter table shipments add column if not exists from_place text;
alter table shipments add column if not exists to_place text;
alter table shipments add column if not exists etd date;
alter table shipments add column if not exists eta date;
alter table shipments add column if not exists arrived_on date;
alter table shipments add column if not exists notes text;

alter table shipments add column if not exists logistics_status text not null default 'planned';
alter table shipments add column if not exists cost_status text not null default 'open';

do $$ begin
  alter table shipments add constraint shipments_logistics_status_ck
    check (logistics_status in ('planned','shipped','arrived','cleared','delivered'));
exception when duplicate_object then null; end $$;

do $$ begin
  alter table shipments add constraint shipments_cost_status_ck
    check (cost_status in ('open','complete'));
exception when duplicate_object then null; end $$;

update shipments set date = coalesce(date, current_date) where date is null;
