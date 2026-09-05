import { timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/server/prisma";
import { json, handleError } from "@/lib/server/http";

export const runtime = "nodejs";

/**
 * The periodic work every tenant needs, run without a browser.
 *
 * Recurring invoices, subscription issuance and the dunning sweep were all
 * gated on a browser session — `/api/reminders/run`'s own docstring said
 * "Trigger from the UI now; a worker would call this on a schedule in
 * production". CRON_SECRET was read by exactly one route, which advances the
 * platform's own billing state and knows nothing about any tenant's ledger.
 *
 * Nothing was misstated by that. `issueDue` raises one invoice per missed
 * period with the correct dates, so a late run reconstructs exactly what a
 * nightly scheduler would have produced, and both the attention list and the
 * notification centre report a subscription that is behind. It was a monthly
 * click rather than a wrong return. This makes it not a click.
 *
 * Three properties it has to have, and the reasons they are not optional.
 *
 * **Fail closed.** No secret configured means no scheduler, not an open route:
 * this walks every tenant's ledger and raises documents in it.
 *
 * **One tenant's failure must not stop the rest.** A single entity with a
 * closed period or a missing account would otherwise silently halt the sweep
 * partway down an alphabetical list, and the tenants after it would go a month
 * without their invoices while the ones before them were fine. Each is caught
 * and reported.
 *
 * **Say what happened per tenant.** A worker that returns "ok" tells whoever
 * reads the log nothing about the entity that raised nothing because its
 * period is closed. Nor about the one whose every subscription was stopped by
 * credit control: nothing threw, so it is not among the failures, and it
 * raised nothing, so a report of what was raised leaves it out — which made a
 * tenant that billed none of its recurring revenue indistinguishable from a
 * tenant with nothing due. `issueAllDue` says which periods were refused and
 * why, so this reports them.
 *
 * It is deliberately idempotent rather than transactional. Every operation
 * underneath is keyed — subscriptions on (template, scheduled date),
 * recurring on the next-run date it advances — so running twice raises once
 * and a run that dies halfway can simply be run again.
 */
function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET ?? "";
  if (!secret) return false;
  const provided = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** One tenant's run, reported where it did anything worth reporting. */
interface EntityOutcome {
  orgId: string;
  entityId: string;
  invoicesRaised?: number;
  /**
   * The subscriptions credit control stopped, and the period each stopped at.
   *
   * A refusal is not a failure — the run worked, and the sale was stopped on
   * purpose — but it is the one outcome that looks from outside exactly like a
   * tenant with nothing due, and the difference between the two is a month of
   * billing that never went out.
   */
  refused?: { code: string; scheduledOn: string; customerName: string; headline: string }[];
  /** What happened, in a sentence, where a run did something other than bill. */
  note?: string;
  error?: string;
}

export async function POST(req: Request) {
  try {
    if (!authorized(req)) return json({ error: "Unauthorized" }, 401);

    const asOf = new URL(req.url).searchParams.get("asOf") ?? undefined;

    // Every entity that has a ledger. An org with no book has nothing periodic
    // to do, and reaching into one would only produce noise.
    const books = await prisma.book.findMany({
      select: { orgId: true, entityId: true },
      distinct: ["orgId", "entityId"],
      orderBy: [{ orgId: "asc" }, { entityId: "asc" }],
    });

    const { issueAllDue } = await import("@/lib/server/ledger/subscriptions");

    const outcomes: EntityOutcome[] = [];
    let raised = 0;
    let failed = 0;
    let refusedSubscriptions = 0;

    for (const b of books) {
      try {
        const r = await issueAllDue({ orgId: b.orgId, entityId: b.entityId, asOf });
        const n = Number(r.invoicesRaised ?? 0);
        raised += n;
        const stopped = r.refused ?? [];
        refusedSubscriptions += stopped.length;
        // Only the ones that did something, or the run's output grows with the
        // number of tenants rather than with what happened — and being refused
        // is something that happened. Reported on the raised count alone, a
        // tenant whose every recurring invoice was stopped by credit control
        // read here exactly like a tenant with nothing due, which is the kind
        // of silence somebody finds a quarter later in the revenue.
        if (n > 0 || stopped.length > 0) {
          outcomes.push({
            orgId: b.orgId,
            entityId: b.entityId,
            ...(n > 0 ? { invoicesRaised: n } : {}),
            ...(stopped.length
              ? {
                  refused: stopped.map((p) => ({
                    code: p.code,
                    scheduledOn: p.scheduledOn,
                    customerName: p.customerName,
                    headline: p.headline,
                  })),
                  ...(r.note ? { note: r.note } : {}),
                }
              : {}),
          });
        }
      } catch (e) {
        failed++;
        outcomes.push({
          orgId: b.orgId,
          entityId: b.entityId,
          error: e instanceof Error ? e.message : "The run failed and gave no reason.",
        });
      }
    }

    /* A refusal is reported at the top as well as per tenant, because whoever
     * reads a scheduled run reads the summary and stops. It says what this run
     * will not do, too: an override is a person's act, checked against the
     * grant that releases credit holds and recorded against their name, and
     * there is nobody here at three in the morning to hold it. So the sale
     * stays stopped, the period stays due, and the account being released or
     * the limit raised is what lets the next run bill it. */
    const refusalNote = refusedSubscriptions
      ? `${refusedSubscriptions} subscription${refusedSubscriptions === 1 ? "" : "s"} did not invoice: credit ` +
        `control refused the sale, and an unattended run has no way past that and should not have one. Every ` +
        `period stopped that way is still due — release the account or raise the limit and the next run bills it.`
      : "";

    return json({
      entities: books.length,
      invoicesRaised: raised,
      refusedSubscriptions,
      failedEntities: failed,
      outcomes,
      note: [
        failed === 0
          ? `Subscriptions issued for ${books.length} ${books.length === 1 ? "entity" : "entities"}.`
          : `${failed} of ${books.length} entities could not be run. The rest were, and the reasons are listed — ` +
            `a closed period or a missing account stops one tenant, never the sweep.`,
        refusalNote,
      ]
        .filter(Boolean)
        .join(" "),
    });
  } catch (e) {
    return handleError(e);
  }
}
