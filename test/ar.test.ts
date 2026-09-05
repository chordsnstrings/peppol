import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { outstandingMinor, isReceivable, paymentState, arSummary } from "@/lib/domain/ar";
import { invoice } from "./helpers";

/**
 * Who is signed in for the route calls at the foot of this file. Hoisted
 * because `vi.mock` is, and read on every call rather than captured, so a test
 * can change seats between two requests.
 */
const seat = vi.hoisted(() => ({ orgId: "", userId: "" }));

vi.mock("@/lib/server/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/session")>();
  return { ...actual, requireSession: async () => ({ orgId: seat.orgId, userId: seat.userId }) };
});

/**
 * The store route's session, not just the person in it: `requireWritableSession`
 * reads the impersonation cookie, and `cookies()` outside a request throws.
 * `isOrgWritable`, which the send pipeline calls, is left as the real one.
 */
vi.mock("@/lib/server/org-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/org-status")>();
  return { ...actual, requireWritableSession: async () => ({ orgId: seat.orgId, userId: seat.userId }) };
});

import { POST as storePost } from "@/app/api/store/[store]/route";
import { POST as sessionSend } from "@/app/api/invoices/[id]/send/route";
import { POST as apiSend } from "@/app/api/v1/invoices/[id]/send/route";
import { POST as mcpPost } from "@/app/api/mcp/route";
import { POST as cronSweep } from "@/app/api/cron/tenant-work/route";
import { MCP_TOOL_BY_NAME } from "@/lib/mcp/tools";
import { createApiKey } from "@/lib/server/api-key";
import { issueAccessToken, SCOPE } from "@/lib/server/oauth";
import { refusedOnCredit, sendInvoice } from "@/lib/db/repo";
import { runSendPipeline } from "@/lib/server/send";
import { openBooks, openFiscalYear } from "@/lib/server/ledger/setup";
import { createCounterparty } from "@/lib/server/ledger/counterparties";
import { setCreditLimit, placeCreditHold } from "@/lib/server/ledger/credit-control";
import { createSubscription } from "@/lib/server/ledger/subscriptions";
import { postInvoice } from "@/lib/server/ledger/ar";
import { seedBuiltInRoles, assignRole } from "@/lib/server/ledger/permissions";
import type { InboundRecord } from "@/lib/server/inbound";
import type { Entity, Invoice, InvoiceEvent } from "@/lib/domain/types";

describe("outstandingMinor", () => {
  it("is total minus paid, floored at zero", () => {
    const inv = invoice({ amountPaidMinor: 40000 }); // total 52500 (1 line 50000 + 5% vat)
    expect(outstandingMinor(inv)).toBe(inv.totals.taxInclusiveMinor - 40000);
    expect(outstandingMinor(invoice({ amountPaidMinor: 999999 }))).toBe(0);
  });
});

describe("isReceivable", () => {
  it("only for sent, unpaid, outbound invoices", () => {
    expect(isReceivable(invoice({ lifecycleStatus: "SENT" }))).toBe(true);
    expect(isReceivable(invoice({ lifecycleStatus: "DRAFT" }))).toBe(false);
    expect(isReceivable(invoice({ lifecycleStatus: "SENT", paymentStatus: "PAID" }))).toBe(false);
    expect(isReceivable(invoice({ lifecycleStatus: "SENT", direction: "INBOUND" }))).toBe(false);
  });
});

describe("paymentState", () => {
  it("marks past-due invoices overdue", () => {
    expect(paymentState(invoice({ paymentStatus: "PAID" }))).toBe("PAID");
    expect(paymentState(invoice({ dueDate: "2000-01-01" }))).toBe("OVERDUE");
    expect(paymentState(invoice({ dueDate: "2999-01-01" }))).toBe("DUE");
  });
});

describe("arSummary", () => {
  it("sums outstanding across receivables and buckets the overdue ones", () => {
    const s = arSummary([
      invoice({ lifecycleStatus: "SENT", dueDate: "2000-01-01" }), // long overdue
      invoice({ lifecycleStatus: "SENT", dueDate: "2999-01-01" }), // not due
      invoice({ lifecycleStatus: "DRAFT" }), // not a receivable
    ]);
    expect(s.receivables).toHaveLength(2);
    expect(s.outstandingMinor).toBeGreaterThan(0);
    expect(s.overdueMinor).toBeGreaterThan(0);
    // the 90+ bucket should have caught the long-overdue one
    expect(s.buckets.find((b) => b.key === "90+")!.count).toBe(1);
    expect(s.buckets.find((b) => b.key === "current")!.count).toBe(1);
  });
});

