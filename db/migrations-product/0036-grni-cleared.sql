-- A GRNI line matched against the shipment's own posted invoice (spec 2026-10-21 §9.8): the invoice already put the
-- actual cost on clearing, so the match releases clearing instead of opening a second payable, and those metres count
-- as taken on the shipment. cleared_qty keeps them apart so the receipt cap does not count them twice.
alter table grni_lines add column cleared_qty bigint not null default 0 check (cleared_qty >= 0 and cleared_qty <= matched_qty);
