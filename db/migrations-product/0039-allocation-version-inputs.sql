-- An allocation version keeps the inputs its unit costs were read from (review 2026-10-22 R02/R03): the source metres of
-- each item at the time, the roll count its roll method used, and the count typed for showing an average roll cost.
-- A saved column then converts metre, yard and roll averages from its own snapshot, never from today's shipment.
-- Older versions keep null: they are read against the current snapshot only while their signature still matches.
alter table allocation_rows add column metres bigint;
alter table allocation_rows add column base_rolls bigint;
alter table allocation_rows add column display_rolls int check (display_rolls is null or display_rolls > 0);
