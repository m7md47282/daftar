-- The identity of an external payment apart from the request key (fix ledger 2026-10-22 A04): the normalised bank or
-- card reference, plus a sub-reference when one transfer really carries several payments, on the account it reached.
-- One identity is recorded once whichever screen sends it (sales receipt, invoice collection); a retry of the same
-- payment returns its first receipt. Historic duplicates are kept as they are (no automatic offset or reversal).
alter table sal_payments add column payment_identity text;
alter table invoice_collections add column payment_identity text;
create index sal_payments_identity on sal_payments(company_id, payment_identity) where payment_identity is not null;
create index invoice_collections_identity on invoice_collections(company_id, payment_identity) where payment_identity is not null;
