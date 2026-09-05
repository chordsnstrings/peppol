import { requireSession } from "@/lib/server/session";
import { json, handleError } from "@/lib/server/http";
import { getRecord } from "@/lib/server/store";
import { ledgerJson } from "@/lib/server/ledger/serialize";
import { invoiceCreditGate } from "@/lib/server/ledger/credit-control";
import { requirePermission } from "@/lib/server/ledger/permissions";
import { runSendPipeline } from "@/lib/server/send";
import type { Invoice } from "@/lib/domain/types";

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

/**
 * Where the customer stands, on the refusal itself.
 *
 * `runSendPipeline` answers a credit refusal with one sentence and nothing
 * else — it has to, because an API client, the recurring runner and the nightly
 * sweep have no panel to draw a gate in. Every screen that does draw one then
 * went back to `GET /api/ledger/credit-control/invoice` to itemise the limit,
 * the exposure and the grounds: a second round trip for figures this request
 * had in its hand a moment earlier, and one whose answer belongs to a later
 * moment than the refusal it is drawn beneath.
 *
 * So the read is made here, in the request that refused, and the screens read
 * the gate off the answer. It is still a second reading of the gate rather than
 * the object the pipeline decided on — `SendOutcome` carries the sentence and
 * not the gate — so the sentence stays the refusal and these figures are the
 * standing beside it, which is exactly what the panel says of them.
 *
 * Null wherever it cannot be had, rather than throwing: the refusal is the
 * news, and losing it to a fault in a second read would drop the reason the
 * sale stopped in favour of a complaint about a courtesy.
 */
async function standingBehindRefusal(orgId: string, userId: string, invoiceId: string): Promise<unknown> {
  try {
    const invoice = await getRecord<Invoice>(orgId, "invoices", invoiceId);
    if (!invoice) return null;
    /* The same grant, scoped to the same entity, that the read-only credit
     * check on `/api/ledger/credit-control/invoice` asks for — this is that
     * read, made from here. Somebody who may send but may not read the books
     * keeps the pipeline's sentence, which names the limit and the exposure in
     * prose anyway. */
    await requirePermission({ orgId, userId, entityId: invoice.entityId, permission: "ledger.read" });
    return ledgerJson(await invoiceCreditGate({ orgId, entityId: invoice.entityId, invoice }));
  } catch {
    return null;
  }
}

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
      const gate =
        outcome.status === 409 || outcome.status === 403
          ? await standingBehindRefusal(orgId, userId, id)
          : null;
      return json({ error: outcome.error, issues: outcome.issues, ...(gate ? { gate } : {}) }, outcome.status);
    }
    return json({ invoice: outcome.invoice, blocked: outcome.blocked });
  } catch (e) {
    return handleError(e);
  }
}
