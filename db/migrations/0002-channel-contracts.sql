-- Existing requests remain identifiable but not comparable: NULL does not
-- fabricate the content the original caller accepted. The channel service
-- rejects a replay of that legacy identity with an explicit conflict.
alter table invoices add column request_hash text;
alter table vouchers add column request_hash text;
alter table invoices add constraint invoices_request_hash_format
  check (request_hash is null or (request_id is not null and request_hash ~ '^s3b:[0-9a-f]{64}$'));
alter table vouchers add constraint vouchers_request_hash_format
  check (request_hash is null or (request_id is not null and request_hash ~ '^s3b:[0-9a-f]{64}$'));
