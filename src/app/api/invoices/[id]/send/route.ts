import { requireSession } from "@/lib/server/session";
import { json, handleError } from "@/lib/server/http";
import { ledgerJson } from "@/lib/server/ledger/serialize";
import { runSendPipeline } from "@/lib/server/send";

export const runtime = "nodejs";

/**
 * Send an invoice (validate → PINT AE UBL + TDD → gateway → apply MLS).
 *
 * **Who is sending, and what they said about credit.** Sending a draft
 * finalises it, so the pipeline puts it through the credit gate — and a
 * refusal there can be sent over, on a reason, by somebody who holds the grant
 * that releases credit holds. Every send from a browser arrives here: the list's
 * bulk send, create-and-send, the fix-it queue. Without the person and the
 * reason travelling with the request, all of those refused with a sentence
 * telling the sender to go and use the invoice screen, which is the one place
 * the override had been wired.
 *
 * The reason is carried, never trusted: `runSendPipeline` checks the grant
 * against this entity and writes the override onto the document's timeline with
 * the limit, the exposure and the grounds in it before anything is transmitted.
 */


export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const { orgId, userId } = await requireSession();
    // A send carries no body until somebody overrides a credit refusal, so an
    // empty one is the ordinary case rather than a malformed request.
    const body = (await req.json().catch(() => ({}))) as { creditOverrideReason?: string };
    const outcome = await runSendPipeline(orgId, id, {
      actorId: userId,
      creditOverrideReason: body.creditOverrideReason ?? null,
    });
    if (!outcome.ok) {
      /* 409 is the gate's own refusal and 403 is an override that was tendered
       * and did not hold; nothing else on this route answers with either, which
       * is the same test `refusedOnCredit` makes on the browser side. The gate
       * travels on both, the way the finalisation route sends it with its own
       * 409 — an access refusal that replaced the credit grounds would leave
       * the person looking at a sale stopped for a reason nobody restated. */
      /* The gate the pipeline decided on, not a second reading of it.
       *
       * This used to re-run the credit check from here, which cost a round trip
       * and — worse — answered a moment later than the refusal did, so a screen
       * could draw figures that did not add up to the sentence above them. The
       * outcome carries it now. */
      return json(
        {
          error: outcome.error,
          issues: outcome.issues,
          ...(outcome.creditGate ? { gate: ledgerJson(outcome.creditGate) } : {}),
        },
        outcome.status,
      );
    }
    return json({ invoice: outcome.invoice, blocked: outcome.blocked });
  } catch (e) {
    return handleError(e);
  }
}
