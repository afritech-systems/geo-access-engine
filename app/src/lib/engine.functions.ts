// Server functions the UI calls for the video engine. Every function requires a signed-in user.
// This file ships to the browser as RPC stubs, so server modules are imported inside handlers only.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Ctx = { supabase: any; userId: string };
const ctx = (c: unknown) => c as Ctx;

const Aspect = z.enum(["9:16", "16:9", "1:1"]);
const Quality = z.enum(["standard", "hd", "ultra"]);

async function ownProject(c: Ctx, projectId: string) {
  const { data, error } = await c.supabase
    .from("projects")
    .select("*")
    .eq("id", projectId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Project not found");
  return data;
}

async function sign(path: string | null | undefined, seconds = 3600) {
  if (!path) return null;
  const { signedRead } = await import("@/server/engine/pipeline.server");
  return signedRead(path, seconds).catch(() => null);
}

// ─── Create: idea -> script, characters, scenes (saved as a draft project) ───
const CreateInput = z.object({
  idea: z.string().min(5).max(4000),
  title: z.string().max(200).optional(),
  format: z.string().max(60).default("AI Drama"),
  genre: z.string().max(60).default("Drama"),
  language: z.string().max(60).default("English"),
  audience: z.string().max(60).default("Adults"),
  style: z.string().max(120).default("Cinematic live action"),
  sceneCount: z.number().int().min(1).max(12).default(5),
  secondsPerScene: z.number().int().min(3).max(30).default(5),
  aspect: Aspect.default("9:16"),
  quality: Quality.default("hd"),
  characterIds: z.array(z.string().uuid()).max(8).default([]), // reuse from the library
  keyframePath: z.string().max(500).optional(), // image-to-video: an upload in <uid>/uploads/
});

export const createProject = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: z.input<typeof CreateInput>) => CreateInput.parse(d))
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    const { planStory } = await import("@/server/engine/openai.server");
    const { data: libChars } = data.characterIds.length
      ? await c.supabase.from("characters").select("*").in("id", data.characterIds)
      : { data: [] as any[] };
    if (data.keyframePath && !data.keyframePath.startsWith(`${c.userId}/uploads/`))
      throw new Error("Invalid image");

    const plan = await planStory({ ...data, characters: libChars ?? [] });

    const { data: project, error } = await c.supabase
      .from("projects")
      .insert({
        owner_id: c.userId,
        title: plan.title,
        format: data.format,
        genre: data.genre,
        language: data.language,
        audience: data.audience,
        style: data.style,
        idea: data.idea,
        logline: plan.logline,
        script_text: plan.script_text,
        script: plan,
        aspect: data.aspect,
        quality: data.quality,
        seconds_per_scene: data.secondsPerScene,
        episodes: Math.max(1, plan.episodes.length),
      })
      .select()
      .single();
    if (error) throw new Error(error.message);

    // Characters: reuse library ones by name, create the rest.
    const byName = new Map<string, any>(
      (libChars ?? []).map((ch: any) => [ch.name.toLowerCase(), ch]),
    );
    const fresh = plan.characters.filter((pc) => !byName.has(pc.name.toLowerCase()));
    if (fresh.length) {
      const { data: created, error: cerr } = await c.supabase
        .from("characters")
        .insert(fresh.map((pc) => ({ owner_id: c.userId, ...pc })))
        .select();
      if (cerr) throw new Error(cerr.message);
      for (const ch of created ?? []) byName.set(ch.name.toLowerCase(), ch);
    }
    const characters = [...byName.values()];
    if (characters.length) {
      await c.supabase
        .from("project_characters")
        .insert(characters.map((ch) => ({ project_id: project.id, character_id: ch.id })));
    }

    const scenes = plan.scenes.map((s, i) => ({
      project_id: project.id,
      owner_id: c.userId,
      position: i + 1,
      title: s.title || `Scene ${i + 1}`,
      location: s.location,
      camera: s.camera,
      action: s.action,
      dialogue: s.dialogue,
      video_prompt: s.video_prompt,
      seconds: s.seconds || data.secondsPerScene,
      character_ids: s.characters.map((n) => byName.get(n.toLowerCase())?.id).filter(Boolean),
      keyframe_path: i === 0 && data.keyframePath ? data.keyframePath : null,
    }));
    const { data: sceneRows, error: serr } = await c.supabase
      .from("scenes")
      .insert(scenes)
      .select();
    if (serr) throw new Error(serr.message);
    return { project, characters, scenes: sceneRows, offlineDraft: !process.env["OPENAI_API_KEY"] };
  });

