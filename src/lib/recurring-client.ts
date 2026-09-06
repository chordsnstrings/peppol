"use client";

import { touch } from "@/lib/db/database";

/** One invoice a due template raised that the pipeline would not send. */
export interface RecurringRefusal {
  invoiceId: string;
  /** As the document is spelled, so a run of six says which two stopped. */
  number: string;
  /** The pipeline's own refusal sentence, which already carries the figures. */
  error: string;
}

/**
 * What a run did, as a screen has to report it.
 *
 * Only what the screen shows. The route also answers with the templates still
 * behind after the catch-up cap, and that is a different piece of news needing
 * a different affordance — declaring it here without drawing it would invite
 * the next person to trust a field nothing displays.
 */
export interface RecurringRun {
  generated: number;
  sent: number;
  /** Every autosend the run raised and could not send, each with its reason. */
  notSent: RecurringRefusal[];
  /**
   * Templates still behind after the run's catch-up cap, with how many periods
   * each still owes. Real news with no screen before this: a run that stops at
   * the cap answers exactly like one that finished, so a template three months
   * behind looked caught up until somebody noticed the invoices were missing.
   */
  stillBehind: { id: string; periods: number }[];
}

/**
 * Trigger generation of all due recurring templates for the tenant.
 *
 * An autosend finalises the draft it has just raised, and finalising is where
 * the customer's credit limit is checked — so a run comes back with invoices
 * that were raised and stopped. This answered `{ generated, sent }` and dropped
 * the rest, which made a template whose every invoice credit control refused
 * read as "generated 1, sent 0": indistinguishable from one nobody had set to
 * autosend, and with the reason thrown away on the way past.
 *
 * `creditOverrideReason` is carried because the route accepts one and no
 * browser could otherwise reach it. It covers every document the run itself
 * raises, so it has to be one that is true of all of them — which is why the
 * recurring screen does not offer it before a run, where nobody could yet know
 * what they were consenting to. The refusals a run does produce are answered
 * one at a time on the documents they belong to.
 *
 * The reason is a request, not a decision: the route checks the grant that
 * releases credit holds against the entity before it takes it.
 */
export async function runRecurring(creditOverrideReason?: string): Promise<RecurringRun> {
  const reason = creditOverrideReason?.trim();
  const res = await fetch("/api/recurring/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(reason ? { creditOverrideReason: reason } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    generated?: number;
    sent?: number;
    notSent?: RecurringRefusal[];
    stillBehind?: { id: string; periods: number }[];
  };
  if (!res.ok) throw new Error(body.error ?? "Couldn't run recurring");
  ["invoices", "recurring", "invoiceEvents", "notifications", "entities"].forEach((s) =>
    touch(s as Parameters<typeof touch>[0]),
  );
  // Absent keys are normalised to empty rather than left undefined, so a caller
  // reads "nothing refused" as a fact rather than as a field it forgot to check.
  return {
    generated: body.generated ?? 0,
    sent: body.sent ?? 0,
    notSent: body.notSent ?? [],
    stillBehind: body.stillBehind ?? [],
  };
}
