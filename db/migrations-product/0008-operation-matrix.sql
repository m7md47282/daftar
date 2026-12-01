-- Finer operation grants, and the same list stored on a pending invitation.
-- journal remains the older bundle. A null list keeps the previous meaning.

alter table memberships drop constraint memberships_operation_grants_known;
alter table memberships add constraint memberships_operation_grants_known
  check (operation_grants is null or operation_grants <@ array['journal','invoice','fabric','view','draft','post','approve','reverse','export','chart','periods']::text[]);

alter table invitations add column operation_grants text[];
alter table invitations add constraint invitations_operation_grants_known
  check (operation_grants is null or operation_grants <@ array['journal','invoice','fabric','view','draft','post','approve','reverse','export','chart','periods']::text[]);
