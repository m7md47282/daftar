-- A supplier return names the purchase invoice it returns from (spec 2026-10-21 D08), so the metres returned against
-- that invoice and item add up and never exceed what it invoiced.
alter table pur_documents add column source_document_id int references pur_documents(id);
create index pur_documents_source on pur_documents(source_document_id) where source_document_id is not null;
