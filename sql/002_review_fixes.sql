-- 002: fixes from the 2026-12-11 review. Run once in the Lovable Cloud SQL editor after 001. Safe to re-run.
-- A project can only be "completed" or "published" when it has a finished video,
-- so restoring an archived project without a video can't show an empty "Completed" card.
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
    if new.status in ('completed','published') and new.master_path is null then
      raise exception 'This project has no finished video yet';
    end if;
  end if;
  return new;
end $$;
