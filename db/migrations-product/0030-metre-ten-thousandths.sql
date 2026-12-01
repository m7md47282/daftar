-- Fabric quantities move from metre hundredths to metre ten-thousandths (spec 2026-10-20 §9: quantities and
-- conversions keep the 0.9144 yard exact; 10 yd = 9.144 m). Every stored engine quantity is multiplied by 100 once.
-- Money columns and per-metre prices (average, last actual, estimate: halalas per metre) do not change.
-- The retired fabric-cycle table (fabric_open) is left as it was.
-- Evidence rows are protected against edits by triggers; this one change of unit (not of content) runs with the user
-- triggers of those tables switched off inside this migration's transaction and switched back on at its end.
alter table stock_events disable trigger user;
alter table roll_moves disable trigger user;
alter table purchasing_document_lines disable trigger user;
alter table purchase_line_shipment_allocations disable trigger user;
alter table supplier_notes disable trigger user;
alter table supplier_note_rolls disable trigger user;
alter table sal_open disable trigger user;
alter table sal_reservations disable trigger user;
update item_valuations set qty = qty * 100, pending_qty = pending_qty * 100;
update stock_events set qty = qty * 100, pending_qty = pending_qty * 100;
update stock_places set qty = qty * 100;
update item_caps set metres = metres * 100, taken_metres = taken_metres * 100;
update shipment_sources set metres = metres * 100;
update rolls set original_length = original_length * 100, remaining_length = remaining_length * 100;
update roll_moves set qty = qty * 100;
update roll_events set metres = metres * 100;
update grni_lines set qty = qty * 100, matched_qty = matched_qty * 100;
update sal_open set remaining_metres = remaining_metres * 100;
update sal_reservations set metres = metres * 100, used = used * 100, released = released * 100;
update purchasing_document_lines set metres = metres * 100;
update purchase_line_shipment_allocations set metres = metres * 100;
update supplier_notes set metres = metres * 100;
update supplier_note_rolls set metres = metres * 100;
update purchase_order_lines set planned_metres = planned_metres * 100 where planned_metres is not null;
update shipment_adjustments set metres = metres * 100;
update allocation_line_shares set weight = weight * 100 where version_id in (select id from allocation_versions where basis = 'metre');

alter table stock_events enable trigger user;
alter table roll_moves enable trigger user;
alter table purchasing_document_lines enable trigger user;
alter table purchase_line_shipment_allocations enable trigger user;
alter table supplier_notes enable trigger user;
alter table supplier_note_rolls enable trigger user;
alter table sal_open enable trigger user;
alter table sal_reservations enable trigger user;