// ─── Edit a draft ────────────────────────────────────────────────────────────
const SaveInput = z.object({
  projectId: z.string().uuid(),
  patch: z
    .object({
      title: z.string().max(200),
      script_text: z.string().max(100_000),
      style: z.string().max(120),
      aspect: Aspect,
      quality: Quality,
      seconds_per_scene: z.number().int().min(3).max(30),
      extras: z.array(z.string().max(40)).max(10),
      visibility: z.enum(["private", "unlisted", "public"]),
    })
    .partial(),
  scenes: z
    .array(
      z.object({
        id: z.string().uuid().optional(),
        title: z.string().max(200),
        location: z.string().max(300),
        camera: z.string().max(200),
        action: z.string().max(1000),
        dialogue: z.string().max(1000),
        video_prompt: z.string().max(2000),
        seconds: z.number().int().min(3).max(30).nullable().optional(),
        character_ids: z.array(z.string().uuid()).max(8).optional(),
        keyframe_path: z.string().max(500).nullable().optional(),
      }),
    )
    .min(1)
    .max(12)
    .optional(), // full ordered list replaces the draft's scenes
});

export const saveDraft = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: z.input<typeof SaveInput>) => SaveInput.parse(d))
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    const project = await ownProject(c, data.projectId);
    if (Object.keys(data.patch).length) {
      const { error } = await c.supabase.from("projects").update(data.patch).eq("id", project.id);
      if (error) throw new Error(error.message);
    }
    if (data.scenes) {
      if (project.status !== "draft")
        throw new Error("Scenes can only be edited before generating");
      for (const s of data.scenes) {
        if (s.keyframe_path && !s.keyframe_path.startsWith(`${c.userId}/`))
          throw new Error("Invalid image");
      }
      await c.supabase.from("scenes").delete().eq("project_id", project.id);
      const { error } = await c.supabase.from("scenes").insert(
        data.scenes.map((s, i) => ({
          ...s,
          id: s.id,
          project_id: project.id,
          owner_id: c.userId,
          position: i + 1,
          status: "draft",
        })),
      );
      if (error) throw new Error(error.message);
    }
    return { ok: true };
  });

/** Re-write the script and scenes of a draft (keeps its characters). */
export const regenerateScript = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { projectId: string; sceneCount?: number }) =>
    z
      .object({
        projectId: z.string().uuid(),
        sceneCount: z.number().int().min(1).max(12).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    const project = await ownProject(c, data.projectId);
    if (project.status !== "draft") throw new Error("Only drafts can be rewritten");
    const { data: links } = await c.supabase
      .from("project_characters")
      .select("characters(*)")
      .eq("project_id", project.id);
    const chars = (links ?? []).map((l: any) => l.characters).filter(Boolean);
    const { count } = await c.supabase
      .from("scenes")
      .select("id", { count: "exact", head: true })
      .eq("project_id", project.id);
    const { planStory } = await import("@/server/engine/openai.server");
    const plan = await planStory({
      idea: project.idea,
      title: project.title,
      format: project.format,
      genre: project.genre,
      language: project.language,
      audience: project.audience,
      style: project.style,
      sceneCount: data.sceneCount ?? count ?? 5,
      secondsPerScene: project.seconds_per_scene,
      characters: chars,
    });
    const byName = new Map<string, any>(chars.map((ch: any) => [ch.name.toLowerCase(), ch]));
    await c.supabase
      .from("projects")
      .update({
        title: plan.title,
        logline: plan.logline,
        script_text: plan.script_text,
        script: plan,
      })
      .eq("id", project.id);
    await c.supabase.from("scenes").delete().eq("project_id", project.id);
    const { data: scenes, error } = await c.supabase
      .from("scenes")
      .insert(
        plan.scenes.map((s, i) => ({
          project_id: project.id,
          owner_id: c.userId,
          position: i + 1,
          title: s.title,
          location: s.location,
          camera: s.camera,
          action: s.action,
          dialogue: s.dialogue,
          video_prompt: s.video_prompt,
          seconds: s.seconds || project.seconds_per_scene,
          character_ids: s.characters.map((n) => byName.get(n.toLowerCase())?.id).filter(Boolean),
        })),
      )
      .select();
    if (error) throw new Error(error.message);
    return { plan, scenes };
  });

