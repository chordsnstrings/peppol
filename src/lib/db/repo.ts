"use client";

import { id, todayISO, addDays } from "@/lib/utils";
import { computeCompliance, validateInvoice } from "@/lib/domain/validation";
import { computeTotals, deriveDocType, recomputeLines } from "@/lib/domain/tax";
import { derivePeppolId } from "@/lib/domain/peppol";
import type {
  AppNotification,
  Customer,
  Entity,
  Invoice,
  InvoiceEvent,
  InvoiceLine,
  Product,
  RecurringCadence,
  RecurringTemplate,
} from "@/lib/domain/types";
import { getById, put, remove, touch } from "./database";

/* ---------------- Entity ---------------- */
/* Organizations are created server-side at registration (see /api/auth/register). */

export interface EntityInput {
  legalNameEn: string;
  legalNameAr?: string;
  tradeLicenseNo?: string;
  trn?: string;
  tin?: string;
  vatRegistered: boolean;
  taxGroup?: boolean;
  emirate?: string;
  street?: string;
  poBox?: string;
  email?: string;
  phone?: string;
  defaultCurrency?: string;
}

export async function createEntity(orgId: string, input: EntityInput): Promise<Entity> {
  const now = new Date().toISOString();
  const taxId = input.vatRegistered ? input.trn : input.tin;
  const entity: Entity = {
    id: id("ent"),
    orgId,
    legalNameEn: input.legalNameEn,
    legalNameAr: input.legalNameAr,
    tradeLicenseNo: input.tradeLicenseNo,
    trn: input.trn,
    tin: input.tin,
    peppolParticipantId: derivePeppolId(taxId),
    vatRegistered: input.vatRegistered,
    taxGroup: input.taxGroup ?? false,
    address: {
      street: input.street,
      emirate: input.emirate,
      poBox: input.poBox,
      country: "AE",
    },
    email: input.email,
    phone: input.phone,
    defaultCurrency: input.defaultCurrency ?? "AED",
    einvoicingStatus: "SANDBOX",
    emaratLinked: false,
    numberingPrefix: "INV-",
    numberingSeq: 0,
    activationChecklist: {
      detailsComplete: Boolean(input.legalNameEn && taxId),
      sandboxTestSent: false,
      emaratConfirmed: false,
      agreementAccepted: false,
    },
    createdAt: now,
    updatedAt: now,
  };
  await put("entities", entity);
  return entity;
}

export async function saveEntity(entity: Entity): Promise<Entity> {
  const next = { ...entity, updatedAt: new Date().toISOString() };
  await put("entities", next);
  return next;
}

/* ---------------- Numbering ---------------- */

export async function nextInvoiceNumber(entity: Entity): Promise<{ number: string; seq: number }> {
  const seq = entity.numberingSeq + 1;
  const year = new Date().getFullYear();
  const padded = String(seq).padStart(5, "0");
  const number = `${entity.numberingPrefix}${year}-${padded}`;
  return { number, seq };
}

/* ---------------- Customers & products ---------------- */

export async function saveCustomer(c: Customer): Promise<Customer> {
  const next = { ...c, updatedAt: new Date().toISOString() };
  await put("customers", next);
  return next;
}

export async function saveProduct(p: Product): Promise<Product> {
  const next = { ...p, updatedAt: new Date().toISOString() };
  await put("products", next);
  return next;
}

/* ---------------- Invoice lifecycle ---------------- */

/** Build an in-memory draft (not persisted) with sensible defaults. */
export function makeDraft(entity: Entity, opts: { direction?: "OUTBOUND"; number?: string } = {}): Invoice {
  const now = new Date().toISOString();
  const supply = todayISO();
  return {
    id: id("inv"),
    orgId: entity.orgId,
    entityId: entity.id,
    direction: opts.direction ?? "OUTBOUND",
    docType: "TAX_INVOICE",
    number: opts.number ?? "",
    issueDate: todayISO(),
    supplyDate: supply,
    dueDate: addDays(supply, 30),
    currency: entity.defaultCurrency,
    buyer: { nameEn: "" },
    seller: {
      nameEn: entity.legalNameEn,
      nameAr: entity.legalNameAr,
      trn: entity.trn,
      tin: entity.tin,
      peppolId: entity.peppolParticipantId,
      address: entity.address,
      email: entity.email,
      phone: entity.phone,
    },
    lines: [],
    totals: {
      taxExclusiveMinor: 0,
      vatMinor: 0,
      taxInclusiveMinor: 0,
      payableMinor: 0,
      perCategory: [],
    },
    lifecycleStatus: "DRAFT",
    exchangeStatus: "NOT_SENT",
    reportingStatusC2: "NOT_REPORTED",
    source: "EDITOR",
    compliance: computeCompliance(supply),
    createdAt: now,
    updatedAt: now,
  };
}

