import { json, handleError } from "@/lib/server/http";
import { authenticateApiKey } from "@/lib/server/api-key";
import { runSendPipeline } from "@/lib/server/send";

export const runtime = "nodejs";

/**
 * POST /api/v1/invoices/:id/send — run the send pipeline for an existing invoice.
 *
 * **`creditOverrideReason`.** Sending a draft finalises it, so the pipeline
 * puts it through the credit gate, and a refusal comes back 409 with the limit,
 * the exposure and the grounds in it. A caller who has agreed the sale anyway
 * can say so here — but an override has to be somebody's, and an API key
 * authenticates a workspace and names nobody, so the pipeline refuses it 403
 * and says which grant a person would need. The field is carried rather than
 * dropped because the alternative is a refusal that says only "use the invoice
 * screen" and leaves the caller guessing why their reason was ignored.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { orgId } = await authenticateApiKey(req);
    const { id } = await ctx.params;
    const body = (await req.json().catch(() => ({}))) as { creditOverrideReason?: string };
    const outcome = await runSendPipeline(orgId, id, { creditOverrideReason: body.creditOverrideReason ?? null });
    if (!outcome.ok) return json({ error: outcome.error, issues: outcome.issues, simulated: outcome.simulated }, outcome.status);
    // Whether the acceptance was the gateway's or the simulator's own invention.
    // `SendOutcome.simulated` exists so a client learns it without reading the
    // deployment's environment, and this is the client it was meant for: an
    // integration that files a rehearsal as a filing has no other way to know.
    return json({ invoice: outcome.invoice, blocked: outcome.blocked, simulated: outcome.simulated });
  } catch (e) {
    return handleError(e);
  }
}
