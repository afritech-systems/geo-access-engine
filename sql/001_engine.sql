-- Geo Access engine schema (MVP: accounts, library, generation, downloads).
-- Run once in the Lovable Cloud SQL editor. Safe to re-run: uses IF NOT EXISTS / OR REPLACE / DROP POLICY IF EXISTS.
-- Payments and the credit ledger come in a later migration.

-- ─── Helpers ────────────────────────────────────────────────────────────────
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$ begin new.updated_at = now(); return new; end $$;

-- ─── Profiles ───────────────────────────────────────────────────────────────
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  avatar_url text,
  languages text[] not null default '{}',
  genres text[] not null default '{}',
  onboarded boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name, avatar_url)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', split_part(new.email, '@', 1)),
    new.raw_user_meta_data->>'avatar_url'
  )
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ─── Characters (permanent library) ─────────────────────────────────────────
create table if not exists public.characters (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  role text not null default '',
  age text not null default '',
  look text not null default '',
  personality text not null default '',
  voice text not null default '',
  image_path text,                 -- storage path in bucket "media"
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists characters_owner_idx on public.characters(owner_id, updated_at desc);

-- ─── Projects (My Dramas) ───────────────────────────────────────────────────
create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'Untitled',
  format text not null default 'AI Drama',
  genre text not null default '',
  language text not null default 'English',
  audience text not null default 'Adults',
  style text not null default 'Cinematic live action',   -- e.g. 3D animated, Anime, 2D cartoon
  idea text not null default '',
  logline text not null default '',
  script_text text not null default '',
  script jsonb,                                          -- structured OpenAI output
  status text not null default 'draft'
    check (status in ('draft','generating','completed','published','archived','failed')),
  stage text,                                            -- 'video' | 'render' while generating
  aspect text not null default '9:16' check (aspect in ('9:16','16:9','1:1')),
  quality text not null default 'hd' check (quality in ('standard','hd','ultra')),
  seconds_per_scene int not null default 5 check (seconds_per_scene between 3 and 30),
  extras text[] not null default '{Subtitles}',
  visibility text not null default 'private' check (visibility in ('private','unlisted','public')),
  episodes int not null default 1,
  poster_path text,
  master_path text,
  master_seconds numeric,
  render_attempt int not null default 0,
  cost_estimate int not null default 0,                  -- credits (display only for now)
  gpu_cost_usd numeric not null default 0,               -- real spend, summed from jobs
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists projects_owner_idx on public.projects(owner_id, updated_at desc);

create table if not exists public.project_characters (
  project_id uuid not null references public.projects(id) on delete cascade,
  character_id uuid not null references public.characters(id) on delete cascade,
  primary key (project_id, character_id)
);

-- ─── Scenes ─────────────────────────────────────────────────────────────────
create table if not exists public.scenes (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  position int not null,
  title text not null default '',
  location text not null default '',
  camera text not null default '',
  action text not null default '',
  dialogue text not null default '',
  video_prompt text not null default '',
  seconds int,                                           -- null = use project.seconds_per_scene
  keyframe_path text,                                    -- image-to-video start frame
  character_ids uuid[] not null default '{}',
  status text not null default 'draft'
    check (status in ('draft','queued','processing','done','failed')),
  pct int not null default 0,
  clip_path text,
  attempts int not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists scenes_project_idx on public.scenes(project_id, position);

-- ─── Generation jobs (written only by the server) ───────────────────────────
create table if not exists public.generation_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  scene_id uuid references public.scenes(id) on delete cascade,
  kind text not null check (kind in ('video','render','export')),
  provider text not null default 'runpod',
  model text,
  endpoint_id text,
  idempotency_key text not null unique,
  input jsonb not null default '{}',
  runpod_job_id text,
  status text not null default 'queued'
    check (status in ('queued','submitted','completed','failed','cancelled')),
  attempt int not null default 1,
  gpu_seconds numeric,
  queue_seconds numeric,
  cost_usd numeric,
  output jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists jobs_project_idx on public.generation_jobs(project_id, created_at desc);

-- ─── Assets (every stored file) ─────────────────────────────────────────────
create table if not exists public.assets (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  scene_id uuid references public.scenes(id) on delete set null,
  kind text not null check (kind in ('clip','master','poster','export','character_image','upload')),
  path text not null unique,
  mime text,
  width int, height int, seconds numeric, bytes bigint,
  created_at timestamptz not null default now()
);
create index if not exists assets_project_idx on public.assets(project_id, kind);

-- ─── Exports (download renditions) ──────────────────────────────────────────
create table if not exists public.exports (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  render_attempt int not null,
  resolution int not null check (resolution in (480,720,1080)),
  format text not null check (format in ('mp4','webm','mov','gif')),
  status text not null default 'pending' check (status in ('pending','ready','failed')),
  path text,
  bytes bigint,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, render_attempt, resolution, format)
);

-- ─── Notifications ──────────────────────────────────────────────────────────
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  body text not null default '',
  link text,
  read boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists notifications_user_idx on public.notifications(user_id, created_at desc);

-- ─── updated_at triggers ────────────────────────────────────────────────────
do $$ declare t text; begin
  foreach t in array array['profiles','characters','projects','scenes','generation_jobs','exports'] loop
    execute format('drop trigger if exists touch_%1$s on public.%1$s', t);
    execute format('create trigger touch_%1$s before update on public.%1$s for each row execute function public.touch_updated_at()', t);
  end loop;
end $$;

-- ─── Row-level security ─────────────────────────────────────────────────────
alter table public.profiles enable row level security;
alter table public.characters enable row level security;
alter table public.projects enable row level security;
alter table public.project_characters enable row level security;
alter table public.scenes enable row level security;
alter table public.generation_jobs enable row level security;
alter table public.assets enable row level security;
alter table public.exports enable row level security;
alter table public.notifications enable row level security;

-- profiles: read and edit your own
drop policy if exists "own profile read" on public.profiles;
create policy "own profile read" on public.profiles for select to authenticated using (id = auth.uid());
drop policy if exists "own profile update" on public.profiles;
create policy "own profile update" on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- characters, projects: full control of your own rows
drop policy if exists "own characters" on public.characters;
create policy "own characters" on public.characters for all to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists "own projects" on public.projects;
create policy "own projects" on public.projects for all to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- project_characters: allowed when you own the project and the character
drop policy if exists "own project characters" on public.project_characters;
create policy "own project characters" on public.project_characters for all to authenticated
  using (exists (select 1 from public.projects p where p.id = project_id and p.owner_id = auth.uid()))
  with check (
    exists (select 1 from public.projects p where p.id = project_id and p.owner_id = auth.uid())
    and exists (select 1 from public.characters c where c.id = character_id and c.owner_id = auth.uid())
  );

-- scenes: read your own; edit only while the project is a draft (generation state is server-owned)
drop policy if exists "own scenes read" on public.scenes;
create policy "own scenes read" on public.scenes for select to authenticated using (owner_id = auth.uid());
drop policy if exists "own draft scenes write" on public.scenes;
create policy "own draft scenes write" on public.scenes for all to authenticated
  using (owner_id = auth.uid() and exists (select 1 from public.projects p where p.id = project_id and p.status = 'draft'))
  with check (owner_id = auth.uid() and exists (select 1 from public.projects p where p.id = project_id and p.owner_id = auth.uid() and p.status = 'draft'));

-- jobs, assets, exports: read-only for owners; the server writes them with the service role
drop policy if exists "own jobs read" on public.generation_jobs;
create policy "own jobs read" on public.generation_jobs for select to authenticated using (owner_id = auth.uid());
drop policy if exists "own assets read" on public.assets;
create policy "own assets read" on public.assets for select to authenticated using (owner_id = auth.uid());
drop policy if exists "own exports read" on public.exports;
create policy "own exports read" on public.exports for select to authenticated using (owner_id = auth.uid());

-- notifications: read and mark read
drop policy if exists "own notifications read" on public.notifications;
create policy "own notifications read" on public.notifications for select to authenticated using (user_id = auth.uid());
drop policy if exists "own notifications update" on public.notifications;
create policy "own notifications update" on public.notifications for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "own notifications delete" on public.notifications;
create policy "own notifications delete" on public.notifications for delete to authenticated using (user_id = auth.uid());

-- Stop clients from changing server-owned project fields (status flips, paths, costs).
create or replace function public.guard_project_update() returns trigger
language plpgsql as $$
begin
  if auth.role() = 'authenticated' then
    if new.master_path is distinct from old.master_path
       or new.render_attempt is distinct from old.render_attempt
       or new.gpu_cost_usd is distinct from old.gpu_cost_usd
       or new.stage is distinct from old.stage
       or (new.poster_path is distinct from old.poster_path
           and coalesce(new.poster_path, '') not like auth.uid()::text || '/%')
       or (new.status is distinct from old.status and not (
             new.status = 'archived'
             or (old.status = 'archived' and new.status in ('draft','completed'))
             or (old.status = 'completed' and new.status = 'published')
             or (old.status = 'published' and new.status = 'completed')
             or (old.status = 'failed' and new.status = 'draft')))
    then
      raise exception 'This field is managed by the server';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists guard_project_update on public.projects;
create trigger guard_project_update before update on public.projects
  for each row execute function public.guard_project_update();

-- Clients may only point at files in their own folder, and may not create projects/scenes in a server-owned state.
create or replace function public.guard_client_insert() returns trigger
language plpgsql as $$
declare prefix text := auth.uid()::text || '/';
begin
  if auth.role() <> 'authenticated' then return new; end if;
  if tg_table_name = 'projects' then
    new.status := 'draft'; new.stage := null; new.master_path := null; new.render_attempt := 0; new.gpu_cost_usd := 0;
    if new.poster_path is not null and new.poster_path not like prefix || '%' then new.poster_path := null; end if;
  elsif tg_table_name = 'scenes' then
    new.status := 'draft'; new.pct := 0; new.clip_path := null; new.attempts := 0; new.error := null;
    if new.keyframe_path is not null and new.keyframe_path not like prefix || '%' then
      raise exception 'Images must be in your own folder';
    end if;
  elsif tg_table_name = 'characters' then
    if new.image_path is not null and new.image_path not like prefix || '%' then
      raise exception 'Images must be in your own folder';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists guard_client_insert on public.projects;
create trigger guard_client_insert before insert on public.projects for each row execute function public.guard_client_insert();
drop trigger if exists guard_client_insert on public.scenes;
create trigger guard_client_insert before insert or update on public.scenes for each row execute function public.guard_client_insert();
drop trigger if exists guard_client_insert on public.characters;
create trigger guard_client_insert before insert or update on public.characters for each row execute function public.guard_client_insert();

-- ─── Storage: one private bucket, a folder per user ─────────────────────────
-- Paths: <user_id>/<project_id>/clips/<scene>-<n>.mp4, <user_id>/<project_id>/master-<n>.mp4,
--        <user_id>/<project_id>/exports/..., <user_id>/characters/<id>.png, <user_id>/uploads/...
insert into storage.buckets (id, name, public, file_size_limit)
values ('media', 'media', false, 2147483648)
on conflict (id) do nothing;

drop policy if exists "media read own" on storage.objects;
create policy "media read own" on storage.objects for select to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "media upload own uploads" on storage.objects;
create policy "media upload own uploads" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text
              and (storage.foldername(name))[2] = 'uploads');
drop policy if exists "media delete own uploads" on storage.objects;
create policy "media delete own uploads" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text
         and (storage.foldername(name))[2] = 'uploads');

-- ─── Realtime (live progress in Create, My Dramas, downloads, bell) ─────────
do $$ declare t text; begin
  foreach t in array array['projects','scenes','exports','notifications'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