// ─── Characters ──────────────────────────────────────────────────────────────
export const generateCharacterImage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { characterId: string; style?: string }) =>
    z.object({ characterId: z.string().uuid(), style: z.string().max(120).optional() }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    const { data: ch } = await c.supabase
      .from("characters")
      .select("*")
      .eq("id", data.characterId)
      .maybeSingle();
    if (!ch) throw new Error("Character not found");
    const { characterPortrait } = await import("@/server/engine/openai.server");
    const png = await characterPortrait(ch, data.style ?? "Cinematic live action");
    if (!png) return { imageUrl: null, offline: true };
    const { uploadBytes, signedRead } = await import("@/server/engine/pipeline.server");
    const path = `${c.userId}/characters/${ch.id}-${Date.now()}.png`;
    await uploadBytes(path, png, "image/png");
    await c.supabase.from("characters").update({ image_path: path }).eq("id", ch.id);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await (supabaseAdmin as any).from("assets").insert({
      owner_id: c.userId,
      kind: "character_image",
      path,
      mime: "image/png",
      width: 1024,
      height: 1024,
    });
    return { imageUrl: await signedRead(path), offline: false };
  });

export const listCharacters = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const c = ctx(context);
    const { data, error } = await c.supabase
      .from("characters")
      .select("*, project_characters(project_id)")
      .order("updated_at", { ascending: false });
    if (error) throw new Error(error.message);
    return Promise.all(
      (data ?? []).map(async (ch: any) => ({
        ...ch,
        projectIds: (ch.project_characters ?? []).map((l: any) => l.project_id),
        imageUrl: await sign(ch.image_path),
      })),
    );
  });

// ─── Library ─────────────────────────────────────────────────────────────────
export const listProjects = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const c = ctx(context);
    const { data, error } = await c.supabase
      .from("projects")
      .select(
        "id,title,format,genre,language,status,stage,aspect,quality,episodes,poster_path,master_path,updated_at,error,scenes(id,status,pct)",
      )
      .order("updated_at", { ascending: false });
    if (error) throw new Error(error.message);
    return Promise.all(
      (data ?? []).map(async (p: any) => ({ ...p, posterUrl: await sign(p.poster_path) })),
    );
  });

export const getProject = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { projectId: string }) => z.object({ projectId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    const project = await ownProject(c, data.projectId);
    const [{ data: scenes }, { data: links }, { data: exportsRows }] = await Promise.all([
      c.supabase.from("scenes").select("*").eq("project_id", project.id).order("position"),
      c.supabase.from("project_characters").select("characters(*)").eq("project_id", project.id),
      c.supabase
        .from("exports")
        .select("*")
        .eq("project_id", project.id)
        .eq("render_attempt", project.render_attempt),
    ]);
    return {
      project: {
        ...project,
        posterUrl: await sign(project.poster_path),
        masterUrl: await sign(project.master_path),
      },
      scenes: await Promise.all(
        (scenes ?? []).map(async (s: any) => ({ ...s, clipUrl: await sign(s.clip_path) })),
      ),
      characters: await Promise.all(
        (links ?? [])
          .map((l: any) => l.characters)
          .filter(Boolean)
          .map(async (ch: any) => ({ ...ch, imageUrl: await sign(ch.image_path) })),
      ),
      exports: exportsRows ?? [],
    };
  });

