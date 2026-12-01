-- A draft or outdated allocation version can be put aside (2026-11-16): it leaves the shipment's lists and comparisons
-- but stays on record (the application never deletes allocation evidence). An approved version cannot be put aside.
alter table allocation_versions add column discarded_at timestamptz;
alter table allocation_versions add column discarded_by int references users(id);
