import { prisma } from "@/lib/server/prisma";
import { post, LedgerError, type PostLine } from "./post";
import { assertApproved } from "./approvals";
import type { Invoice, InvoiceLine, TaxProfileCode } from "@/lib/domain/types";

/**
 * The accounts-payable subledger — the buyer side.
 *
 * This half is the one everyone skips, and it is the half the law actually
 * compels: under MD 243/2025 a taxable person must receive and process
 * electronic invoices, not merely issue them. A business that can send but not
 * receive is only half compliant, and it is also the half where the money
 * leaks — a duplicated supplier invoice is a payment made twice.
 *
 * The shape of a purchase entry:
 *
 *   Dr  6xxx  Expense (or 1200 Inventory)   net
 *   Dr  1350  VAT input (recoverable)       the tax you can reclaim
 *     Cr  2000  Trade payables                gross (what you owe)
 *
 * Reverse charge is different, and getting it wrong is the commonest UAE VAT
 * error. On an imported service the supplier charges no VAT; the buyer accounts
 * for both sides itself, so the same amount is booked as output tax *and* as
 * recoverable input tax. It is cash-neutral when fully recoverable, and it must
 * still appear on both boxes of the return — omitting it is an understatement
 * of output tax even though nothing was ever paid across.
 */

/** Where a purchase lands, absent a supplier- or product-level override. */
const EXPENSE_BY_PROFILE: Record<TaxProfileCode, string> = {
  STANDARD_5: "6900",
  ZERO_EXPORT: "6900",
  ZERO_OTHER: "6900",
  EXEMPT: "6900",
  OUT_OF_SCOPE: "6900",
  REVERSE_CHARGE: "6250",   // typically imported professional services
  DESIGNATED_ZONE: "6900",
  MARGIN_SCHEME: "6900",
};

const AP_CONTROL = "2000";
const VAT_INPUT = "1350";
const VAT_OUTPUT = "2100";
const INVENTORY = "1200";
const FX_GAIN = "4950";
const FX_LOSS = "6800";

function minor(v: number | undefined, what: string): bigint {
  const n = v ?? 0;
  if (!Number.isInteger(n)) throw new LedgerError(`${what} must be in whole minor units, got ${n}.`);
  return BigInt(n);
}

/** Reverse charge means the buyer self-accounts; no VAT was on the supplier's bill. */
const isReverseCharge = (l: InvoiceLine) => l.taxProfileCode === "REVERSE_CHARGE";

function expenseByAccount(lines: InvoiceLine[], accountFor?: (l: InvoiceLine) => string | undefined) {
  const out = new Map<string, { net: bigint; taxCode: TaxProfileCode }>();
  for (const l of lines) {
    const account = accountFor?.(l) ?? EXPENSE_BY_PROFILE[l.taxProfileCode] ?? "6900";
    const net = minor(l.lineNetMinor, `Line ${l.lineNo} net`);
    const prev = out.get(account);
    // A caller can code two differently-taxed lines to one account. The first
    // treatment wins the tag, and the reverse-charge total is computed from the
    // document rather than from these buckets, so the return stays right.
    out.set(account, prev ? { net: prev.net + net, taxCode: prev.taxCode } : { net, taxCode: l.taxProfileCode });
  }
  return out;
}

export interface PostBillResult {
  entryId: string;
  reference: string;
  alreadyPosted: boolean;
  /** Self-accounted VAT on this bill, if any — it belongs on both return boxes. */
  reverseChargeMinor: string;
}

/**
 * Post a supplier bill or supplier credit note.
 *
 * `accountFor` lets a caller route a line to inventory or a specific expense
 * account (from a product record, a supplier default, or a coding rule). The
 * default routes everything to other operating expenses, which is honest: a
 * bill nobody has coded is not evidence about which cost centre it belongs to.
 */
