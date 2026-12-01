-- Reversing an untouched purchase invoice removes the item rows it alone created on a shipment (nothing received, nothing
-- allocated on them). Only the reversal path deletes them.
do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  if coalesce(app_role, '') <> '' then
    execute format('grant delete on public.item_caps to %I', app_role);
  end if;
end $$;
