// Production orchestration: scenes -> GPU clips -> stitched master -> download exports.
// Server-only. All writes use the service-role client; callers must check ownership first.
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { BUCKET, MAX_VIDEO_ATTEMPTS, QUALITY_RES, engineConfig, requireEnv } from "./config.server";
import { submit, type RunpodResult } from "./runpod.server";

// The generated Database type has no engine tables until Lovable regenerates types, so use an untyped handle.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => supabaseAdmin as any;

type Row = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// ─── Storage helpers ─────────────────────────────────────────────────────────
export async function signedUpload(path: string): Promise<string> {
  const { data, error } = await db()
    .storage.from(BUCKET)
    .createSignedUploadUrl(path, { upsert: true });
  if (error) throw new Error(`Storage: ${error.message}`);
  return data.signedUrl as string;
}

export async function signedRead(path: string, seconds = 3600, download?: string): Promise<string> {
  const { data, error } = await db()
    .storage.from(BUCKET)
    .createSignedUrl(path, seconds, download ? { download } : undefined);
  if (error) throw new Error(`Storage: ${error.message}`);
  return data.signedUrl as string;
}

export async function uploadBytes(path: string, bytes: Uint8Array, contentType: string) {
  const { error } = await db()
    .storage.from(BUCKET)
    .upload(path, bytes, { contentType, upsert: true });
  if (error) throw new Error(`Storage: ${error.message}`);
}

export async function notify(userId: string, title: string, body: string, link?: string) {
  await db()
    .from("notifications")
    .insert({ user_id: userId, title, body, link: link ?? null });
}

// ─── Starting work ───────────────────────────────────────────────────────────
function assertVideoEngine() {
  const cfg = engineConfig();
  requireEnv("RUNPOD_API_KEY");
  requireEnv("RUNPOD_VIDEO_ENDPOINT_ID");
  requireEnv("RUNPOD_WEBHOOK_SECRET");
  requireEnv("APP_URL");
  return cfg;
}

/** Queue every scene of a draft project on the GPU. */
/** Start (or resume) a project: queue every scene that has no finished clip, or re-stitch if all are done. */
export async function startProject(project: Row, scenes: Row[]) {
  assertVideoEngine();
  const pending = scenes.filter((s) => s.status !== "done" || !s.clip_path);
  await db()
    .from("projects")
    .update({ status: "generating", stage: pending.length ? "video" : "render", error: null })
    .eq("id", project.id);
  if (!pending.length) {
    await maybeRender(project.id);
    return;
  }
  await db()
    .from("scenes")
    .update({ status: "queued", pct: 0, error: null })
    .in(
      "id",
      pending.map((s) => s.id),
    );
  const results = await Promise.allSettled(pending.map((s) => dispatchScene(project, s)));
  const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  if (failed.length === pending.length) {
    const msg = String(failed[0]?.reason?.message ?? failed[0]?.reason);
    await db()
      .from("projects")
      .update({ status: "failed", stage: null, error: msg })
      .eq("id", project.id);
    throw new Error(msg);
  }
}

/** Every prompt carries the project's visual style, even when the user rewrote it. */
export function scenePrompt(project: Row, scene: Row): string {
  const base =
    scene.video_prompt?.trim() ||
    [
      scene.action,
      scene.location && `Setting: ${scene.location}`,
      scene.camera && `Camera: ${scene.camera}`,
    ]
      .filter(Boolean)
      .join(". ");
  const style = String(project.style ?? "").trim();
  return style && !base.toLowerCase().includes(style.toLowerCase()) ? `${style}. ${base}` : base;
}