export async function postBill(opts: {
  orgId: string;
  bill: Invoice;
  /** Route a line to its real account — inventory, or a specific expense. */
  accountFor?: (line: InvoiceLine) => string | undefined;
  actorId?: string;
  actorType?: "HUMAN" | "RULE" | "MODEL" | "AGENT" | "INTEGRATION";
}): Promise<PostBillResult> {
  const { bill, orgId } = opts;

  if (bill.direction !== "INBOUND") {
    throw new LedgerError("Only a purchase invoice posts through the payables subledger.");
  }

  const externalKey = `bill:${bill.id}`;
  const existing = await prisma.journalEntry.findFirst({
    where: { orgId, externalKey },
    select: { id: true, series: true, number: true },
  });
  if (existing) {
    return {
      entryId: existing.id, reference: `${existing.series}-${existing.number}`,
      alreadyPosted: true, reverseChargeMinor: "0",
    };
  }

  const isCredit = bill.docType === "TAX_CREDIT_NOTE";
  const sign = isCredit ? -1n : 1n;

  const gross = minor(bill.totals.payableMinor, "Bill total") * sign;
  // Split the tax: what the supplier charged (reclaimable input) against what
  // we have to self-account for (both sides, no cash).
  const chargedVat =
    minor(bill.lines.filter((l) => !isReverseCharge(l)).reduce((a, l) => a + (l.lineVatMinor ?? 0), 0), "VAT") * sign;
  const reverseChargeNet =
    minor(bill.lines.filter(isReverseCharge).reduce((a, l) => a + l.lineNetMinor, 0), "Reverse-charge net") * sign;

  const expenses = expenseByAccount(bill.lines, opts.accountFor);
  const netTotal = [...expenses.values()].reduce((a, e) => a + e.net, 0n) * sign;

  if (netTotal + chargedVat !== gross) {
    throw new LedgerError(
      `Bill ${bill.number} does not add up: lines total ${netTotal + chargedVat} but the payable amount is ${gross}. ` +
        `Check the document before posting it.`,
    );
  }

  const currency = bill.currency || "AED";
  const fxRate = currency === "AED" ? undefined : Number(bill.fx?.rateToAED ?? 0);
  if (fxRate !== undefined && !(fxRate > 0)) {
    throw new LedgerError(
      `Bill ${bill.number} is in ${currency} but carries no exchange rate to AED. ` +
        `Set the rate before posting it.`,
    );
  }
  const fx = fxRate === undefined ? {} : { currency, fxRate };

  const lines: PostLine[] = [];
  for (const [account, e] of expenses) {
    const amount = e.net * sign;
    if (amount === 0n) continue;
    lines.push({
      account, ...(amount > 0n ? { debit: amount } : { credit: -amount }), ...fx,
      taxCode: e.taxCode,
    });
  }

  if (chargedVat !== 0n) {
    lines.push({
      account: VAT_INPUT,
      ...(chargedVat > 0n ? { debit: chargedVat } : { credit: -chargedVat }),
      ...fx,
      memo: "Recoverable input VAT",
      taxCode: "INPUT_VAT",
    });
  }

  lines.push({
    account: AP_CONTROL,
    ...(gross > 0n ? { credit: gross } : { debit: -gross }),
    ...fx,
    memo: `${bill.seller?.nameEn ?? "Supplier"} — ${bill.number}`,
  });

  // Reverse charge: both sides at the standard rate, netting to nothing in
  // cash but appearing on both boxes of the VAT return. Booked in the
  // functional currency because it is a tax computation, not a supplier balance.
  const rcVat = (reverseChargeNet * 5n) / 100n;
  if (rcVat !== 0n) {
    lines.push({
      account: VAT_OUTPUT,
      ...(rcVat > 0n ? { credit: rcVat } : { debit: -rcVat }),
      memo: "Reverse charge — output side",
      taxCode: "RC_OUTPUT_VAT",
    });
    lines.push({
      account: VAT_INPUT,
      ...(rcVat > 0n ? { debit: rcVat } : { credit: -rcVat }),
      memo: "Reverse charge — recoverable side",
      taxCode: "RC_INPUT_VAT",
    });
  }

  // The approval rules the business actually wrote down, enforced. Everything
  // above this line is arithmetic and validation — nothing has been written —
  // so a bill that fails here leaves no trace, and the guard cannot fire after
  // a partial write. A bill that was already posted returned at the top of the
  // function long before this, which is what stops a rule introduced after the
  // fact from turning a harmless retry into a refusal.
  //
  // It is called on every bill, not only the large ones. Where no rule covers
  // the amount assertApproved returns quietly, and that is the whole point: a
  // guard somebody has to remember to call is a guard that gets forgotten on
  // the one document it was written for.
  //
  // THE AMOUNT IS THE GROSS PAYABLE, not the net and not the VAT. "Bills over
  // fifty thousand need two signatures" is a sentence about what the business
  // will have to pay the supplier, which is the figure printed on the bottom of
  // the supplier's document and the figure credited to payables below. Testing
  // the net instead would let a 52,500 bill through a 50,000 rule on the
  // technicality that 50,000 of it was net and the rest was tax.
  //
  // It is signed, so a supplier credit note arrives here negative. That is
  // deliberate — the rules rank on size rather than sign, because a 500,000
  // credit moves exactly as much money as a 500,000 bill — but it does mean an
  // approval recorded against a credit note has to carry the same negative
  // figure, or it is an approval of a document that does not exist.
  //
  // The currency is the bill's own, and it is passed so the refusal quotes the
  // amount in the unit the document is in rather than silently calling euros
  // dirhams. KNOWN LIMITATION, said out loud rather than papered over: the
  // thresholds are stored in AED, so a foreign-currency bill is measured
  // against a dirham limit at its face value, and a EUR 20,000 bill therefore
  // reads as 20,000 against a 50,000 rule when it is nearer 80,000 of them.
  // Converting on this one path would not fix it and would break something
  // that works — the approvals screen records a decision at the document's face
  // value, so a converted figure here would make every foreign bill look
  // approved at the wrong amount and nothing would post. The fix belongs in
  // approvals.ts, which has to learn what currency a threshold is in.
  await assertApproved({
    orgId,
    entityId: bill.entityId,
    subjectType: "BILL",
    subjectId: bill.id,
    amountMinor: gross,
    reference: bill.number,
    currency,
  });

  const entry = await post({
    orgId,
    entityId: bill.entityId,
    entryDate: bill.issueDate,
    // The supplier's terms, carried onto the entry so the payables ageing can
    // tell what is actually late from what is merely not new.
    dueDate: bill.dueDate ?? null,
    memo: `${isCredit ? "Supplier credit" : "Bill"} ${bill.number} — ${bill.seller?.nameEn ?? "supplier"}`,
    source: "bill",
    sourceType: bill.docType,
    sourceId: bill.id,
    externalKey,
    actorType: opts.actorType ?? "HUMAN",
    actorId: opts.actorId,
    series: "PI",
    lines,
  });

  return {
    entryId: entry.id, reference: `${entry.series}-${entry.number}`,
    alreadyPosted: false, reverseChargeMinor: rcVat.toString(),
  };
}

