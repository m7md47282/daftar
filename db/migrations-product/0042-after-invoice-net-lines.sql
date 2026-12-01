-- An invoice for an earlier delivery bills what stayed with the customer (fix ledger 2026-10-22 A10): metres returned
-- from the delivery before that invoice are not on its line. Invoices issued before this fix kept the delivered quantity
-- on the line while their amounts already used the net; the line's quantity and metres are restated to the same net.
-- No amount, entry or delivery changes.
with back as (
  select il.id, max(d.metres) as delivered, max(d.contract_qty) as contract, sum(r.metres) as returned
  from sales_invoice_lines il
  join sal_documents inv on inv.id = il.document_id
  join sales_delivery_lines d on d.id = il.delivery_line_id
  join sales_return_lines r on r.delivery_line_id = d.id and r.invoice_line_id is null
  join sales_returns sr on sr.id = r.return_id and sr.created_at < inv.created_at
  where il.path = 'after' and il.metres = d.metres
  group by il.id
)
update sales_invoice_lines il
set metres = greatest(back.delivered - back.returned, 0),
    contract_qty = case when back.returned >= back.delivered then 0 else round(back.contract - back.contract * back.returned / back.delivered, 8) end
from back where back.id = il.id;
