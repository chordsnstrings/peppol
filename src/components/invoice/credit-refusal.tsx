"use client";

import * as React from "react";
import Link from "next/link";
import { ShieldAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { api } from "@/components/ledger/use-ledger";
import { BOOK_CURRENCY } from "@/components/ledger/ar-posting";
import { fmtMinor } from "@/lib/ledger/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";

/**
 * A credit refusal, on the screens that send without finalising first.
 *
 * The invoice screen finalises through `/api/ledger/credit-control/invoice`,
 * which hands the whole gate back, and draws it there. The other three doors —
 * bulk send on the invoice list, create-and-send in the editor, and the fix-it
 * queue — go straight at the send route, which answers a refusal with the
 * pipeline's sentence and nothing else. So this fetches the gate's own answer
 * to go beside that sentence, and draws it in the same shape the invoice screen
 * draws it in: a verdict, the figures the argument is about, and every ground
 * separately.
 *
 * It is one component and not three because three would drift, and a second
 * shape of a credit refusal is the one somebody screenshots and argues with.
 * The invoice screen still draws its own copy of this panel; the two should be
 * one, and collapsing them is a change to that screen.
 */

/**
 * What the gate answers with.
 *
 * Only the fields drawn here are named. A client type that declares more than
 * it shows invites the next person to trust a field nothing has ever displayed.
 * Every amount is a string of minor units in the book's own currency — the one
 * a credit limit is held in, which is not necessarily the currency the invoice
 * was raised in.
 */
export interface CreditGate {
  decision: "allow" | "review" | "refuse" | "unknown";
  /** Every ground separately, each saying whether it blocks on its own. */
  reasons: { code: string; blocking: boolean; message: string }[];
  currency: string;
  additionalMinor: string;
  exposureMinor: string | null;
  wouldBeMinor: string | null;
  creditLimitMinor: string | null;
  limitSet: boolean;
  limitEffectiveFrom: string | null;
  headroomMinor: string | null;
  overByMinor: string | null;
  caveat: string | null;
}

/** One refused send, as a screen holds it while somebody deals with it. */
export interface CreditRefusal {
  invoiceId: string;
  /** As the document is spelled, so a batch of twenty says which three stopped. */
  number: string;
  customerName: string;
  /** The pipeline's own refusal sentence, which already carries the figures. */
  error: string;
  /** The gate as the read-only check answers it, or null where it could not be read. */
  gate: CreditGate | null;
}

const GATE_TONE = { allow: "success", review: "warning", refuse: "error", unknown: "neutral" } as const;
const GATE_WORD = {
  allow: "Within limit",
  review: "Somebody should look",
  refuse: "Stop",
  unknown: "Not checked",
} as const;

/** Money in the book's currency, in the same shape the ledger screens write it. */
const gateMoney = (v: string | null, currency: string) =>
  v === null ? "—" : `${currency} ${fmtMinor(v, currency, { zero: "zero" })}`;

/**
 * Where this customer stands, asked of the ledger rather than of the refusal.
 *
 * The send route answers a credit refusal with one sentence, so the figures
 * behind it have to be asked for separately. This is the same check the gate
 * ran, read-only, run again a moment later — which is why the sentence stays on
 * screen as the refusal and these are shown beneath it as the standing.
 *
 * A read that fails answers null rather than throwing: the refusal is the news,
 * and replacing it with "the credit check could not be read" would drop the
 * reason the sale stopped in favour of a fault in a second request.
 */
export async function readCreditGate(invoiceId: string): Promise<CreditGate | null> {
  try {
    const body = await api<{ gate?: CreditGate }>(
      `/api/ledger/credit-control/invoice?invoiceId=${encodeURIComponent(invoiceId)}`,
    );
    return body.gate ?? null;
  } catch {
    return null;
  }
}

/** Gather a refused send and everything a person needs to answer it. */
export async function captureCreditRefusal(
  invoice: { id: string; number: string; buyer: { nameEn: string } },
  error: string,
): Promise<CreditRefusal> {
  return {
    invoiceId: invoice.id,
    number: invoice.number || "This draft",
    customerName: invoice.buyer.nameEn || "the customer",
    error,
    gate: await readCreditGate(invoice.id),
  };
}

/**
 * The refusal, drawn.
 *
 * The sentence comes first because it is the answer the send itself gave; the
 * figures and the grounds beneath it are the same check re-read, and they are
 * itemised because "eight hundred over the limit" and "nobody has ever assessed
 * this account" need opposite responses and a single collapsed verdict cannot
 * tell them apart.
 *
 * Every figure is in the book's own currency, which is the currency a credit
 * limit is held in and not necessarily the one this invoice was raised in. The
 * currency code is printed beside each so the two are never confused.
 */
export function CreditRefusalPanel({
  refusal,
  override,
}: {
  refusal: CreditRefusal;
  /** The override controls, offered where a refusal can be answered with a reason. */
  override?: {
    reason: string;
    setReason: (v: string) => void;
    onConfirm: () => void;
    busy: boolean;
  };
}) {
  const gate = refusal.gate;
  const cur = gate?.currency ?? BOOK_CURRENCY;
  /* Figures are shown only where the check actually ran. An unresolved customer
   * or an entity whose books are not open produces no exposure and no limit,
   * and a row of dashes reads like "nil" rather than "not asked". */
  const measured = gate !== null && gate.decision !== "unknown";

  return (
    <div className="space-y-3">
      <p className="text-sm text-destructive">{refusal.error}</p>

      {gate && (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={GATE_TONE[gate.decision]} size="sm">
            {GATE_WORD[gate.decision]}
          </Badge>
        </div>
      )}

      {measured && gate && (
        <dl className="space-y-1.5 text-sm">
          <FigureRow
            label="Credit limit"
            value={gate.limitSet ? gateMoney(gate.creditLimitMinor, cur) : "Never assessed"}
            hint={gate.limitSet && gate.limitEffectiveFrom ? `in force from ${gate.limitEffectiveFrom}` : undefined}
          />
          <FigureRow label="Owed now" value={gateMoney(gate.exposureMinor, cur)} hint="ledger, plus orders taken and not yet billed" />
          <FigureRow label="This document" value={gateMoney(gate.additionalMinor, cur)} />
          <FigureRow label="Would be owed" value={gateMoney(gate.wouldBeMinor, cur)} />
          {gate.overByMinor && gate.overByMinor !== "0" ? (
            <FigureRow label="Over the limit by" value={gateMoney(gate.overByMinor, cur)} tone="bad" />
          ) : (
            <FigureRow label="Left after this" value={gateMoney(gate.headroomMinor, cur)} />
          )}
        </dl>
      )}

      {gate && gate.reasons.length > 0 && (
        <ul className="space-y-2">
          {gate.reasons.map((r) => (
            <li key={r.code} className="text-xs text-muted-foreground">
              <Badge tone={r.blocking ? "error" : "warning"} size="sm" className="me-1.5 align-middle">
                {r.blocking ? "stops it" : "worth knowing"}
              </Badge>
              {r.message}
            </li>
          ))}
        </ul>
      )}

      {gate?.caveat && <p className="text-xs text-muted-foreground">{gate.caveat}</p>}

      {/* Said where the standing could not be read, so nobody reads the absence
          of the figures as an absence of anything to say about the customer. */}
      {!gate && (
        <p className="text-xs text-muted-foreground">
          Where {refusal.customerName} stands could not be read just now, so the sentence above is all this screen
          has. The invoice&rsquo;s own screen asks the same question again.
        </p>
      )}

      {override && (
        <div className="space-y-2 rounded-lg border border-destructive/25 bg-destructive/[0.06] p-3">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-destructive">
            <ShieldAlert className="size-3.5" /> Send anyway
          </p>
          <p className="text-xs text-muted-foreground">
            An override is allowed and is never silent: the reason, the limit, what the customer already carries
            and every ground the check gave all go onto this invoice&rsquo;s timeline. It needs the grant that
            places and releases credit holds, which is deliberately not the grant that raises an invoice — so
            whoever raised this one cannot clear their own refusal.
          </p>
          <textarea
            className="w-full rounded-lg border border-input bg-background p-2 text-sm"
            rows={2}
            value={override.reason}
            onChange={(e) => override.setReason(e.target.value)}
            placeholder="Cash on delivery agreed with the customer"
            aria-label={`Why ${refusal.number} is being sent over a credit refusal`}
          />
          <Button
            size="sm"
            variant="destructive"
            icon={<ShieldAlert />}
            loading={override.busy}
            disabled={!override.reason.trim()}
            onClick={override.onConfirm}
          >
            Override &amp; send
          </Button>
        </div>
      )}
    </div>
  );
}

function FigureRow({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "bad";
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted-foreground">
        {label}
        {hint && <span className="block text-[11px] opacity-80">{hint}</span>}
      </dt>
      <dd className={cn("font-medium tnum", tone === "bad" && "text-destructive")}>{value}</dd>
    </div>
  );
}

/**
 * Every refusal a send produced, in one dialog.
 *
 * A batch of twenty that stopped on three has to say which three and let each
 * be dealt with where the person is standing. Sending the whole batch back as
 * "3 couldn't be sent" would leave them opening twenty invoices to find out
 * which, and a refusal answered on another screen is a refusal most people
 * never answer.
 *
 * Each reason is its own: one sentence covering three customers is not a reason
 * anybody could weigh six months later, and each override lands on its own
 * invoice's timeline.
 */
export function CreditRefusalDialog({
  open,
  refusals,
  title,
  lede,
  busyId,
  onOverride,
  onClose,
}: {
  open: boolean;
  refusals: CreditRefusal[];
  title: string;
  /** What this batch did, said once above the list. */
  lede?: React.ReactNode;
  /** The invoice currently being sent again, if any. */
  busyId: string | null;
  onOverride: (refusal: CreditRefusal, reason: string) => void;
  onClose: () => void;
}) {
  const [reasons, setReasons] = React.useState<Record<string, string>>({});

  /* A reason is somebody's own words about one refusal, so it goes when the
   * dialog does rather than turning up pre-filled against the next batch. */
  React.useEffect(() => {
    if (!open) setReasons({});
  }, [open]);

  return (
    <Modal open={open} onClose={onClose} title={title} size="lg">
      <div className="max-h-[70vh] space-y-4 overflow-y-auto p-5 sm:p-6">
        {lede && <p className="text-sm text-muted-foreground">{lede}</p>}
        {refusals.map((r) => (
          <div key={r.invoiceId} className="rounded-lg border border-border p-3">
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-sm font-medium">
                {r.number} · {r.customerName}
              </p>
              <Link
                href={`/invoices/${r.invoiceId}`}
                className="text-xs text-muted-foreground underline-offset-4 hover:underline"
              >
                Open the invoice
              </Link>
            </div>
            <CreditRefusalPanel
              refusal={r}
              override={{
                reason: reasons[r.invoiceId] ?? "",
                setReason: (v) => setReasons((prev) => ({ ...prev, [r.invoiceId]: v })),
                busy: busyId === r.invoiceId,
                onConfirm: () => onOverride(r, (reasons[r.invoiceId] ?? "").trim()),
              }}
            />
          </div>
        ))}
      </div>
      <div className="flex justify-end gap-2 border-t border-border p-4">
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
    </Modal>
  );
}