/**
 * Pay a supplier.
 *
 *   Dr  2000  Trade payables    what we no longer owe
 *     Cr  1010  Bank              what left the account
 */
export async function postSupplierPayment(opts: {
  orgId: string;
  entityId: string;
  billId: string;
  billNumber: string;
  paymentId: string;
  paidOn: Date | string;
  /** What actually left the bank, in the functional currency. */
  bankAmountMinor: number | bigint;
  /** What the payable carried this settlement at, in the functional currency. */
  clearedAmountMinor?: number | bigint;
  bankAccount?: string;
  actorId?: string;
  actorType?: "HUMAN" | "RULE" | "MODEL" | "AGENT" | "INTEGRATION";
}): Promise<{ entryId: string; reference: string; alreadyPosted: boolean }> {
  const externalKey = `supplier-payment:${opts.paymentId}`;
  const existing = await prisma.journalEntry.findFirst({
    where: { orgId: opts.orgId, externalKey },
    select: { id: true, series: true, number: true },
  });
  if (existing) return { entryId: existing.id, reference: `${existing.series}-${existing.number}`, alreadyPosted: true };

  const bank = BigInt(opts.bankAmountMinor);
  const cleared = opts.clearedAmountMinor === undefined ? bank : BigInt(opts.clearedAmountMinor);
  if (bank <= 0n) throw new LedgerError("A supplier payment has to be a positive amount.");

  // What leaves the bank is what a payment approval limit is about, so that is
  // the figure tested — not `cleared`, which is what the payable happened to be
  // carried at. The two differ only by a realised exchange difference, and a
  // rate movement is not a reason to need one more or one fewer signature on
  // the same payment. Both are already in the functional currency, so unlike a
  // bill there is no unit mismatch with the threshold here.
  //
  // Placed after the idempotency check above, so re-running a payment that has
  // already posted still returns the original entry rather than being refused
  // by a rule written since — a retry is not a second payment, and refusing it
  // would leave a caller believing the money never moved.
  await assertApproved({
    orgId: opts.orgId,
    entityId: opts.entityId,
    subjectType: "PAYMENT",
    subjectId: opts.paymentId,
    amountMinor: bank,
    // The bill number is what every memo this function writes names the payment
    // by, so it is what somebody reading the refusal will look for.
    reference: opts.billNumber,
  });

  const lines: PostLine[] = [
    { account: AP_CONTROL, debit: cleared, memo: `Settles ${opts.billNumber}` },
    { account: opts.bankAccount ?? "1010", credit: bank, memo: `Payment for ${opts.billNumber}` },
  ];

  // Paying less than the payable carried is a gain; paying more is a loss.
  const diff = cleared - bank;
  if (diff > 0n) lines.push({ account: FX_GAIN, credit: diff, memo: "Realised exchange difference" });
  if (diff < 0n) lines.push({ account: FX_LOSS, debit: -diff, memo: "Realised exchange difference" });

  const entry = await post({
    orgId: opts.orgId,
    entityId: opts.entityId,
    entryDate: opts.paidOn,
    memo: `Payment — ${opts.billNumber}`,
    source: "payment",
    sourceType: "SUPPLIER_PAYMENT",
    sourceId: opts.paymentId,
    settlesId: opts.billId,
    externalKey,
    actorType: opts.actorType ?? "INTEGRATION",
    actorId: opts.actorId,
    series: "CP",
    lines,
  });

  return { entryId: entry.id, reference: `${entry.series}-${entry.number}`, alreadyPosted: false };
}

