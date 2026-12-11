// RunPod Serverless client. Server-only.
import { requireEnv } from "./config.server";

export interface RunpodResult {
  id: string;
  status: "COMPLETED" | "FAILED" | "CANCELLED" | "TIMED_OUT" | "IN_PROGRESS" | "IN_QUEUE";
  output?: {
    ok?: boolean;
    width?: number;
    height?: number;
    seconds?: number;
    bytes?: number;
    [k: string]: unknown;
  };
  error?: string;
  executionTime?: number; // ms
  delayTime?: number; // ms
}

export function webhookUrl(jobId: string): string {
  const base = requireEnv("APP_URL").replace(/\/+$/, "");
  const secret = requireEnv("RUNPOD_WEBHOOK_SECRET");
  return `${base}/api/runpod-webhook?job=${encodeURIComponent(jobId)}&secret=${encodeURIComponent(secret)}`;
}

/** Submit an async job. RunPod calls the webhook when it finishes. */
export async function submit(
  endpointId: string,
  input: Record<string, unknown>,
  jobId: string,
): Promise<string> {
  const key = requireEnv("RUNPOD_API_KEY");
  const res = await fetch(`https://api.runpod.ai/v2/${endpointId}/run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      input,
      webhook: webhookUrl(jobId),
      policy: { executionTimeout: 900_000, ttl: 3_600_000 },
    }),
  });
  if (!res.ok) throw new Error(`RunPod error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { id: string };
  return body.id;
}

/** Poll a job (used by the reconcile route if a webhook was missed). */
export async function status(endpointId: string, runpodJobId: string): Promise<RunpodResult> {
  const key = requireEnv("RUNPOD_API_KEY");
  const res = await fetch(`https://api.runpod.ai/v2/${endpointId}/status/${runpodJobId}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) throw new Error(`RunPod status error ${res.status}`);
  return (await res.json()) as RunpodResult;
}
