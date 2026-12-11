// Safety net for missed webhooks: checks GPU/FFmpeg jobs that have been running too long.
// Schedule it every 5 minutes as a Lovable Cloud cron job: POST /api/engine-reconcile (Bearer LOVABLE_CRON_SECRET).
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/engine-reconcile")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { authenticateCronRequest } = await import("@/integrations/supabase/cron-auth");
        const denied = await authenticateCronRequest(request);
        if (denied) return denied;
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { status } = await import("@/server/engine/runpod.server");
        const { handleRunpodResult } = await import("@/server/engine/pipeline.server");
        const db = supabaseAdmin as any; // eslint-disable-line @typescript-eslint/no-explicit-any
        const cutoff = new Date(Date.now() - 10 * 60_000).toISOString();
        const { data: jobs } = await db
          .from("generation_jobs")
          .select("id,endpoint_id,runpod_job_id")
          .eq("status", "submitted")
          .lt("updated_at", cutoff)
          .limit(50);
        let settled = 0;
        for (const j of jobs ?? []) {
          try {
            const r = await status(j.endpoint_id, j.runpod_job_id);
            const out = await handleRunpodResult(j.id, r);
            if (!("ignored" in out)) settled++;
          } catch (e) {
            console.error("[engine-reconcile]", j.id, e);
          }
        }
        return Response.json({ checked: jobs?.length ?? 0, settled });
      },
    },
  },
});