/** Payables ageing — the same open-item netting as receivables, other way up. */
/** One document, netted down to what is still outstanding on it. */
export interface OpenItem {
  sourceId: string;
  memo: string;
  /**
   * The journal reference of the entry that opened the item — series and
   * number, the way it is quoted everywhere else. The receivables ageing
   * carries the same field for the same reason: a screen or a dunning letter
   * that names an open item has to be able to say which journal it came from,
   * and the netting loop already holds the entry that opened it.
   */
  reference: string;
  /** The day the document was raised. */
  date: string;
  /** The day it falls due, where the document carried terms. */
  dueDate: string | null;
  outstandingMinor: string;
  /** Days since it was raised — what the ageing bands are measured on. */
  daysOld: number;
  /** Days past its own due date; nil where none is known or it is not yet due. */
  daysOverdue: number;
  /**
   * Days until it falls due — what the maturity bands are measured on. Negative
   * where it is already past due, and nil where the document carried no terms,
   * which is a different fact from "due today" and is kept apart from it.
   */
  daysToMaturity: number | null;
}

/**
 * The remaining contractual maturity of what is owed — IFRS 7.39(a).
 *
 * A SEPARATE REPORT FROM THE AGEING ABOVE, AND THE DISTINCTION IS THE POINT.
 * The ageing buckets a bill by how long ago it was raised, which is the right
 * question for credit control: a supplier whose invoices sit unpaid for four
 * months is a relationship in trouble whatever the terms said. It is the wrong
 * question for liquidity, and IFRS 7.39 asks the liquidity one. A bill raised
 * sixty days ago on ninety-day terms is not overdue; it is not yet due, and a
 * maturity table cut on the document date reports the entity's short-term
 * obligations exactly backwards — the reader sees money that must be found now
 * when in fact it need not be found for another month.
 *
 * The due date has been captured on every entry since the ageing learned to
 * tell "old" from "overdue"; until now nothing read it for this.
 */
