import { requireSession } from "@/lib/server/session";
import { requirePermission, PermissionError } from "@/lib/server/ledger/permissions";
import { json, handleError } from "@/lib/server/http";
import { registrationThreshold, vatReturn } from "@/lib/server/ledger/vat";
import { LedgerError } from "@/lib/server/ledger/post";

export const runtime = "nodejs";

/**
 * The VAT 201 return for a period, computed from the ledger, and the
 * registration threshold measured alongside it.
 *
 * The two answer different questions — "what do I owe for this quarter" and
 * "do I have to be registered at all" — and they are served together because
 * the second is only ever asked on the screen that asks the first, and a
 * screen that reads it separately would show a return and a threshold measured
 * a moment apart from each other.
 *
 * The threshold is measured as at `asOf`, defaulting to today, and NOT as at
 * the end of the period on screen. Article 13 tests the previous twelve months
 * on the day the question is asked, so reading it as at a quarter that closed
 * two years ago would answer a question nobody has: whether registration was
 * required then. The window it covers comes back with the figure, so the
 * screen can say which twelve months it is rather than implying the period
 * above it.
 */
export async function GET(req: Request) {
  try {
    const { orgId, userId } = await requireSession();
    const url = new URL(req.url);
    const entityId = url.searchParams.get("entityId");
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    const asOf = url.searchParams.get("asOf");
    if (!entityId || !from || !to) return json({ error: "entityId, from and to are required." }, 400);
    /* Reading the return, not signing it — so this is `ledger.read` and not
     * `tax.file`.
     *
     * The return is nothing but journal lines `ledger.read` already covers,
     * grouped by the tax treatment each was raised under; the module computes
     * it from the same rows as the trial balance precisely so the two cannot
     * disagree. A bookkeeper who may open every journal and every statement
     * can already add the boxes up by hand, so putting `tax.file` on the total
     * would stop nobody — it would only send them to the accountant to have a
     * screen read out to them.
     *
     * `tax.file` guards the act its own sentence names: marking a return
     * filed, which is the tax-periods route, and locking a computation, which
     * is corptax. Preparing figures and signing for them are two jobs, and the
     * shipped BOOKKEEPER holds the first without the second. Nothing here
     * writes anything. */
    await requirePermission({ orgId, userId, entityId, permission: "ledger.read" });
    /* Both reads are the same journal lines under the same permission, so they
     * go together. For a registered entity the threshold read costs nothing at
     * all — it answers "registered" without touching the ledger — and for an
     * unregistered one it is two years of tax-coded lines, which is the read
     * the attention list already makes on every dashboard. */
    const [ret, threshold] = await Promise.all([
      vatReturn({ orgId, entityId, from, to }),
      registrationThreshold({ orgId, entityId, ...(asOf ? { asOf } : {}) }),
    ]);
    return json({ ...ret, registrationThreshold: threshold });
  } catch (e) {
    if (e instanceof PermissionError) return json({ error: e.message }, 403);
    if (e instanceof LedgerError) return json({ error: e.message }, 422);
    return handleError(e);
  }
}
