// Engine settings, read from Lovable Cloud secrets. Server-only.
export const QUALITY_RES: Record<string, number> = { standard: 720, hd: 1080, ultra: 1080 };
export const MAX_SCENES = 12;
export const MAX_VIDEO_ATTEMPTS = 2; // first try + one automatic retry

export function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

export function requireEnv(name: string): string {
  const v = env(name);
  if (!v) throw new Error(`The video engine is not configured yet: missing secret ${name}.`);
  return v;
}

export const engineConfig = () => ({
  openaiKey: env("OPENAI_API_KEY"),
  openaiModel: env("OPENAI_MODEL") ?? "gpt-5-mini",
  openaiImageModel: env("OPENAI_IMAGE_MODEL") ?? "gpt-image-1",
  runpodKey: env("RUNPOD_API_KEY"),
  videoEndpoint: env("RUNPOD_VIDEO_ENDPOINT_ID"),
  ffmpegEndpoint: env("RUNPOD_FFMPEG_ENDPOINT_ID"),
  webhookSecret: env("RUNPOD_WEBHOOK_SECRET"),
  appUrl: env("APP_URL")?.replace(/\/+$/, ""),
  videoWorkflow: env("VIDEO_WORKFLOW") ?? "ltx25",
  videoGpuRate: Number(env("RUNPOD_VIDEO_GPU_RATE") ?? "1.89"), // $/hour, for cost tracking
  ffmpegRate: Number(env("RUNPOD_FFMPEG_RATE") ?? "0.30"),
});

export const BUCKET = "media";