export interface MaturityBand {
  key: string;
  label: string;
  amountMinor: string;
}

export interface PayablesMaturity {
  asOf: string;
  bands: MaturityBand[];
  totalMinor: string;
  /** Of the total, what is already past its due date — the first band, restated. */
  pastDueMinor: string;
  /**
   * What no maturity can be stated for, because the document carried no terms.
   *
   * It is a band of its own rather than folded into the earliest one. IFRS
   * 7.B11C would put an amount repayable on demand in the earliest band, but a
   * bill with no terms recorded is not evidence that it is repayable on demand
   * — it is evidence that nobody keyed the terms. Putting it in the first band
   * would be this report inventing a fact about the supplier's contract.
   */
  undatedMinor: string;
  undatedItems: number;
}

/** The bands, in the order a maturity table reads. */
const MATURITY_BANDS: { key: string; label: string }[] = [
  { key: "past_due", label: "Already past due" },
  { key: "within_30", label: "Due within 30 days" },
  { key: "d31_60", label: "Due in 31 to 60 days" },
  { key: "d61_90", label: "Due in 61 to 90 days" },
  { key: "over_90", label: "Due in more than 90 days" },
  { key: "undated", label: "No payment terms recorded" },
];

/** Whole days, so a report run at teatime says the same as one run at dawn. */
function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / 86_400_000);
}

