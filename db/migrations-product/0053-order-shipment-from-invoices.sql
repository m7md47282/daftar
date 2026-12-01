-- An order billed on a shipment is linked to it (2026-11-16). Invoices posted before this left the order without the link,
-- so the order showed no shipment while linking it again was refused; the links are filled in from those invoices.
insert into purchase_order_shipments(company_id, order_id, shipment_id, order_revision, linked_by, linked_at)
select distinct on (l.order_id, d.shipment_id) d.company_id, l.order_id, d.shipment_id, o.revision, null::int, d.created_at
from pur_documents d
join purchasing_document_lines l on l.document_id = d.id
join purchase_orders o on o.id = l.order_id
where d.kind = 'invoice' and d.reversed_by is null and d.shipment_id is not null and l.order_id is not null
order by l.order_id, d.shipment_id, d.created_at
on conflict do nothing;
