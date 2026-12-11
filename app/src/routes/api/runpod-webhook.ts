// RunPod calls this when a GPU or FFmpeg job finishes: POST /api/runpod-webhook?job=<id>&secret=<RUNPOD_WEBHOOK_SECRET>
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/runpod-webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const url = new URL(request.url);
        const expected = process.env["RUNPOD_WEBHOOK_SECRET"];
        const given = url.searchParams.get("secret") ?? "";
        const jobId = url.searchParams.get("job") ?? "";
        if (!expected) return new Response("Not configured", { status: 500 });
        const { createHash, timingSafeEqual } = await import("node:crypto");
        const h = (v: string) => createHash("sha256").update(v).digest();
        if (!timingSafeEqual(h(given), h(expected)))
          return new Response("Unauthorized", { status: 401 });
        if (!/^[0-9a-f-]{36}$/i.test(jobId)) return new Response("Bad job id", { status: 400 });

        const body = await request.json().catch(() => null);
        if (!body || typeof body !== "object") return new Response("Bad body", { status: 400 });
        const { handleRunpodResult } = await import("@/server/engine/pipeline.server");
        try {
          const result = await handleRunpodResult(jobId, body);
          return Response.json(result);
        } catch (e) {
          console.error("[runpod-webhook]", e);
          return new Response("Error", { status: 500 }); // RunPod retries failed webhooks
        }
      },
    },
  },
});