export async function payablesAgeing(opts: { orgId: string; entityId: string; asOf?: Date }) {
  const asOf = opts.asOf ?? new Date();
  const account = await prisma.account.findFirst({
    where: { orgId: opts.orgId, entityId: opts.entityId, code: AP_CONTROL },
  });
  if (!account) throw new LedgerError("The payables control account does not exist for this entity.");

  const lines = await prisma.journalLine.findMany({
    where: {
      accountId: account.id,
      entry: { orgId: opts.orgId, status: { in: ["posted", "reversed"] }, entryDate: { lte: asOf } },
    },
    include: {
      entry: {
        select: {
          entryDate: true, dueDate: true, sourceId: true, settlesId: true,
          sourceType: true, memo: true, source: true, series: true, number: true,
        },
      },
    },
    orderBy: { entry: { entryDate: "asc" } },
  });

  const byDoc = new Map<
    string,
    { memo: string; reference: string; date: Date; due: Date | null; outstanding: bigint; opened: boolean }
  >();
  for (const l of lines) {
    // Line-level settlement first: one batch payment entry discharges several
    // bills, and the entry-level column can only name one of them.
    const key = l.settlesId ?? l.entry.settlesId ?? l.entry.sourceId ?? l.id;
    const opensItem = l.entry.source === "bill";
    const prev = byDoc.get(key);
    if (prev) {
      prev.outstanding += l.functionalAmountMinor;
      if (opensItem && !prev.opened) {
        prev.memo = l.entry.memo ?? prev.memo;
        prev.reference = `${l.entry.series}-${l.entry.number}`;
        prev.date = l.entry.entryDate;
        prev.due = l.entry.dueDate;
        prev.opened = true;
      }
    } else {
      byDoc.set(key, {
        memo: l.entry.memo ?? "",
        reference: `${l.entry.series}-${l.entry.number}`,
        date: l.entry.entryDate,
        due: l.entry.dueDate,
        outstanding: l.functionalAmountMinor,
        opened: opensItem,
      });
    }
  }

  // The keys name the band they hold. They used to be d30/d60/d90/d90plus,
  // which read as though d90 were "90 days and over" when it is the 91 to
  // 120 band — a name that quietly understates the oldest debt to anybody
  // reading the figures rather than the code that cut them.
  const buckets = { current: 0n, d31_60: 0n, d61_90: 0n, d91_120: 0n, over120: 0n };
  // The maturity ladder, keyed as MATURITY_BANDS names it. It is built in the
  // same pass as the ageing and from the same netted documents, so the two
  // tables can never be cut from different sets of open items.
  const maturity: Record<string, bigint> = {
    past_due: 0n, within_30: 0n, d31_60: 0n, d61_90: 0n, over_90: 0n, undated: 0n,
  };
  let undatedItems = 0;
  const open: OpenItem[] = [];
  let overdue = 0n;
  for (const [sourceId, row] of byDoc) {
    if (row.outstanding === 0n) continue;
    const days = daysBetween(row.date, asOf);
    const bucket = days <= 30 ? "current" : days <= 60 ? "d31_60" : days <= 90 ? "d61_90" : days <= 120 ? "d91_120" : "over120";
    // Payables sit on the credit side, so the ledger holds them negative.
    // The report shows what is owed as a positive figure.
    const owed = -row.outstanding;
    buckets[bucket] += owed;
    // Overdue is a different question from old, and only the due date answers
    // it. The bands stay measured from the document date, so a report that has
    // always meant "age" keeps meaning it; what is added is the fact that used
    // to be missing.
    const daysOverdue = row.due ? Math.max(0, daysBetween(row.due, asOf)) : 0;
    if (daysOverdue > 0) overdue += owed;

    // The maturity ladder is measured forwards from the reporting date to the
    // day the supplier may demand the money, which is the only measure that
    // answers "what must this business find, and by when".
    const daysToMaturity = row.due ? daysBetween(asOf, row.due) : null;
    const rung =
      daysToMaturity === null ? "undated"
      : daysToMaturity < 0 ? "past_due"
      : daysToMaturity <= 30 ? "within_30"
      : daysToMaturity <= 60 ? "d31_60"
      : daysToMaturity <= 90 ? "d61_90"
      : "over_90";
    maturity[rung] += owed;
    if (daysToMaturity === null) undatedItems += 1;

    open.push({
      sourceId, memo: row.memo, reference: row.reference,
      date: row.date.toISOString().slice(0, 10),
      dueDate: row.due ? row.due.toISOString().slice(0, 10) : null,
      outstandingMinor: owed.toString(),
      daysOld: days, daysOverdue, daysToMaturity,
    });
  }

  open.sort((a, b) => b.daysOld - a.daysOld);
  return {
    asOf: asOf.toISOString().slice(0, 10),
    buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.toString()])),
    totalMinor: Object.values(buckets).reduce((a, b) => a + b, 0n).toString(),
    /** Of the total, what is past its own due date. Nil where none is known. */
    overdueMinor: overdue.toString(),
    /** IFRS 7.39(a) — the same money, laid out by when it has to be found. */
    maturity: {
      asOf: asOf.toISOString().slice(0, 10),
      bands: MATURITY_BANDS.map((b) => ({ key: b.key, label: b.label, amountMinor: maturity[b.key].toString() })),
      totalMinor: Object.values(maturity).reduce((a, b) => a + b, 0n).toString(),
      pastDueMinor: maturity.past_due.toString(),
      undatedMinor: maturity.undated.toString(),
      undatedItems,
    } satisfies PayablesMaturity,
    open,
  };
}

export { INVENTORY as INVENTORY_ACCOUNT };