/** Recompute derived fields (lines, totals, doc type, compliance) — determinism. */
export function recalc(inv: Invoice): Invoice {
  const lines: InvoiceLine[] = recomputeLines(inv.lines);
  // With the currency and the rate, because this is the whole invoice and both
  // are on it. Article 59(1)(k) of the Executive Regulation wants the tax stated
  // in AED on a foreign-currency document, and `computeTotals` records that
  // figure only for a caller that hands it the two things it takes to work out —
  // so totalling without them persisted an invoice whose stored totals said
  // nothing about the conversion the document has to print.
  const totals = computeTotals(lines, { currency: inv.currency, fx: inv.fx });
  // Credit notes and proformas are explicit user choices — never re-derived.
  const pinned = inv.docType === "TAX_CREDIT_NOTE" || inv.docType === "PROFORMA";
  const docType = pinned ? inv.docType : deriveDocType(lines);
  return {
    ...inv,
    lines,
    totals,
    docType,
    compliance: computeCompliance(inv.supplyDate),
    updatedAt: new Date().toISOString(),
  };
}

/** Build a credit note that references a source invoice (§8.2.2 correction path). */
export function makeCreditNote(entity: Entity, source: Invoice): Invoice {
  const draft = makeDraft(entity);
  draft.docType = "TAX_CREDIT_NOTE";
  draft.buyer = source.buyer;
  draft.customerId = source.customerId;
  draft.currency = source.currency;
  draft.fx = source.fx;
  draft.lines = source.lines.map((l) => ({ ...l, id: id("ln") }));
  draft.precedingInvoices = [
    { number: source.number, issueDate: source.issueDate, invoiceId: source.id },
  ];
  draft.creditReason = "PRICE";
  draft.notes = `Credit note for ${source.number}`;
  return recalc(draft);
}

/** Build a proforma draft — a quote/pre-invoice that is never transmitted to the FTA. */
export function makeProformaDraft(entity: Entity): Invoice {
  const draft = makeDraft(entity);
  draft.docType = "PROFORMA";
  draft.notes = "Proforma — not a tax invoice. Convert once the customer commits.";
  return recalc(draft);
}

/** Convert a proforma into a fresh tax-invoice draft (buyer + lines carried over). */
export function convertProformaToInvoice(entity: Entity, source: Invoice): Invoice {
  const draft = makeDraft(entity);
  draft.docType = "TAX_INVOICE";
  draft.buyer = source.buyer;
  draft.customerId = source.customerId;
  draft.currency = source.currency;
  draft.fx = source.fx;
  draft.lines = source.lines.map((l) => ({ ...l, id: id("ln") }));
  draft.notes = source.notes?.startsWith("Proforma") ? undefined : source.notes;
  return recalc(draft);
}

/** Clone a failed/rejected invoice into a fresh corrected draft. */
export function makeCorrectedCopy(entity: Entity, source: Invoice): Invoice {
  const draft = makeDraft(entity);
  draft.buyer = source.buyer;
  draft.customerId = source.customerId;
  draft.currency = source.currency;
  draft.fx = source.fx;
  draft.lines = source.lines.map((l) => ({ ...l, id: id("ln") }));
  draft.notes = source.notes;
  return recalc(draft);
}

export async function persistInvoice(inv: Invoice): Promise<Invoice> {
  const next = recalc(inv);
  const existing = await getById("invoices", next.id);
  await put("invoices", next);
  if (!existing) {
    await addEvent(next.id, "created", `Draft ${next.number || "invoice"} created`, "user", "neutral");
  }
  return next;
}

export async function deleteInvoice(invId: string): Promise<void> {
  await remove("invoices", invId);
}

/* ---------------- Recurring templates ---------------- */

export async function saveTemplate(t: RecurringTemplate): Promise<RecurringTemplate> {
  const next = { ...t, updatedAt: new Date().toISOString() };
  await put("recurring", next);
  return next;
}

export async function deleteTemplate(id: string): Promise<void> {
  await remove("recurring", id);
}

