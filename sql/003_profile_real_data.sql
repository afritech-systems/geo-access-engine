-- 003: real profile data (avatars + language/genre preferences). Run once in the Lovable Cloud SQL editor. Safe to re-run.

-- Public avatars bucket: anyone can view an avatar, each user writes only <user_id>/...
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', true, 5242880, array['image/png','image/jpeg','image/webp'])
on conflict (id) do nothing;

drop policy if exists "avatars read" on storage.objects;
create policy "avatars read" on storage.objects for select
  using (bucket_id = 'avatars');
drop policy if exists "avatars write own" on storage.objects;
create policy "avatars write own" on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "avatars update own" on storage.objects;
create policy "avatars update own" on storage.objects for update to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "avatars delete own" on storage.objects;
create policy "avatars delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);

-- One call for the Profile page stats, counted from the user's own rows.
create or replace function public.my_stats()
returns table (projects int, completed int, generating int, characters int, videos_seconds numeric)
language sql stable security invoker set search_path = public as $$
  select
    (select count(*)::int from projects where owner_id = auth.uid() and status <> 'archived'),
    (select count(*)::int from projects where owner_id = auth.uid() and status in ('completed','published')),
    (select count(*)::int from projects where owner_id = auth.uid() and status = 'generating'),
    (select count(*)::int from characters where owner_id = auth.uid()),
    (select coalesce(sum(master_seconds), 0) from projects where owner_id = auth.uid() and master_path is not null);
$$;
grant execute on function public.my_stats() to authenticated;

-- Profiles: users may not change their own id; display name length sane.
alter table public.profiles drop constraint if exists profiles_display_name_len;
alter table public.profiles add constraint profiles_display_name_len check (display_name is null or char_length(display_name) between 1 and 60);
