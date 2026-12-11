# Geo Access engine

Backend workers for Geo Access AI Video Studio. The web app (Lovable, with Lovable Cloud for
auth, database, storage and edge functions) calls these workers; nothing here runs inside Lovable.

```
Lovable app ──> server functions (app/, run on Lovable Cloud) ──> OpenAI (script, characters, scenes)
                     │
                     ├──> RunPod Serverless GPU endpoint  (gpu-worker: ComfyUI + LTX-2.5 / Wan 2.2)
                     │        └─ PUTs clip to a signed Lovable Cloud Storage upload URL
                     ├──> RunPod Serverless CPU endpoint  (ffmpeg-worker: stitch + exports)
                     └──< RunPod webhook  ──> marks scenes / renders done, notifies the user
```

## Folders

| Folder | What it is |
|---|---|
| `gpu-worker/` | RunPod handler that fills a ComfyUI workflow template (prompt, size, frames, seed, keyframe image), renders one scene clip and uploads it |
| `gpu-worker/workflows/` | ComfyUI API-format templates, exported during the GPU spike |
| `ffmpeg-worker/` | RunPod CPU handler: `stitch` joins scene clips into a master (normalizes size/fps/audio, music, subtitles, poster) and `export` makes 480/720/1080 MP4, WebM, MOV or GIF |
| `scripts/spike.py` | Measures real seconds and dollars per clip on an endpoint |
| `sql/001_engine.sql` | Database for accounts, library, scenes, jobs, assets, downloads, notifications; RLS; private `media` bucket. Run in the Lovable Cloud SQL editor |
| `app/` | Server code for the Lovable app (TanStack Start server functions + webhook routes), same paths as in the app |
| `docs/SETUP.md` | How to install the SQL, server code, secrets and cron |
| `docs/LOVABLE_PROMPTS.md` | UI-only prompts for Lovable, one per screen |

## Status

- `ffmpeg-worker` tested locally with synthetic clips: stitch (with a silent clip, burned subtitles, poster) and all four export formats work.
- `gpu-worker` helpers tested locally; full render needs the GPU spike.
- `sql/001_engine.sql` run twice on Postgres 16 with Supabase stubs; RLS and guard triggers tested (users can't see each other's rows or files, can't fake server-owned status or file paths).
- `app/` type-checks, lints and builds inside the Lovable app (2026-12-11); the offline script planner runs without an OpenAI key.

## GPU spike steps

1. RunPod: create a **network volume** (150 GB, same region as the endpoint).
2. Start a temporary pod (L40S or H100) with that volume, install ComfyUI, and download LTX-2.5 and
   Wan 2.2 weights into `/workspace/models/...` (needs `HF_TOKEN` with the LTX licence accepted on
   Hugging Face).
3. In ComfyUI on the pod, open the built-in LTX-2.5 and Wan 2.2 video templates, confirm they render,
   insert the `{{TOKENS}}`, export in API format into `gpu-worker/workflows/`. Stop the pod.
4. Build and push `gpu-worker` image; create a Serverless endpoint with the volume attached,
   Flex workers, idle timeout 5 s, execution timeout 900 s.
5. Run `scripts/spike.py` for 5 s and 10 s clips at 720p and 1080p in 9:16 and 16:9 on L40S and H100.

## Notes

- Sizes are rounded to multiples of 32 for the models (720p portrait renders at 704x1280); the
  ffmpeg worker scales to exact 720/1080 on stitch and export.
- 4K is not native; it will be an upscale job later.
- Secrets (`OPENAI_API_KEY`, `RUNPOD_API_KEY`, `HF_TOKEN`) are never committed.