export const deleteProject = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { projectId: string }) => z.object({ projectId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    const project = await ownProject(c, data.projectId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;
    const { data: assets } = await admin
      .from("assets")
      .select("path")
      .eq("project_id", project.id)
      .neq("kind", "character_image");
    const paths = (assets ?? []).map((a: any) => a.path);
    for (let i = 0; i < paths.length; i += 100)
      await admin.storage.from("media").remove(paths.slice(i, i + 100));
    await c.supabase.from("projects").delete().eq("id", project.id);
    return { ok: true };
  });

// ─── Generate ────────────────────────────────────────────────────────────────
export const startGeneration = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { projectId: string }) => z.object({ projectId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    const project = await ownProject(c, data.projectId);
    if (project.status !== "draft" && project.status !== "failed")
      throw new Error("This project is already generating or done");
    const { data: scenes } = await c.supabase
      .from("scenes")
      .select("*")
      .eq("project_id", project.id)
      .order("position");
    if (!scenes?.length) throw new Error("Add at least one scene first");
    const { startProject } = await import("@/server/engine/pipeline.server");
    await startProject(project, scenes);
    return { ok: true, scenes: scenes.length };
  });

/** Retry a failed scene, or regenerate a finished one (the video is re-stitched afterwards). */
export const retryScene = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { sceneId: string; prompt?: string }) =>
    z.object({ sceneId: z.string().uuid(), prompt: z.string().max(2000).optional() }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    const { data: scene } = await c.supabase
      .from("scenes")
      .select("*")
      .eq("id", data.sceneId)
      .maybeSingle();
    if (!scene) throw new Error("Scene not found");
    if (scene.status === "queued" || scene.status === "processing")
      throw new Error("This scene is already generating");
    const project = await ownProject(c, scene.project_id);
    if (project.stage === "render") throw new Error("Wait for the current render to finish");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    if (data.prompt)
      await (supabaseAdmin as any)
        .from("scenes")
        .update({ video_prompt: data.prompt })
        .eq("id", scene.id);
    const { redoScene } = await import("@/server/engine/pipeline.server");
    await redoScene(project, { ...scene, video_prompt: data.prompt ?? scene.video_prompt });
    return { ok: true };
  });

// ─── Download ────────────────────────────────────────────────────────────────
/** Returns { status: "ready", url } or { status: "pending" } (watch the exports table or call again). */
export const requestDownload = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { projectId: string; resolution: number; format: string }) =>
    z
      .object({
        projectId: z.string().uuid(),
        resolution: z.union([z.literal(480), z.literal(720), z.literal(1080)]),
        format: z.enum(["mp4", "webm", "mov", "gif"]),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    const project = await ownProject(c, data.projectId);
    if (!project.master_path) throw new Error("This video isn't finished yet");
    const { ensureExport } = await import("@/server/engine/pipeline.server");
    return ensureExport(project, data.resolution, data.format);
  });

/** Zip-free scene download: signed links to each scene clip. */
export const sceneClipLinks = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { projectId: string }) => z.object({ projectId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const c = ctx(context);
    await ownProject(c, data.projectId);
    const { data: scenes } = await c.supabase
      .from("scenes")
      .select("position,title,clip_path")
      .eq("project_id", data.projectId)
      .order("position");
    const { signedRead } = await import("@/server/engine/pipeline.server");
    return Promise.all(
      (scenes ?? [])
        .filter((s: any) => s.clip_path)
        .map(async (s: any) => ({
          title: s.title,
          url: await signedRead(s.clip_path, 3600, `scene-${s.position}.mp4`),
        })),
    );
  });
