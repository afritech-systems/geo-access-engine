# Lovable prompts (UI only)

Paste one at a time, after `sql/001_engine.sql` has run and the server files from `docs/SETUP.md` are in the app.
Each prompt tells Lovable not to touch the backend, to save credits and avoid it rewriting the engine.

---

## 1. Real sign-in

> Replace the demo sign-in on /welcome with real Lovable Cloud (Supabase) auth: email + password sign up and sign in, "Forgot password" (reset email), and Google sign-in. Keep the current design. After sign-in go to "/". Add an auth guard: /create, /my-dramas, /characters, /characters/$id, /notifications, /profile, /wallet and /studio require a signed-in user and redirect to /welcome; Home, Discover, drama and watch pages stay public. "Continue as guest" keeps browsing public pages only. Show the signed-in user's name and avatar from the `profiles` table in the header and Profile page, and make "Sign out" call supabase.auth.signOut(). Do not change the database, `src/server/` or `src/routes/api/`. Keep the zustand demo store for wallet, plans and other demo screens.

## 2. Create studio wired to the engine

> Wire /create to the real engine in `src/server/engine.functions.ts` (do not edit that file, `src/server/engine/` or the database). Keep the 7-step design.
> - Step 1 Idea: add a "Visual style" chip row (Cinematic live action, 3D animated, Anime, 2D cartoon, Documentary) and a "Number of scenes" selector (1 to 12, default 5). "Write my script" calls `createProject({ idea, format name, genre, language, audience, style, sceneCount, secondsPerScene, aspect, quality })` with a loading state, and puts the returned project id in the URL as `?project=<id>`. If the response has `offlineDraft: true`, show a small notice "Offline draft: AI script turns on when the OpenAI key is added".
> - Image to Video: upload the file with supabase.storage.from("media").upload(`${userId}/uploads/${crypto.randomUUID()}.${ext}`) and pass that path as `keyframePath`.
> - Step 2 Script: show `project.title` and `project.script_text` (editable). Regenerate calls `regenerateScript({ projectId })`. Save edits with `saveDraft({ projectId, patch: { title, script_text } })` on Next.
> - Step 3 Characters: show the project's characters (name, role, look, personality, voice, image). "Generate look" calls `generateCharacterImage({ characterId, style })` and shows the image. "Add from your library" lists `listCharacters()`.
> - Step 4 Scenes: show the scenes (title, location, camera, action, dialogue, and an expandable "Video prompt" field). Keep reorder, add, remove. On Next call `saveDraft({ projectId, scenes: [...] })` with the full ordered list.
> - Step 5 Settings: seconds per scene, aspect (9:16, 16:9, 1:1), quality (720p, 1080p; show 4K as "coming soon"), extras. Save with `saveDraft` patch. Keep the credit estimate display. "Generate" calls `startGeneration({ projectId })`; show any error message in a toast.
> - Step 6 Generating: load with `getProject({ projectId })` and subscribe with supabase realtime to `scenes` (filter project_id) and `projects` (filter id) for live status and pct. Failed scenes show Retry -> `retryScene({ sceneId })`. When project.stage is "render" show "Assembling your video…". When status is "completed" go to step 7.
> - Step 7: play `project.masterUrl` in a video player with `project.posterUrl` as poster, then the Download menu from prompt 4. Publish options stay as a demo for now.
> - Visiting /create?project=<id> resumes that project at the right step (draft -> step 2, generating -> 6, completed -> 7).

## 3. My Dramas library

> Make /my-dramas use real data from `listProjects()` (do not edit `src/server/`). Keep the filters and card design; use `posterUrl` (fall back to a gradient with the title) and compute progress from the returned scenes. Subscribe to realtime changes on `projects` and `scenes` for the signed-in user to refresh live. Actions: Continue/Open go to /create?project=<id>; "Download" opens the download dialog from prompt 4; "Regenerate a scene" opens a dialog listing the scenes (via `getProject`) with an optional new prompt and calls `retryScene({ sceneId, prompt })`; Archive/Restore updates `projects.status` to "archived" / back to "completed" (or "draft" if it has no video) with the supabase client; Delete calls `deleteProject({ projectId })` after a confirm dialog. Hide Duplicate, Create sequel and Publish to Discover for now. Empty state: "No projects yet" with the Create button.

## 4. Download dialog

> Create a reusable DownloadDialog component used by /create step 7 and /my-dramas. It lets the user pick resolution (1080p, 720p, 480p) and format (MP4, WebM, MOV, GIF preview). On Download call `requestDownload({ projectId, resolution, format })`. If it returns `status: "ready"`, open `url` to download. If "pending", show "Preparing your file…" and subscribe to realtime on the `exports` table for that project; when the matching row becomes "ready", call `requestDownload` again and download. If it becomes "failed" show an error. Add a secondary "Download scene clips" button that calls `sceneClipLinks({ projectId })` and lists the links. Do not edit `src/server/`.

## 5. Characters library

> Make /characters and /characters/$id use `listCharacters()` (do not edit `src/server/`). Show image (`imageUrl`), name, role, look, personality, voice and linked projects. Add "New character" (form inserting into the `characters` table with the supabase client: name, role, age, look, personality, voice) and a "Generate look" button calling `generateCharacterImage({ characterId })`. Allow editing and deleting a character with the supabase client.

## 6. Notifications

> Make /notifications and the header bell use the `notifications` table for the signed-in user (newest first), with a realtime subscription so new ones appear instantly. Unread count on the bell; clicking marks as read (update `read = true`) and follows `link`. Add "Mark all as read". Do not edit `src/server/`.

---

## 7. Review fixes (2026-12-11)

> Small fixes, UI only. Do not edit `src/server/`, `src/lib/engine.functions.ts` or the database.
> 1. DownloadDialog: when a download URL is ready, start it with `window.location.assign(url)` instead of opening a new tab, so browsers don't block it as a pop-up after "Preparing your file…". Keep scene clip links as they are.
> 2. /create step 6 (Generate): when `project.status` is "failed", show `project.error` (if any) under the heading and a "Try again" button that calls `startGeneration({ projectId })`, then refreshes. It resumes only unfinished scenes, or re-assembles the video if every scene is done.
> 3. /create step 5 (Settings): limit "Length per scene" to 3–10 seconds (default 5) for now; current video models make short clips.
> 4. /my-dramas Restore: restore an archived project to "completed" only when `p.master_path` is set (listProjects now returns it), otherwise to "draft". Add `master_path: string | null` to `EngineProjectSummary`.
> 5. /my-dramas card for a "failed" project: add a "Try again" button that calls `startGeneration({ projectId: p.id })`.