/** Seed a recurring template from an existing invoice's buyer + lines. */
export function makeTemplateFromInvoice(
  entity: Entity,
  inv: Invoice,
  opts: { name: string; cadence: RecurringCadence; nextRunDate: string; autoSend?: boolean },
): RecurringTemplate {
  const now = new Date().toISOString();
  return {
    id: id("rec"),
    orgId: entity.orgId,
    entityId: entity.id,
    name: opts.name,
    customerId: inv.customerId,
    buyer: inv.buyer,
    currency: inv.currency,
    lines: inv.lines.map((l) => ({ ...l })),
    notes: inv.notes,
    cadence: opts.cadence,
    nextRunDate: opts.nextRunDate,
    autoSend: opts.autoSend ?? false,
    active: true,
    generatedCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

/** Generate a fresh draft invoice from a template, consuming an invoice number. */
export async function makeInvoiceFromTemplate(entity: Entity, t: RecurringTemplate): Promise<Invoice> {
  const { number, seq } = await nextInvoiceNumber(entity);
  await saveEntity({ ...entity, numberingSeq: seq });
  const draft = makeDraft(entity, { number });
  const inv: Invoice = {
    ...draft,
    currency: t.currency,
    customerId: t.customerId,
    buyer: t.buyer,
    lines: t.lines.map((l) => ({ ...l, id: id("line") })),
    notes: t.notes,
    source: "API",
  };
  return persistInvoice(inv);
}

export async function addEvent(
  invoiceId: string,
  type: string,
  detail: string,
  actor: string,
  tone: InvoiceEvent["tone"] = "neutral",
): Promise<void> {
  const ev: InvoiceEvent = {
    id: id("ev"),
    invoiceId,
    type,
    detail,
    actor,
    at: new Date().toISOString(),
    tone,
  };
  await put("invoiceEvents", ev);
}

export async function markReady(inv: Invoice): Promise<Invoice> {
  const next = recalc({ ...inv, lifecycleStatus: "READY", lockedAt: new Date().toISOString() });
  await put("invoices", next);
  await addEvent(next.id, "ready", "Marked ready to send", "user", "neutral");
  return next;
}

/** What the caller knows that the send route cannot work out for itself. */
export interface SendOptions {
  /**
   * Send over a credit refusal, on a reason that goes onto the invoice's
   * timeline. The route checks the grant against the entity before it takes it,
   * so this is a request rather than a decision — a screen that offers the box
   * is not asserting that the person filling it in may use it.
   */
  creditOverrideReason?: string;
}

/**
 * Whether a refused send was refused on credit.
 *
 * A credit refusal is the one refusal a person answers with a reason rather
 * than a correction: nothing in the document is wrong, and the way past it is
 * somebody's name against the grant that releases credit holds. 409 is the
 * gate's own refusal; 403 is an override that was tendered and did not hold,
 * and the pipeline sends the credit grounds back with it rather than replacing
 * them with an access refusal. Nothing else on that route answers with either.
 */
export function refusedOnCredit(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  return status === 409 || status === 403;
}

/**
 * Send an invoice through the real server-side pipeline: it validates, generates
 * the PINT AE UBL + Tax Data Document, submits the exchange leg (buyer's ASP) and
 * the reporting leg (TDD to the FTA) via the active gateway (mock or Taxilla),
 * records the transmission, and applies the returned MLS. The mock gateway
 * completes synchronously (sandbox); a live gateway leaves the invoice SENT until
 * its webhook confirms delivery + reporting.
 *
 * Sending a draft finalises it, which is where the customer's credit limit is
 * checked — so a send can come back refused on credit, and `creditOverrideReason`
 * is how the three screens that send from here (bulk send on the list,
 * create-and-send, the fix-it queue) carry somebody's answer to that refusal.
 * This used to post no body at all, which left those three with a refusal whose
 * only way forward was a different screen.
 *
 * The status travels on the thrown error because it is the only thing that
 * separates a credit refusal, which a person may answer, from a document fault,
 * which they have to correct. `refusedOnCredit` reads it, and the gate the
 * route echoed travels with it so the screen can itemise the refusal without
 * asking a second question about it.
 */
export async function sendInvoice(inv: Invoice, _entity: Entity, opts: SendOptions = {}): Promise<Invoice> {
  // Fast client-side check so blocking issues surface without a round-trip.
  const result = validateInvoice(inv);
  if (!result.canSend) {
    throw Object.assign(new Error("Invoice has blocking errors"), { issues: result.issues });
  }
  const reason = opts.creditOverrideReason?.trim();
  const res = await fetch(`/api/invoices/${inv.id}/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(reason ? { creditOverrideReason: reason } : {}),
  });
  if (res.status === 422) {
    const body = (await res.json().catch(() => ({}))) as { issues?: unknown };
    throw Object.assign(new Error("Invoice has blocking errors"), { issues: body.issues, status: 422 });
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; gate?: unknown };
    /* The gate travels with the refusal. The route reads it in the request
     * that refused, so a screen draws the limit, the exposure and every ground
     * without going back for them — and without the figures on screen coming
     * from a read a whole round trip later than the sentence above them.
     *
     * It is passed through as `unknown` because this module knows nothing about
     * how a gate is drawn and has no business declaring its shape;
     * `credit-refusal.tsx` owns that and reads it off the error. Null where the
     * route sent none, which is every refusal that is not about credit. */
    throw Object.assign(new Error(body.error ?? "Send failed"), {
      status: res.status,
      gate: body.gate ?? null,
    });
  }
  const { invoice } = (await res.json()) as { invoice: Invoice };
  touch("invoices");
  touch("invoiceEvents");
  touch("notifications");
  return invoice;
}

export async function cancelInvoice(inv: Invoice): Promise<Invoice> {
  const next = { ...inv, lifecycleStatus: "CANCELLED" as const, updatedAt: new Date().toISOString() };
  await put("invoices", next);
  await addEvent(next.id, "cancelled", "Draft cancelled", "user", "neutral");
  return next;
}

/* ---------------- Notifications ---------------- */

export async function notify(
  orgId: string,
  n: Omit<AppNotification, "id" | "orgId" | "createdAt" | "readAt">,
): Promise<void> {
  const notification: AppNotification = {
    id: id("ntf"),
    orgId,
    createdAt: new Date().toISOString(),
    ...n,
  };
  await put("notifications", notification);
}
