# Setup: wiring the engine into the Lovable app

Order matters. Steps 1 and 2 need no keys.

## 1. Database (Lovable Cloud SQL editor)

Run `sql/001_engine.sql` once. It is safe to run again. It creates:

- `profiles` (auto-created on sign-up), `characters`, `projects`, `project_characters`, `scenes`
- `generation_jobs`, `assets`, `exports` (written only by the server)
- `notifications`
- Row-level security on every table, so each user sees only their own rows
- Private storage bucket `media` (one folder per user; users may upload only into `<user_id>/uploads/`)
- Realtime on `projects`, `scenes`, `exports`, `notifications`

Afterwards, ask Lovable once: "Regenerate the Supabase types from the current database" so
`src/integrations/supabase/types.ts` knows the new tables.

## 2. Server code (into the Lovable app repo)

Already pushed to the app repo (sceneweaver-collective, commit 6444856) on 2026-12-11, so nothing to copy. For reference, the files are:

| From this repo | To the app |
|---|---|
| `app/src/server/engine.functions.ts` | `src/server/engine.functions.ts` |
| `app/src/server/engine/*.server.ts` | `src/server/engine/` |
| `app/src/routes/api/runpod-webhook.ts` | `src/routes/api/runpod-webhook.ts` |
| `app/src/routes/api/engine-reconcile.ts` | `src/routes/api/engine-reconcile.ts` |

They are TanStack Start server functions and server routes, which is how Lovable Cloud runs backend code
in this project (no separate Supabase Edge Functions). Type-checked and built against the app on 2026-12-11.

Server functions the UI calls (`src/server/engine.functions.ts`):

| Function | Does |
|---|---|
| `createProject` | Idea + options -> OpenAI script, characters, scenes; saves a draft project |
| `saveDraft` | Save title/script/settings and the ordered scene list of a draft |
| `regenerateScript` | Rewrite script and scenes of a draft |
| `generateCharacterImage` | Reference portrait for a character (stored in `media`) |
| `listCharacters`, `listProjects`, `getProject` | Library data with signed image/video URLs |
| `startGeneration` | Sends every scene to the GPU |
| `retryScene` | Retry a failed scene or regenerate a finished one (video is re-stitched) |
| `requestDownload` | `{resolution: 480/720/1080, format: mp4/webm/mov/gif}` -> ready URL or "pending" |
| `sceneClipLinks` | Download links for each scene clip |
| `deleteProject` | Deletes the project and its files |

Without `OPENAI_API_KEY`, `createProject` returns an offline draft (`offlineDraft: true`) so the UI can be
tested end to end up to the Generate button.

## 3. Secrets (Lovable Cloud > Secrets)

| Secret | Value |
|---|---|
| `OPENAI_API_KEY` | OpenAI key |
| `OPENAI_MODEL` | optional, default `gpt-5-mini` |
| `OPENAI_IMAGE_MODEL` | optional, default `gpt-image-1` |
| `RUNPOD_API_KEY` | RunPod key |
| `RUNPOD_VIDEO_ENDPOINT_ID` | GPU endpoint id (after the GPU spike) |
| `RUNPOD_FFMPEG_ENDPOINT_ID` | FFmpeg CPU endpoint id |
| `RUNPOD_WEBHOOK_SECRET` | any long random string |
| `APP_URL` | the app's public URL, e.g. `https://<project>.lovable.app` |
| `RUNPOD_VIDEO_GPU_RATE` | optional, $/hour of the GPU for cost tracking (default 1.89) |
| `VIDEO_WORKFLOW` | optional, `ltx25` (default) or `wan22` |

## 4. Cron (missed-webhook safety net)

Ask Lovable: "Add a cron job that POSTs to /api/engine-reconcile every 5 minutes using the Lovable cron secret."

## How a generation flows

1. `createProject` -> project `draft` with scenes and characters.
2. `startGeneration` -> each scene becomes a `generation_jobs` row (`video`) and a RunPod job; scene `processing`.
3. GPU worker uploads the clip to a signed upload URL in `media/<user>/<project>/clips/`, RunPod calls
   `/api/runpod-webhook`. Scene -> `done` (failed scenes retry once automatically, then show Retry).
4. When all scenes are done, a `render` job stitches them (FFmpeg worker) into `master-<n>.mp4` + poster.
   Project -> `completed`, notification "Your drama is ready".
5. Downloads: the master MP4 is instant; other sizes/formats create an `export` job and appear in `exports`.
