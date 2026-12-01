-- Local or foreign is a classification of the customer or supplier, independent of currency and branch.
-- It picks the control account for new documents only. Open items remember the control account
-- they were posted to, so a later settlement follows the source document, not today's card.
-- Rows written before this migration keep a null source and resolve as they did before.

alter table parties add column scope text not null default 'local' check (scope in ('local','foreign'));

alter table sal_open add column account_id int references accounts(id);
alter table supplier_open add column account_id int references accounts(id);