/** Submit one scene to the GPU endpoint. */
export async function dispatchScene(project: Row, scene: Row) {
  const cfg = assertVideoEngine();
  const attempt = (scene.attempts ?? 0) + 1;
  const clipPath = `${project.owner_id}/${project.id}/clips/${scene.id}-${attempt}.mp4`;
  const keyframe = scene.keyframe_path
    ? await signedRead(scene.keyframe_path, 7200)
    : await characterKeyframe(scene);
  const input: Record<string, unknown> = {
    workflow: `${cfg.videoWorkflow}_${keyframe ? "i2v" : "t2v"}`,
    prompt: scenePrompt(project, scene),
    seconds: scene.seconds ?? project.seconds_per_scene,
    aspect: project.aspect,
    resolution: QUALITY_RES[project.quality] ?? 720,
    upload_url: await signedUpload(clipPath),
    ...(keyframe ? { image_url: keyframe } : {}),
  };
  const { data: job, error } = await db()
    .from("generation_jobs")
    .insert({
      owner_id: project.owner_id,
      project_id: project.id,
      scene_id: scene.id,
      kind: "video",
      model: cfg.videoWorkflow,
      endpoint_id: cfg.videoEndpoint,
      attempt,
      idempotency_key: `video:${scene.id}:${attempt}`,
      input: { ...input, upload_url: undefined, image_url: undefined, clip_path: clipPath },
    })
    .select()
    .single();
  if (error) {
    if (error.code === "23505") return; // already dispatched (double click / retry race)
    throw new Error(error.message);
  }
  await db()
    .from("scenes")
    .update({ status: "queued", pct: 0, attempts: attempt, error: null })
    .eq("id", scene.id);
  try {
    const runpodId = await submit(cfg.videoEndpoint!, input, job.id);
    await db()
      .from("generation_jobs")
      .update({ status: "submitted", runpod_job_id: runpodId })
      .eq("id", job.id);
    await db().from("scenes").update({ status: "processing", pct: 10 }).eq("id", scene.id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await db().from("generation_jobs").update({ status: "failed", error: msg }).eq("id", job.id);
    await db().from("scenes").update({ status: "failed", error: msg }).eq("id", scene.id);
    throw e;
  }
}

/** Use the first linked character's portrait as the start frame, for consistency. */
async function characterKeyframe(scene: Row): Promise<string | null> {
  const ids: string[] = scene.character_ids ?? [];
  if (!ids.length) return null;
  const { data } = await db()
    .from("characters")
    .select("image_path")
    .in("id", ids)
    .not("image_path", "is", null)
    .limit(1);
  const path = data?.[0]?.image_path;
  return path ? signedRead(path, 7200) : null;
}

/** Retry or regenerate a single scene. */
export async function redoScene(project: Row, scene: Row) {
  await db()
    .from("projects")
    .update({ status: "generating", stage: "video", error: null })
    .eq("id", project.id);
  await dispatchScene(project, scene);
}

// ─── Webhook handling ────────────────────────────────────────────────────────
export async function handleRunpodResult(jobId: string, r: RunpodResult) {
  const { data: job } = await db()
    .from("generation_jobs")
    .select("*")
    .eq("id", jobId)
    .maybeSingle();
  if (!job) return { ignored: "unknown job" };
  if (job.runpod_job_id && r.id && job.runpod_job_id !== r.id) return { ignored: "id mismatch" };
  if (job.status === "completed" || job.status === "failed" || job.status === "cancelled")
    return { ignored: "already final" };
  if (
    r.status !== "COMPLETED" &&
    r.status !== "FAILED" &&
    r.status !== "TIMED_OUT" &&
    r.status !== "CANCELLED"
  )
    return { ignored: "not final" };

  const cfg = engineConfig();
  const gpuSeconds = (r.executionTime ?? 0) / 1000;
  const rate = job.kind === "video" ? cfg.videoGpuRate : cfg.ffmpegRate;
  const ok = r.status === "COMPLETED" && r.output?.ok !== false;
  const { data: claimed } = await db()
    .from("generation_jobs")
    .update({
      status: ok ? "completed" : "failed",
      output: r.output ?? null,
      error: ok ? null : (r.error ?? r.status).slice(0, 1000),
      gpu_seconds: gpuSeconds,
      queue_seconds: (r.delayTime ?? 0) / 1000,
      cost_usd: (gpuSeconds * rate) / 3600,
    })
    .eq("id", job.id)
    .eq("status", job.status)
    .select("id"); // claim once
  if (!claimed?.length) return { ignored: "raced" };

  const { data: project } = await db()
    .from("projects")
    .select("*")
    .eq("id", job.project_id)
    .single();
  await db()
    .from("projects")
    .update({ gpu_cost_usd: Number(project.gpu_cost_usd ?? 0) + (gpuSeconds * rate) / 3600 })
    .eq("id", project.id);

  if (job.kind === "video") return onVideo(job, project, ok, r);
  if (job.kind === "render") return onRender(job, project, ok, r);
  if (job.kind === "export") return onExport(job, ok, r);
  return { ok: true };
}

async function onVideo(job: Row, project: Row, ok: boolean, r: RunpodResult) {
  const { data: scene } = await db().from("scenes").select("*").eq("id", job.scene_id).single();
  if (!ok) {
    if ((scene.attempts ?? 1) < MAX_VIDEO_ATTEMPTS) {
      await dispatchScene(project, scene).catch(() => undefined);
      return { retried: true };
    }
    await db()
      .from("scenes")
      .update({ status: "failed", error: job.error ?? r.error ?? "Generation failed" })
      .eq("id", scene.id);
    await notify(
      project.owner_id,
      "A scene needs a retry",
      `${scene.title || "A scene"} of ${project.title} failed. Open My Dramas to retry it.`,
      "/my-dramas",
    );
    return { failed: true };
  }
  const clipPath = job.input?.clip_path as string;
  const out = r.output ?? {};
  await db()
    .from("assets")
    .upsert(
      {
        owner_id: project.owner_id,
        project_id: project.id,
        scene_id: scene.id,
        kind: "clip",
        path: clipPath,
        mime: "video/mp4",
        width: out.width ?? null,
        height: out.height ?? null,
        seconds: out.seconds ?? null,
        bytes: out.bytes ?? null,
      },
      { onConflict: "path" },
    );
  await db()
    .from("scenes")
    .update({ status: "done", pct: 100, clip_path: clipPath, error: null })
    .eq("id", scene.id);
  await maybeRender(project.id);
  return { ok: true };
}

/** When every scene is done, stitch them. Safe to call repeatedly. */
export async function maybeRender(projectId: string) {
  const { data: project } = await db().from("projects").select("*").eq("id", projectId).single();
  const { data: scenes } = await db()
    .from("scenes")
    .select("*")
    .eq("project_id", projectId)
    .order("position");
  if (!scenes?.length || scenes.some((s: Row) => s.status !== "done" || !s.clip_path)) return;
  const cfg = engineConfig();
  if (!cfg.ffmpegEndpoint) {
    await db()
      .from("projects")
      .update({
        status: "failed",
        stage: null,
        error: "The video engine is not configured yet: missing secret RUNPOD_FFMPEG_ENDPOINT_ID.",
      })
      .eq("id", project.id);
    return;
  }
  const attempt = (project.render_attempt ?? 0) + 1;
  const masterPath = `${project.owner_id}/${project.id}/master-${attempt}.mp4`;
  const posterPath = `${project.owner_id}/${project.id}/poster-${attempt}.jpg`;
  const { data: job, error } = await db()
    .from("generation_jobs")
    .insert({
      owner_id: project.owner_id,
      project_id: project.id,
      kind: "render",
      model: "ffmpeg",
      endpoint_id: cfg.ffmpegEndpoint,
      idempotency_key: `render:${project.id}:${attempt}`,
      attempt,
      input: { master_path: masterPath, poster_path: posterPath, render_attempt: attempt },
    })
    .select()
    .single();
  if (error) return; // another webhook already started this render
  await db()
    .from("projects")
    .update({ stage: "render", render_attempt: attempt })
    .eq("id", project.id);
  const extras: string[] = project.extras ?? [];
  const input = {
    op: "stitch",
    clips: await Promise.all(scenes.map((s: Row) => signedRead(s.clip_path, 7200))),
    aspect: project.aspect,
    resolution: QUALITY_RES[project.quality] ?? 1080,
    subtitles_srt: extras.includes("Subtitles")
      ? buildSrt(scenes, project.seconds_per_scene)
      : undefined,
    burn_subtitles: extras.includes("Subtitles"),
    upload_url: await signedUpload(masterPath),
    poster_upload_url: await signedUpload(posterPath),
  };
  try {
    const id = await submit(cfg.ffmpegEndpoint!, input, job.id);
    await db()
      .from("generation_jobs")
      .update({ status: "submitted", runpod_job_id: id })
      .eq("id", job.id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await db().from("generation_jobs").update({ status: "failed", error: msg }).eq("id", job.id);
    await db()
      .from("projects")
      .update({ status: "failed", stage: null, error: msg })
      .eq("id", project.id);
  }
}

function buildSrt(scenes: Row[], defaultSeconds: number): string {
  const ts = (s: number) => {
    const ms = Math.round(s * 1000);
    const p = (n: number, w = 2) => String(n).padStart(w, "0");
    return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  };
  let t = 0,
    n = 0;
  const out: string[] = [];
  for (const s of scenes) {
    const len = Number(s.seconds ?? defaultSeconds);
    if (s.dialogue?.trim())
      out.push(`${++n}\n${ts(t + 0.2)} --> ${ts(t + len - 0.2)}\n${s.dialogue.trim()}\n`);
    t += len;
  }
  return out.join("\n");
}

async function onRender(job: Row, project: Row, ok: boolean, r: RunpodResult) {
  if (!ok) {
    await db()
      .from("projects")
      .update({ status: "failed", stage: null, error: job.error ?? r.error ?? "Render failed" })
      .eq("id", project.id);
    await notify(
      project.owner_id,
      "Final render failed",
      `${project.title} could not be assembled. Try again from My Dramas.`,
      "/my-dramas",
    );
    return { failed: true };
  }
  const out = r.output ?? {};
  const { master_path, poster_path } = job.input as { master_path: string; poster_path: string };
  await db()
    .from("assets")
    .upsert(
      [
        {
          owner_id: project.owner_id,
          project_id: project.id,
          kind: "master",
          path: master_path,
          mime: "video/mp4",
          width: out.width ?? null,
          height: out.height ?? null,
          seconds: out.seconds ?? null,
          bytes: out.bytes ?? null,
        },
        {
          owner_id: project.owner_id,
          project_id: project.id,
          kind: "poster",
          path: poster_path,
          mime: "image/jpeg",
        },
      ],
      { onConflict: "path" },
    );
  await db()
    .from("projects")
    .update({
      status: "completed",
      stage: null,
      error: null,
      master_path,
      poster_path,
      master_seconds: out.seconds ?? null,
    })
    .eq("id", project.id);
  await notify(
    project.owner_id,
    "Your drama is ready 🎬",
    `${project.title} finished generating.`,
    "/my-dramas",
  );
  return { ok: true };
}

// ─── Downloads ───────────────────────────────────────────────────────────────
const MIME: Record<string, string> = {
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  gif: "image/gif",
};

export function downloadName(project: Row, resolution: number, format: string) {
  const safe =
    String(project.title || "geo-access")
      .replace(/[^\w\- ]+/g, "")
      .trim()
      .replace(/\s+/g, "-") || "geo-access";
  return `${safe}-${resolution}p-${String(project.aspect).replace(":", "x")}.${format}`;
}

/** Returns a signed URL when the rendition exists; otherwise starts making it. */
export async function ensureExport(project: Row, resolution: number, format: string) {
  const attempt = project.render_attempt;
  const masterRes = QUALITY_RES[project.quality] ?? 1080;
  if (format === "mp4" && resolution === masterRes) {
    return {
      status: "ready" as const,
      url: await signedRead(project.master_path, 3600, downloadName(project, resolution, format)),
    };
  }
  const { data: existing } = await db()
    .from("exports")
    .select("*")
    .eq("project_id", project.id)
    .eq("render_attempt", attempt)
    .eq("resolution", resolution)
    .eq("format", format)
    .maybeSingle();
  if (existing?.status === "ready") {
    return {
      status: "ready" as const,
      url: await signedRead(existing.path, 3600, downloadName(project, resolution, format)),
    };
  }
  if (existing?.status === "pending")
    return { status: "pending" as const, exportId: existing.id as string };

  const cfg = engineConfig();
  requireEnv("RUNPOD_FFMPEG_ENDPOINT_ID");
  const path = `${project.owner_id}/${project.id}/exports/${attempt}-${resolution}p.${format}`;
  const row = {
    owner_id: project.owner_id,
    project_id: project.id,
    render_attempt: attempt,
    resolution,
    format,
    status: "pending",
    path,
    error: null,
  };
  const { data: exp, error } = existing
    ? await db().from("exports").update(row).eq("id", existing.id).select().single()
    : await db().from("exports").insert(row).select().single();
  if (error) {
    if (error.code === "23505") return { status: "pending" as const };
    throw new Error(error.message);
  }
  const { data: job, error: jerr } = await db()
    .from("generation_jobs")
    .insert({
      owner_id: project.owner_id,
      project_id: project.id,
      kind: "export",
      model: "ffmpeg",
      endpoint_id: cfg.ffmpegEndpoint,
      idempotency_key: `export:${exp.id}:${Date.now()}`,
      input: { export_id: exp.id, path },
    })
    .select()
    .single();
  if (jerr) throw new Error(jerr.message);
  const id = await submit(
    cfg.ffmpegEndpoint!,
    {
      op: "export",
      source_url: await signedRead(project.master_path, 7200),
      resolution,
      format,
      upload_url: await signedUpload(path),
    },
    job.id,
  );
  await db()
    .from("generation_jobs")
    .update({ status: "submitted", runpod_job_id: id })
    .eq("id", job.id);
  return { status: "pending" as const, exportId: exp.id as string };
}

async function onExport(job: Row, ok: boolean, r: RunpodResult) {
  const { export_id, path } = job.input as { export_id: string; path: string };
  if (!ok) {
    await db()
      .from("exports")
      .update({ status: "failed", error: job.error ?? r.error ?? "Export failed" })
      .eq("id", export_id);
    return { failed: true };
  }
  const { data: exp } = await db().from("exports").select("*").eq("id", export_id).single();
  await db()
    .from("assets")
    .upsert(
      {
        owner_id: job.owner_id,
        project_id: job.project_id,
        kind: "export",
        path,
        mime: MIME[exp.format] ?? null,
        width: r.output?.width ?? null,
        height: r.output?.height ?? null,
        seconds: r.output?.seconds ?? null,
        bytes: r.output?.bytes ?? null,
      },
      { onConflict: "path" },
    );
  await db()
    .from("exports")
    .update({ status: "ready", bytes: r.output?.bytes ?? null })
    .eq("id", export_id);
  return { ok: true };
}
