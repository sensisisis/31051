-- Shared patch catalog: active uploads appear on every device; removals become
-- tombstones so devices can safely remove their local shared copies on next sync.
alter table public.fax_shared_patch_packages
  add column if not exists is_active boolean not null default true;

create or replace function public.fax_admin_remove_shared_patch(p_package_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_id text := lower(p_package_id::text);
  changed integer;
begin
  update public.fax_shared_patch_packages
     set is_active = false
   where package_id = p_package_id and is_active = true;
  get diagnostics changed = row_count;
  if changed = 0 then
    return false;
  end if;

  update public.fax_shared_patch_state
     set locked_patch_ids = array_remove(locked_patch_ids, p_package_id),
         replacements = coalesce((
           select jsonb_object_agg(entry.key, entry.value)
             from jsonb_each_text(replacements) as entry(key, value)
            where lower(entry.key) <> normalized_id
              and lower(entry.value) <> normalized_id
         ), '{}'::jsonb),
         version = version + 1,
         updated_at = clock_timestamp()
   where id = 1;

  return true;
end;
$$;

revoke all on function public.fax_admin_remove_shared_patch(uuid) from public, anon, authenticated;
grant execute on function public.fax_admin_remove_shared_patch(uuid) to service_role;
