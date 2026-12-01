-- A release sent twice (double click, retry after a timeout) must not release twice (spec 2026-10-21 §9.9): the
-- request key of the operation is kept on its roll event, unique per company.
alter table roll_events add column request_id text;
create unique index roll_events_request on roll_events(company_id, request_id) where request_id is not null;
