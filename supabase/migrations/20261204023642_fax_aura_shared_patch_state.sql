-- Shared Fax Aura patch locks/replacements and private package storage.
-- The app's existing license validation RPC is intentionally unchanged.

create table if not exists public.fax_shared_patch_state (
  id smallint primary key check (id = 1),
  locked_patch_ids uuid[] not null default '{}'::uuid[],
  replacements jsonb not null default '{}'::jsonb check (jsonb_typeof(replacements) = 'object'),
  version bigint not null default 1 check (version > 0),
  updated_at timestamptz not null default clock_timestamp()
);

insert into public.fax_shared_patch_state (id)
values (1)
on conflict (id) do nothing;

create table if not exists public.fax_shared_patch_packages (
  package_id uuid primary key,
  storage_path text not null unique,
  filename text not null check (length(filename) between 1 and 255),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint not null check (size_bytes between 1 and 52428800),
  uploaded_at timestamptz not null default clock_timestamp()
);

alter table public.fax_shared_patch_state enable row level security;
alter table public.fax_shared_patch_packages enable row level security;
revoke all on public.fax_shared_patch_state from public, anon, authenticated;
revoke all on public.fax_shared_patch_packages from public, anon, authenticated;
grant all on public.fax_shared_patch_state to service_role;
grant all on public.fax_shared_patch_packages to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('fax-patches', 'fax-patches', false, 52428800, array['application/octet-stream']::text[])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

-- The live admin verifier is provisioned privately in Supabase and is intentionally
-- omitted here; never commit the credential's salt, digest, session token, or password.