describe("what the browser's own send posts", () => {
  /**
   * `sendInvoice` is the only send the browser has, and it posted no body at
   * all — so the three screens that go through it (bulk send on the list,
   * create-and-send in the editor, and the fix-it queue) could not carry a
   * credit override, and a refusal on any of them was final. The route reads
   * the reason out of the body, so the body is the whole of the fix.
   *
   * No database and no server here: this is about what leaves the browser and
   * what comes back to the screen from what the route answers.
   */
  const posted: { url: string; body: unknown }[] = [];
  let reply: { status: number; payload: unknown } = { status: 200, payload: {} };
  /**
   * The second argument the screens hand it. The route reads none of it — the
   * tenant comes from the session — and it is built in the hook rather than
   * here because the entity below is declared further down the file.
   */
  let sender: Entity;

  beforeAll(() => {
    sender = { ...THE_ENTITY, orgId: ORG };
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      posted.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify(reply.payload), {
        status: reply.status,
        headers: { "content-type": "application/json" },
      });
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("carries a reason when there is one, and an empty body when there is not", async () => {
    const inv = doc({ id: "browser-send", number: "INV-B1" });
    reply = { status: 200, payload: { invoice: { ...inv, lifecycleStatus: "SENT" } } };

    await sendInvoice(inv, sender);
    expect(posted.at(-1)!.url).toBe(`/api/invoices/${inv.id}/send`);
    expect(posted.at(-1)!.body).toEqual({});

    // Trimmed, because a reason of three spaces is not a reason and the gate
    // would take it as one.
    await sendInvoice(inv, sender, { creditOverrideReason: "  Cash on delivery agreed  " });
    expect(posted.at(-1)!.body).toEqual({ creditOverrideReason: "Cash on delivery agreed" });

    await sendInvoice(inv, sender, { creditOverrideReason: "   " });
    expect(posted.at(-1)!.body).toEqual({});
  });

  it("tells a credit refusal from a document fault, which need opposite screens", async () => {
    const inv = doc({ id: "browser-refused", number: "INV-B2" });

    reply = {
      status: 409,
      payload: { error: "INV-B2 was not sent. Marina Works LLC is over their limit by AED 100.00." },
    };
    const refusal = await sendInvoice(inv, sender).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain("over their limit");
    // The screen offers the reason box on this and only this: nothing in the
    // document is wrong, and the way past it is somebody's name.
    expect(refusedOnCredit(refusal)).toBe(true);

    // An override tendered by somebody who does not hold the grant comes back
    // 403 with the credit grounds still on it, so it stays answerable too.
    reply = { status: 403, payload: { error: "Place and release credit holds. INV-B2 was not sent." } };
    const denied = await sendInvoice(inv, sender, { creditOverrideReason: "I said so" })
      .catch((e: unknown) => e);
    expect(refusedOnCredit(denied)).toBe(true);

    // A blocking issue is the document's fault. Offering to override it would
    // be offering to send an invoice that fails validation.
    reply = { status: 422, payload: { issues: [{ code: "BR-08", severity: "ERROR" }] } };
    const faulty = await sendInvoice(inv, sender).catch((e: unknown) => e);
    expect(refusedOnCredit(faulty)).toBe(false);
    expect((faulty as { issues?: unknown[] }).issues).toHaveLength(1);
  });

  it("keeps the gate the route echoed, so the figures belong to the sentence above them", async () => {
    /* The refusal used to arrive as a sentence and nothing else, so every
     * screen that itemises one went back to the read-only credit check for the
     * limit, the exposure and the grounds — a second round trip, whose answer
     * belonged to a later moment than the refusal it was drawn beneath. A
     * person could be shown figures that did not add up to the refusal they
     * were looking at. */
    const inv = doc({ id: "browser-gate", number: "INV-B3" });
    const gate = { decision: "refuse", allowed: false, overrode: false, creditLimitMinor: "200000" };

    reply = { status: 409, payload: { error: "INV-B3 was not sent.", gate } };
    const refused = await sendInvoice(inv, sender).catch((e: unknown) => e);
    expect((refused as { gate?: typeof gate }).gate).toEqual(gate);

    // And on the 403, where an override was tendered and did not hold: the
    // credit grounds are what the person is still standing in front of.
    reply = { status: 403, payload: { error: "Place and release credit holds.", gate } };
    const denied = await sendInvoice(inv, sender, { creditOverrideReason: "I said so" })
      .catch((e: unknown) => e);
    expect((denied as { gate?: typeof gate }).gate).toEqual(gate);

    // A refusal that is not about credit carries none, and the screen must be
    // able to tell "nothing to itemise" from "not read".
    reply = { status: 422, payload: { issues: [] } };
    const faulty = await sendInvoice(inv, sender).catch((e: unknown) => e);
    expect((faulty as { gate?: unknown }).gate ?? null).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* The two doors onto a receivable                                     */
/* ------------------------------------------------------------------ */

/**
 * Everything above computes from a document already in the store. These are
 * about how it gets there and how it leaves, and both were open.
 *
 * The document store is a write-anything JSON sink: it sanitises what a client
 * posts to `invoices` and sanitised nothing on `inbound`, so a tenant could
 * post over a supplier's arrival and set `decision.transmitted` — a business
 * able to show it had rejected an invoice and told the supplier so, when
 * nothing had been sent to anybody. And it let a client write `READY`, which is
 * the state the credit gate guards, onto its own invoice.
 *
 * The gate itself bound at one door out of six. `ledger-credit-gate.test.ts`
 * proves what the gate decides; these prove that a send goes through it — the
 * paths that never finalise (bulk send, create-and-send, the fix-it queue, the
 * recurring runner, the public API) all pass through `runSendPipeline`, so that
 * is where it is checked from here.
 */

const db = new PrismaClient();
const d = process.env.DATABASE_URL ? describe : describe.skip;

const ORG = "t-org-ar-doors";
const ENT = "t-ent-ar-doors";
const NADIA = "u-ar-nadia"; // Bookkeeper: raises invoices, may not release a credit hold.
const SALIM = "u-ar-salim"; // Approver: holds the credit grant and nothing that raises a sale.

/** Sign in as somebody in the workspace under test. */
function as(userId: string) {
  seat.orgId = ORG;
  seat.userId = userId;
}

async function wipe() {
  for (const t of [
    "RecurringInvoiceIssue", "RecurringInvoice", "ApiKey",
    "CreditHold", "CreditLimit", "Counterparty", "Transmission", "UsageEvent", "Record",
  ]) {
    await db.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "orgId" = '${ORG}'`);
  }
  await db.$transaction([
    db.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`),
    db.$executeRawUnsafe(`DELETE FROM "JournalLine" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "JournalEntry" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "AccountBalance" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "Account" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "AccountingPeriod" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "FiscalYear" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "Book" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "DocumentSequence" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "RoleAssignment" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "AccountingRole" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "Membership" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "OrgBilling" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "User" WHERE id IN ('${NADIA}', '${SALIM}')`),
    db.$executeRawUnsafe(`DELETE FROM "Organization" WHERE id = '${ORG}'`),
  ]);
}

/** POST a record the way the browser data layer does. */
async function storeWrite(store: string, body: unknown) {
  const res = await storePost(
    new Request(`http://localhost/api/store/${store}`, { method: "POST", body: JSON.stringify(body) }),
    { params: Promise.resolve({ store }) },
  );
  return { status: res.status, body: (await res.json()) as { error?: string; item?: Record<string, unknown> } };
}

const storedRow = async <T>(store: string, id: string): Promise<T | null> => {
  const row = await db.record.findUnique({ where: { store_id: { store, id } } });
  return row ? (JSON.parse(row.data) as T) : null;
};

/** Write a record as the server does — straight past the sanitizer, as `putRecord` goes. */
async function seedRecord(store: string, id: string, data: object, entityId?: string) {
  await db.record.create({
    data: { id, orgId: ORG, store, entityId: entityId ?? null, data: JSON.stringify({ ...data, orgId: ORG }) },
  });
}

/** The sending entity, on the simulator: a sandbox deployment is what every test here runs on. */
const THE_ENTITY: Omit<Entity, "orgId"> = {
  id: ENT,
  legalNameEn: "Our Company",
  trn: "100123456700003",
  vatRegistered: true,
  taxGroup: false,
  address: { country: "AE" },
  defaultCurrency: "AED",
  einvoicingStatus: "SANDBOX",
  emaratLinked: false,
  numberingPrefix: "INV",
  numberingSeq: 1,
  activationChecklist: { detailsComplete: true, sandboxTestSent: false, emaratConfirmed: false, agreementAccepted: false },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

/** An arrival as `receiveInboundDocument` leaves it: simulated, unanswered, with its evidence. */
function arrival(id: string): InboundRecord {
  return {
    id,
    orgId: ORG,
    entityId: ENT,
    senderName: "Gulf Fabrication LLC",
    senderParticipantId: "0235:1009988776",
    receiverParticipantId: "0235:9911223344",
    docTypeId: "urn:peppol:pint:billing-1@ae-1",
    totalMinor: 52_500,
    currency: "AED",
    status: "VALID",
    buyerAction: "NONE",
    receivedAt: "2026-03-02T09:00:00.000Z",
    gatewayRef: "MOCK-DELIVERY-1",
    simulated: true,
    xml: "<Invoice><cbc:ID>SUP-1</cbc:ID></Invoice>",
    xmlSha256: "a".repeat(64),
    note: "This document was produced by this deployment's simulated gateway driver.",
    invoice: { number: "SUP-1", issueDate: "2026-03-01", currency: "AED" },
  };
}

let docSeq = 0;

/** A document that passes validation, so a refusal in the pipeline is never the document's fault. */
function doc(over: Partial<Invoice>): Invoice {
  const net = 100_000;
  const vat = 5_000;
  return {
    id: `ar-door-${++docSeq}`,
    orgId: ORG,
    entityId: ENT,
    direction: "OUTBOUND",
    docType: "TAX_INVOICE",
    number: `INV-D${docSeq}`,
    issueDate: "2026-03-01",
    supplyDate: "2026-03-01",
    dueDate: "2026-03-31",
    currency: "AED",
    customerId: "MARINA",
    buyer: { nameEn: "Marina Works LLC", trn: "100999888700003", address: { country: "AE" } },
    seller: { nameEn: "Our Company", trn: "100123456700003", address: { country: "AE" } },
    lines: [
      {
        id: `ln${docSeq}`, lineNo: 1, description: "Hull survey", qty: 1, unitCode: "C62",
        unitPriceMinor: net, taxProfileCode: "STANDARD_5", lineNetMinor: net, lineVatMinor: vat,
      },
    ],
    totals: { taxExclusiveMinor: net, vatMinor: vat, taxInclusiveMinor: net + vat, payableMinor: net + vat, perCategory: [] },
    lifecycleStatus: "DRAFT",
    exchangeStatus: "NOT_SENT",
    reportingStatusC2: "NOT_REPORTED",
    source: "EDITOR",
    compliance: { taxableEventDate: "2026-03-01", daysRemaining: 14, breached: false },
    createdAt: "2026-03-01T00:00:00Z",
    updatedAt: "2026-03-01T00:00:00Z",
    ...over,
  };
}

/**
 * The gate as a refusal carries it back, in the fields these tests read.
 *
 * Only those fields: a shape declaring more than it asserts would let the next
 * person believe something nothing here has ever checked.
 */
interface Gate {
  decision: string;
  allowed: boolean;
  overrode: boolean;
  reasons: { code: string; blocking: boolean; message: string }[];
  creditLimitMinor: string | null;
  exposureMinor: string | null;
  wouldBeMinor: string | null;
  overByMinor: string | null;
  overridePermission: string;
}

/** The document's own timeline, read back by type — the store returns rows in no order of its own. */
async function timelineOf(invoiceId: string) {
  const rows = await db.record.findMany({ where: { orgId: ORG, store: "invoiceEvents", invoiceId } });
  return rows.map((r) => JSON.parse(r.data) as InvoiceEvent);
}

d("what a tenant may write onto a record it holds", () => {
  beforeAll(async () => {
    await wipe();
    as(NADIA);
    await seedRecord("entities", ENT, THE_ENTITY, ENT);
  });
  afterAll(async () => {
    await wipe();
  });

  it("takes nothing but the buyer's own action from a posted inbound record", async () => {
    const original = arrival("in-forge-1");
    await seedRecord("inbound", original.id, original, ENT);

    // Every field the receiving corner owns, rewritten at once — with the one
    // that matters first: a rejection this deployment never transmitted,
    // claiming it was, on a document it says no simulator produced.
    const { status } = await storeWrite("inbound", {
      ...original,
      buyerAction: "ACKNOWLEDGED",
      senderName: "Somebody Else Entirely",
      senderParticipantId: "0235:0000000000",
      receiverParticipantId: "0235:0000000000",
      docTypeId: "urn:not:a:real:type",
      totalMinor: 1,
      currency: "USD",
      status: "HAS_ISSUES",
      issues: ["invented"],
      receivedAt: "1999-01-01T00:00:00.000Z",
      gatewayRef: "MOCK-DELIVERY-OTHER",
      simulated: false,
      note: undefined,
      xml: "<Invoice><cbc:ID>NOT-THE-DOCUMENT</cbc:ID></Invoice>",
      xmlSha256: "b".repeat(64),
      decision: {
        outcome: "REJECTED", reason: "Priced wrong", decidedAt: "2026-03-03T00:00:00.000Z",
        decidedBy: NADIA, transmitted: true, simulated: false, receiptRef: "REC-INVENTED",
      },
    });

    expect(status).toBe(200);
    const after = (await storedRow<InboundRecord>("inbound", original.id))!;
    // The buyer's own state is theirs to write; nothing else moved.
    expect(after.buyerAction).toBe("ACKNOWLEDGED");
    expect(after.decision).toBeUndefined();
    expect(after.simulated).toBe(true);
    expect(after.gatewayRef).toBe("MOCK-DELIVERY-1");
    expect(after.senderName).toBe("Gulf Fabrication LLC");
    expect(after.senderParticipantId).toBe("0235:1009988776");
    expect(after.receiverParticipantId).toBe("0235:9911223344");
    expect(after.docTypeId).toBe(original.docTypeId);
    expect(after.totalMinor).toBe(original.totalMinor);
    expect(after.currency).toBe("AED");
    expect(after.status).toBe("VALID");
    expect(after.issues).toBeUndefined();
    expect(after.receivedAt).toBe(original.receivedAt);
    expect(after.xml).toBe(original.xml);
    expect(after.xmlSha256).toBe(original.xmlSha256);
    expect(after.note).toBe(original.note);
  });

  it("keeps the action it had when the posted one is not an action", async () => {
    const original = arrival("in-forge-2");
    await seedRecord("inbound", original.id, { ...original, buyerAction: "EXPORTED" }, ENT);

    const { status } = await storeWrite("inbound", { ...original, buyerAction: "TRANSMITTED" });
    expect(status).toBe(200);
    expect((await storedRow<InboundRecord>("inbound", original.id))!.buyerAction).toBe("EXPORTED");
  });

  it("refuses to create an inbound document at all — nobody delivered it", async () => {
    const invented = arrival("in-invented");
    const { status, body } = await storeWrite("inbound", invented);
    expect(status).toBe(403);
    expect(body.error).toContain("delivered to you");
    expect(await storedRow("inbound", invented.id)).toBeNull();
  });

  it("will not let a client finalise its own invoice, and saves the edit anyway", async () => {
    const draft = doc({ id: "ar-store-ready", number: "INV-S1" });
    await seedRecord("invoices", draft.id, draft, ENT);

    // What the editor posts, plus the one field it has no business writing:
    // READY is where the credit limit is checked, so a client that could write
    // it could sell to a customer nobody may sell to.
    const { status } = await storeWrite("invoices", {
      ...draft,
      notes: "Agreed with the yard on the 2nd",
      lifecycleStatus: "READY",
      lockedAt: "2026-03-02T00:00:00.000Z",
    });

    expect(status).toBe(200);
    const after = (await storedRow<Invoice>("invoices", draft.id))!;
    expect(after.lifecycleStatus).toBe("DRAFT");
    expect(after.lockedAt).toBeUndefined();
    // Refusing the transition must not cost somebody the lines they just typed.
    expect(after.notes).toBe("Agreed with the yard on the 2nd");
  });

  it("lets a finalised invoice round-trip through the editor without being demoted", async () => {
    // Finalisation writes READY and `lockedAt` from the gated route. Editing
    // the document afterwards must not undo it as a side effect — and must not
    // let the client move the moment it was locked either.
    const ready = doc({ id: "ar-store-locked", number: "INV-S2", lifecycleStatus: "READY", lockedAt: "2026-03-02T00:00:00.000Z" });
    await seedRecord("invoices", ready.id, ready, ENT);

    const { status } = await storeWrite("invoices", {
      ...ready,
      notes: "Purchase order number added",
      lockedAt: "2026-03-09T00:00:00.000Z",
      paymentStatus: "PAID",
      amountPaidMinor: 105_000,
      exchangeStatus: "DELIVERED",
    });

    expect(status).toBe(200);
    const after = (await storedRow<Invoice>("invoices", ready.id))!;
    expect(after.lifecycleStatus).toBe("READY");
    expect(after.lockedAt).toBe("2026-03-02T00:00:00.000Z");
    expect(after.notes).toBe("Purchase order number added");
    // The pins that were already here, held: payment and transmission state
    // come from the server pipelines and from nowhere else.
    expect(after.paymentStatus).toBeUndefined();
    expect(after.amountPaidMinor).toBeUndefined();
    expect(after.exchangeStatus).toBe("NOT_SENT");
  });
});

d("the credit gate at the door every send goes through", () => {
  beforeAll(async () => {
    await wipe();
    as(NADIA);

    // A workspace that has configured roles, because a workspace that has not
    // allows everything — and the separation the override rests on is invisible
    // in that state.
    await db.organization.create({ data: { id: ORG, name: "Doors LLC", slug: ORG } });
    for (const [id, name, email] of [
      [NADIA, "Nadia", "nadia.ar@test.ae"],
      [SALIM, "Salim", "salim.ar@test.ae"],
    ] as const) {
      await db.user.create({ data: { id, name, email, passwordHash: "x" } });
      await db.membership.create({ data: { userId: id, orgId: ORG, role: "MEMBER" } });
    }
    await seedBuiltInRoles({ orgId: ORG });
    await assignRole({ orgId: ORG, userId: NADIA, roleCode: "BOOKKEEPER" });
    await assignRole({ orgId: ORG, userId: SALIM, roleCode: "APPROVER" });

    // Entitled to transmit: the paywall stands in front of everything below and
    // would otherwise answer first.
    await db.orgBilling.create({
      data: { orgId: ORG, subStatus: "active", subTier: "ANNUAL", currentPeriodEnd: new Date("2099-01-01") },
    });

    await seedRecord("entities", ENT, THE_ENTITY, ENT);

    await openFiscalYear({ orgId: ORG, entityId: ENT, label: "2026", startsOn: "2026-01-01" });
    await openBooks({ orgId: ORG, entityId: ENT });
    await createCounterparty({
      orgId: ORG, entityId: ENT,
      counterparty: { code: "MARINA", name: "Marina Works LLC", kind: "CUSTOMER", paymentTerms: 30 },
    });
    await setCreditLimit({
      orgId: ORG, entityId: ENT, partyKey: "MARINA", limitMinor: 200_000n, effectiveFrom: "2026-01-01",
      basis: "One year of trade, references taken", actorId: NADIA,
    });
    /* 105,000 already on the sales ledger, so the next 105,000 is 10,000 too
     * far. It goes into the store as well as onto the books, because the
     * ageing files a movement under a customer by reading the document it came
     * from — an entry whose invoice is not there is attributed to nobody. */
    const open = doc({ id: "ar-open", number: "INV-OPEN", lifecycleStatus: "SENT" });
    await seedRecord("invoices", open.id, open, ENT);
    await postInvoice({ orgId: ORG, invoice: open });
  });
  afterAll(async () => {
    await wipe();
    await db.$disconnect();
  });

  it("refuses a draft that would take the customer past their limit, whichever screen asked", async () => {
    const draft = doc({ id: "ar-send-refused", number: "INV-R1" });
    await seedRecord("invoices", draft.id, draft, ENT);

    const outcome = await runSendPipeline(ORG, draft.id, { actorId: NADIA });

    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(409);
    // A refusal that says only "refused" sends the salesperson to accounts and
    // accounts back to the salesperson. These four are the argument itself.
    expect(outcome.error).toContain("INV-R1 was not sent");
    expect(outcome.error).toContain("AED 2,000.00"); // the limit
    expect(outcome.error).toContain("AED 1,050.00"); // what they carry
    expect(outcome.error).toContain("AED 2,100.00"); // where this takes them
    expect(outcome.error).toContain("ar.credit_hold"); // and who may let it through

    // Nothing moved: not the document, not the gateway.
    const after = (await storedRow<Invoice>("invoices", draft.id))!;
    expect(after.lifecycleStatus).toBe("DRAFT");
    expect(after.exchangeStatus).toBe("NOT_SENT");
    expect(await db.transmission.findFirst({ where: { orgId: ORG, invoiceId: draft.id } })).toBeNull();
  });

  it("does not check a document that has already been finalised through the gate", async () => {
    // The screen finalises first and then sends. Checking again here would
    // refuse the same sale twice — the second time in a place with no override
    // — including one somebody has already put their name to.
    const ready = doc({ id: "ar-send-ready", number: "INV-R2", lifecycleStatus: "READY", lockedAt: "2026-03-02T00:00:00.000Z" });
    await seedRecord("invoices", ready.id, ready, ENT);

    const outcome = await runSendPipeline(ORG, ready.id, { actorId: NADIA });

    expect(outcome.status).not.toBe(409);
    // It got as far as the network preflight, which is where a buyer with no
    // Peppol id stops — past the gate, and past validation.
    expect(outcome.ok).toBe(true);
    expect(outcome.blocked).toBe("NOT_ON_NETWORK");
  });

  it("will not send a cancelled document, which is also how a refusal would be walked around", async () => {
    // Cancelling is a move a client may make on its own record. A draft the
    // gate refused could otherwise be cancelled and then sent, arriving in a
    // state the gate does not read.
    const abandoned = doc({ id: "ar-send-cancelled", number: "INV-R6", lifecycleStatus: "CANCELLED" });
    await seedRecord("invoices", abandoned.id, abandoned, ENT);

    const outcome = await runSendPipeline(ORG, abandoned.id, { actorId: NADIA });

    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(422);
    expect(outcome.error).toContain("was cancelled");
    expect((await storedRow<Invoice>("invoices", abandoned.id))!.exchangeStatus).toBe("NOT_SENT");
  });

  it("will not take an override from a caller that names nobody", async () => {
    const draft = doc({ id: "ar-send-keyed", number: "INV-R3" });
    await seedRecord("invoices", draft.id, draft, ENT);

    // An API key authenticates a workspace, not a person, and an override
    // nobody can be held to is not an override.
    const outcome = await runSendPipeline(ORG, draft.id, { creditOverrideReason: "Cash on delivery agreed" });

    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(403);
    expect(outcome.error).toContain("nobody to hold");
    expect(outcome.error).toContain("ar.credit_hold");
    // The sale is still stopped for the reason it was stopped for.
    expect(outcome.error).toContain("AED 2,000.00");
    expect(await timelineOf(draft.id)).toEqual([]);
  });

  it("will not let the person who raised the invoice clear their own refusal", async () => {
    const draft = doc({ id: "ar-send-bookkeeper", number: "INV-R4" });
    await seedRecord("invoices", draft.id, draft, ENT);

    // Nadia may raise invoices and post them. Releasing a credit hold is
    // somebody else's grant, and that separation is the whole of the control.
    const outcome = await runSendPipeline(ORG, draft.id, {
      actorId: NADIA,
      creditOverrideReason: "Cash on delivery agreed with the customer",
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(403);
    expect(outcome.error).toContain("Place and release credit holds");
    // Told what she may not do AND why the sale was stopped — replacing the
    // credit refusal with an access refusal would lose the grounds.
    expect(outcome.error).toContain("over their limit");
    expect((await storedRow<Invoice>("invoices", draft.id))!.lifecycleStatus).toBe("DRAFT");
    expect(await timelineOf(draft.id)).toEqual([]);
  });

  it("sends on an override by somebody who holds the grant, and puts the figures on the timeline", async () => {
    const draft = doc({ id: "ar-send-overridden", number: "INV-R5" });
    await seedRecord("invoices", draft.id, draft, ENT);

    const outcome = await runSendPipeline(ORG, draft.id, {
      actorId: SALIM,
      creditOverrideReason: "Cash on delivery agreed with the customer",
    });

    // Past the gate. It stops at the preflight for want of a Peppol id, which
    // is a fact about the buyer's registration and not about their credit.
    expect(outcome.ok).toBe(true);
    expect(outcome.blocked).toBe("NOT_ON_NETWORK");

    const override = (await timelineOf(draft.id)).find((e) => e.type === "credit_override")!;
    expect(override).toBeTruthy();
    expect(override.actor).toBe(SALIM);
    expect(override.tone).toBe("warning");
    expect(override.detail).toContain("Cash on delivery agreed with the customer");
    // The figures travel with it: the check will answer differently by the time
    // anybody reads this back, because the exposure will have moved.
    expect(override.detail).toContain("AED 2,000.00");
    expect(override.detail).toContain("AED 1,050.00");
  });

  /* ---------------------------------------- the doors, not the pipeline */

  /**
   * Everything above proves what `runSendPipeline` does once it is told who is
   * sending and what they said about credit. These prove that the doors tell
   * it.
   *
   * They did not. The override was wired to the invoice screen alone, so the
   * browser's own send route — which is where bulk send, create-and-send and
   * the fix-it queue all arrive — could not carry a reason and did not even
   * carry the person, and the public API and the MCP tools had no field for
   * one. The last door has nobody behind it at all: the nightly sweep cannot
   * override and should not be able to, so what it owes is a report that says
   * a refusal happened rather than silence that reads as "nothing was due".
   */

  it("carries the signed-in person and their reason from the browser's send route", async () => {
    const draft = doc({ id: "ar-route-session", number: "INV-W1" });
    await seedRecord("invoices", draft.id, draft, ENT);
    as(SALIM);

    const res = await sessionSend(
      new Request(`http://localhost/api/invoices/${draft.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ creditOverrideReason: "Cash on delivery agreed with the yard" }),
      }),
      { params: Promise.resolve({ id: draft.id }) },
    );
    const body = (await res.json()) as { blocked?: string; error?: string };

    // Past the gate, and stopped where every document in this file stops: the
    // buyer has no Peppol id.
    expect(res.status).toBe(200);
    expect(body.blocked).toBe("NOT_ON_NETWORK");

    const override = (await timelineOf(draft.id)).find((e) => e.type === "credit_override")!;
    expect(override.actor).toBe(SALIM);
    expect(override.detail).toContain("Cash on delivery agreed with the yard");
  });

  it("checks the grant on that route rather than taking the sender's word for it", async () => {
    const draft = doc({ id: "ar-route-session-nadia", number: "INV-W2" });
    await seedRecord("invoices", draft.id, draft, ENT);
    as(NADIA);

    const res = await sessionSend(
      new Request(`http://localhost/api/invoices/${draft.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ creditOverrideReason: "I said it was fine" }),
      }),
      { params: Promise.resolve({ id: draft.id }) },
    );
    const body = (await res.json()) as { error?: string; gate?: Gate };

    expect(res.status).toBe(403);
    expect(body.error).toContain("Place and release credit holds");
    /* The gate travels with the access refusal rather than being replaced by
     * it, with the override out of it: the reason was tendered and it did not
     * take, and a payload still claiming `overrode` would be reporting one that
     * never happened. */
    expect(body.gate!.allowed).toBe(false);
    expect(body.gate!.overrode).toBe(false);
    expect(body.gate!.overByMinor).toBe("10000");
    expect(await timelineOf(draft.id)).toEqual([]);
  });

  it("answers a credit refusal with the gate it was refused on, so no screen asks twice", async () => {
    /* This route answered a refusal with `{ error }` alone, so every screen
     * that itemises one went back to `GET /api/ledger/credit-control/invoice`
     * for the limit, the exposure and the grounds. That is a second request for
     * figures this one had in its hand — and its answer is a moment later than
     * the sentence it is drawn beneath, so somebody could be shown a standing
     * that does not add up to the refusal in front of them. */
    const draft = doc({ id: "ar-route-gate", number: "INV-W9" });
    await seedRecord("invoices", draft.id, draft, ENT);
    as(NADIA);

    const res = await sessionSend(
      new Request(`http://localhost/api/invoices/${draft.id}/send`, { method: "POST" }),
      { params: Promise.resolve({ id: draft.id }) },
    );
    const body = (await res.json()) as { error?: string; gate?: Gate };

    expect(res.status).toBe(409);
    // The sentence is still the refusal; the gate beside it is the standing the
    // panel draws, and these are the four figures the argument is about.
    expect(body.error).toContain("INV-W9 was not sent");
    expect(body.gate!.decision).toBe("refuse");
    expect(body.gate!.allowed).toBe(false);
    expect(body.gate!.creditLimitMinor).toBe("200000");
    expect(body.gate!.exposureMinor).toBe("105000");
    expect(body.gate!.wouldBeMinor).toBe("210000");
    expect(body.gate!.overByMinor).toBe("10000");
    // Every ground separately, because "over the limit" and "never assessed"
    // need opposite responses, and who may let it through.
    expect(body.gate!.reasons.some((r) => r.blocking)).toBe(true);
    expect(body.gate!.overridePermission).toBe("ar.credit_hold");

    /* And only where credit is what stopped it. A cancelled document is not a
     * credit decision, and a gate hung on that answer would be an argument
     * about a customer attached to a refusal that is not about them. */
    const abandoned = doc({ id: "ar-route-gate-cancelled", number: "INV-W10", lifecycleStatus: "CANCELLED" });
    await seedRecord("invoices", abandoned.id, abandoned, ENT);

    const other = await sessionSend(
      new Request(`http://localhost/api/invoices/${abandoned.id}/send`, { method: "POST" }),
      { params: Promise.resolve({ id: abandoned.id }) },
    );

    expect(other.status).toBe(422);
    expect((await other.json() as { gate?: unknown }).gate).toBeUndefined();
  });

  it("still sends a document with no body at all, which is what a bulk send posts", async () => {
    // The route reads an override out of the body; a request that carries none
    // is the ordinary send and must not become a 400.
    const ready = doc({ id: "ar-route-nobody", number: "INV-W3", lifecycleStatus: "READY", lockedAt: "2026-03-02T00:00:00.000Z" });
    await seedRecord("invoices", ready.id, ready, ENT);
    as(NADIA);

    const res = await sessionSend(
      new Request(`http://localhost/api/invoices/${ready.id}/send`, { method: "POST" }),
      { params: Promise.resolve({ id: ready.id }) },
    );

    expect(res.status).toBe(200);
    expect(((await res.json()) as { blocked?: string }).blocked).toBe("NOT_ON_NETWORK");
  });

  it("takes a reason from the public API and refuses it, because a key is nobody", async () => {
    const draft = doc({ id: "ar-route-api", number: "INV-W4" });
    await seedRecord("invoices", draft.id, draft, ENT);
    const { plaintext } = await createApiKey(ORG, "Integration");

    const res = await apiSend(
      new Request(`http://localhost/api/v1/invoices/${draft.id}/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${plaintext}`, "content-type": "application/json" },
        body: JSON.stringify({ creditOverrideReason: "Sales say it is agreed" }),
      }),
      { params: Promise.resolve({ id: draft.id }) },
    );
    const body = (await res.json()) as { error?: string };

    expect(res.status).toBe(403);
    expect(body.error).toContain("nobody to hold");
    // The reason the sale is stopped is still the customer, not the login.
    expect(body.error).toContain("over their limit");
    expect(await timelineOf(draft.id)).toEqual([]);
    expect((await storedRow<Invoice>("invoices", draft.id))!.lifecycleStatus).toBe("DRAFT");
  });

  it("hands the MCP send tool a reason and the person the transport authenticated", async () => {
    const send = MCP_TOOL_BY_NAME.get("send_invoice")!;
    const refused = doc({ id: "ar-route-mcp-keyed", number: "INV-W5" });
    await seedRecord("invoices", refused.id, refused, ENT);

    // No third argument is what the endpoint passes for a workspace API key,
    // and an override nobody can be held to is refused there as it is anywhere.
    await expect(send.handler(ORG, { invoiceId: refused.id, creditOverrideReason: "The assistant was told to" }))
      .rejects.toThrow(/nobody to hold/);
    expect(await timelineOf(refused.id)).toEqual([]);

    const overridden = doc({ id: "ar-route-mcp-named", number: "INV-W6" });
    await seedRecord("invoices", overridden.id, overridden, ENT);

    const result = (await send.handler(
      ORG,
      { invoiceId: overridden.id, creditOverrideReason: "Cash on delivery agreed with the customer" },
      SALIM,
    )) as { blocked?: string };

    expect(result.blocked).toBe("NOT_ON_NETWORK");
    const override = (await timelineOf(overridden.id)).find((e) => e.type === "credit_override")!;
    expect(override.actor).toBe(SALIM);
  });

  it("names the person an MCP sign-in authenticated, and nobody behind a workspace key", async () => {
    /* The endpoint called `tool.handler(orgId, args)` and dropped the third
     * argument, so every MCP client was a workspace as far as the tools were
     * concerned — an assistant signed in as a named person could not send over
     * a credit refusal, and the access token had carried their user id the
     * whole time. */
    const call = (auth: string, invoiceId: string) =>
      mcpPost(
        new Request("http://localhost/api/mcp", {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "send_invoice",
              arguments: { invoiceId, creditOverrideReason: "Cash on delivery agreed with the customer" },
            },
          }),
        }),
      );
    const answer = async (res: Response) =>
      ((await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;

    const named = doc({ id: "ar-mcp-oauth", number: "INV-W7" });
    await seedRecord("invoices", named.id, named, ENT);
    const token = await issueAccessToken({
      userId: SALIM,
      orgId: ORG,
      clientId: "mcp-test-client",
      scope: SCOPE,
      issuer: "http://localhost",
    });

    const signedIn = await answer(await call(`Bearer ${token}`, named.id));

    expect(signedIn.isError).toBeUndefined();
    const override = (await timelineOf(named.id)).find((e) => e.type === "credit_override")!;
    expect(override.actor).toBe(SALIM);
    expect(override.detail).toContain("Cash on delivery agreed with the customer");

    const keyed = doc({ id: "ar-mcp-key", number: "INV-W8" });
    await seedRecord("invoices", keyed.id, keyed, ENT);
    const { plaintext } = await createApiKey(ORG, "Assistant");

    const byKey = await answer(await call(`Bearer ${plaintext}`, keyed.id));

    // A key authenticates a workspace and names nobody, so there is nobody to
    // hold the grant — and nothing is written to the document either way.
    expect(byKey.isError).toBe(true);
    expect(byKey.content[0].text).toContain("nobody to hold");
    expect(byKey.content[0].text).toContain("ar.credit_hold");
    expect(await timelineOf(keyed.id)).toEqual([]);
    expect((await storedRow<Invoice>("invoices", keyed.id))!.lifecycleStatus).toBe("DRAFT");
  });

  it("reports the tenant whose recurring invoices were all refused, which used to look like nothing due", async () => {
    /* The sweep recorded a per-entity outcome only where it raised something,
     * so a tenant credit control stopped read exactly like a tenant with
     * nothing to bill — and an unattended job that fails silently is the one
     * somebody finds a quarter later. */
    await createCounterparty({
      orgId: ORG, entityId: ENT,
      counterparty: { code: "HARBOUR", name: "Harbour Works LLC", kind: "CUSTOMER", paymentTerms: 30 },
    });
    await placeCreditHold({
      orgId: ORG, entityId: ENT, partyKey: "HARBOUR",
      reason: "Two cheques returned", on: "2025-11-01", actorId: SALIM,
    });
    await createSubscription({
      orgId: ORG, entityId: ENT,
      subscription: {
        code: "SUB-HARBOUR", customerCode: "HARBOUR", customerName: "Harbour Works LLC",
        frequency: "MONTHLY", startsOn: "2025-12-01", paymentTerms: 30,
        lines: [{ description: "Berth monitoring", quantityMilli: 1000, unitPriceMinor: 100_000 }],
      },
    });

    /* The route fails closed on an unset secret, so the run needs one — and it
     * is put back afterwards, because a worker process is shared with whatever
     * test file runs next. */
    const secretBefore = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "test-cron-secret";
    /* An `asOf` before every other subscription in this suite, so the sweep —
     * which walks every tenant with a ledger — bills nobody else's book while
     * proving what it says about this one. */
    const res = await cronSweep(
      new Request("http://localhost/api/cron/tenant-work?asOf=2025-12-15", {
        method: "POST",
        headers: { authorization: "Bearer test-cron-secret" },
      }),
    ).finally(() => {
      if (secretBefore === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = secretBefore;
    });
    const body = (await res.json()) as {
      refusedSubscriptions: number;
      note: string;
      outcomes: { orgId: string; entityId: string; invoicesRaised?: number; note?: string; refused?: { code: string; customerName: string; headline: string; scheduledOn: string }[] }[];
    };

    expect(res.status).toBe(200);
    const mine = body.outcomes.find((o) => o.orgId === ORG && o.entityId === ENT)!;
    expect(mine).toBeTruthy();
    expect(mine.invoicesRaised).toBeUndefined(); // nothing was raised, and that is the point
    expect(mine.refused).toHaveLength(1);
    expect(mine.refused![0].code).toBe("SUB-HARBOUR");
    expect(mine.refused![0].scheduledOn).toBe("2025-12-01");
    expect(mine.refused![0].headline).toContain("on hold");
    expect(mine.note).toContain("still due");
    // And at the top, where whoever reads a scheduled run stops reading.
    expect(body.refusedSubscriptions).toBeGreaterThanOrEqual(1);
    expect(body.note).toContain("did not invoice");
    // Nothing was billed to a customer on hold.
    expect(await db.recurringInvoiceIssue.count({ where: { orgId: ORG } })).toBe(0);
  });
});
