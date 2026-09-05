import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { advanceDate, isDue, cadenceLabel } from "@/lib/domain/recurring";
import { runRecurring } from "@/lib/recurring-client";
import type { Entity, InvoiceEvent, RecurringTemplate } from "@/lib/domain/types";

/**
 * Who is signed in for the route call at the foot of this file. Hoisted because
 * `vi.mock` is, and read on every call rather than captured, so a test can
 * change seats between two runs.
 */
const seat = vi.hoisted(() => ({ orgId: "", userId: "" }));

vi.mock("@/lib/server/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/session")>();
  return { ...actual, requireSession: async () => ({ orgId: seat.orgId, userId: seat.userId }) };
});

/**
 * The run route's session: `requireWritableSession` reads the impersonation
 * cookie, and `cookies()` outside a request throws. `isOrgWritable`, which the
 * send pipeline calls, is left as the real one.
 */
vi.mock("@/lib/server/org-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/org-status")>();
  return { ...actual, requireWritableSession: async () => ({ orgId: seat.orgId, userId: seat.userId }) };
});

import { POST as runDue } from "@/app/api/recurring/run/route";
import { openBooks, openFiscalYear } from "@/lib/server/ledger/setup";
import { createCounterparty } from "@/lib/server/ledger/counterparties";
import { setCreditLimit } from "@/lib/server/ledger/credit-control";
import { postInvoice } from "@/lib/server/ledger/ar";
import { seedBuiltInRoles, assignRole } from "@/lib/server/ledger/permissions";
import type { Invoice } from "@/lib/domain/types";

describe("advanceDate", () => {
  it("advances by cadence, calendar-correct", () => {
    expect(advanceDate("2026-01-15", "WEEKLY")).toBe("2026-01-22");
    expect(advanceDate("2026-01-15", "MONTHLY")).toBe("2026-02-15");
    expect(advanceDate("2026-01-15", "QUARTERLY")).toBe("2026-04-15");
    expect(advanceDate("2026-01-15", "YEARLY")).toBe("2027-01-15");
  });
  it("rolls over year boundaries", () => {
    expect(advanceDate("2026-12-10", "MONTHLY")).toBe("2027-01-10");
  });
});

describe("isDue", () => {
  it("is due on or before today", () => {
    expect(isDue("2000-01-01", "2026-07-24")).toBe(true);
    expect(isDue("2026-07-24", "2026-07-24")).toBe(true);
    expect(isDue("2999-01-01", "2026-07-24")).toBe(false);
  });
});

describe("cadenceLabel", () => {
  it("labels cadences", () => {
    expect(cadenceLabel("MONTHLY")).toBe("Monthly");
    expect(cadenceLabel("QUARTERLY")).toBe("Quarterly");
  });
});

/* ------------------------------------------------------------------ */
/* The attended run                                                    */
/* ------------------------------------------------------------------ */

/**
 * Everything above is arithmetic on dates. This is about who is standing behind
 * the run.
 *
 * Somebody presses a button to reach `/api/recurring/run`, so it is attended —
 * and it sent through the pipeline with no actor at all, although the session it
 * had just required names one. An autosend finalises the draft it has raised,
 * finalising is where the customer's credit limit is checked, and a refusal that
 * names nobody cannot be answered by anybody: the reason a person could give was
 * not carried, and the refusal itself was dropped on the floor, so a template
 * whose every invoice was stopped by credit control reported "generated 1, sent
 * 0" and looked exactly like a template that was never set to autosend.
 *
 * The unattended nightly sweep is deliberately not this. It has nobody behind
 * it, cannot override, and reports its refusals through
 * `/api/cron/tenant-work` — proved in ar.test.ts.
 */

const db = new PrismaClient();
const d = process.env.DATABASE_URL ? describe : describe.skip;

const ORG = "t-org-recurring-run";
const ENT = "t-ent-recurring-run";
const NADIA = "u-rec-nadia"; // Bookkeeper: raises invoices, may not release a credit hold.
const SALIM = "u-rec-salim"; // Approver: holds the credit grant.

function as(userId: string) {
  seat.orgId = ORG;
  seat.userId = userId;
}

async function wipe() {
  for (const t of ["CreditHold", "CreditLimit", "Counterparty", "Transmission", "UsageEvent", "Record"]) {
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

/** Write a record as the server does — straight past the sanitizer, as `putRecord` goes. */
async function seedRecord(store: string, id: string, data: object, entityId?: string) {
  await db.record.create({
    data: { id, orgId: ORG, store, entityId: entityId ?? null, data: JSON.stringify({ ...data, orgId: ORG }) },
  });
}

/** The sending entity, on the simulator: a sandbox deployment is what this runs on. */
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
  numberingPrefix: "REC-",
  numberingSeq: 1,
  activationChecklist: { detailsComplete: true, sandboxTestSent: false, emaratConfirmed: false, agreementAccepted: false },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

let templateSeq = 0;

/**
 * A month ago. With a yearly cadence that is exactly one period fallen due
 * whenever this suite runs, and the next one eleven months out — so the
 * catch-up loop raises one invoice and the counts below mean what they say
 * however long after this was written it is read.
 */
function aMonthAgo(): string {
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * A template that is due and autosends, billing the customer whose limit is
 * already used up. Yearly and dated in the past, so exactly one period has
 * fallen due however long after this was written the suite runs.
 */
async function dueTemplate(): Promise<RecurringTemplate> {
  const t: RecurringTemplate = {
    id: `rec-t${++templateSeq}`,
    orgId: ORG,
    entityId: ENT,
    name: `Berth monitoring ${templateSeq}`,
    customerId: "MARINA",
    buyer: { nameEn: "Marina Works LLC", trn: "100999888700003", address: { country: "AE" } },
    currency: "AED",
    lines: [
      {
        id: `rec-l${templateSeq}`,
        lineNo: 1,
        description: "Berth monitoring",
        qty: 1,
        unitCode: "C62",
        unitPriceMinor: 100_000,
        taxProfileCode: "STANDARD_5",
        lineNetMinor: 100_000,
        lineVatMinor: 5_000,
      },
    ],
    cadence: "YEARLY",
    nextRunDate: aMonthAgo(),
    autoSend: true,
    active: true,
    generatedCount: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  await seedRecord("recurring", t.id, t, ENT);
  return t;
}

interface RunReport {
  generated: number;
  sent: number;
  notSent?: { invoiceId: string; number: string; error: string }[];
  notSentNote?: string;
}

async function run(body?: { creditOverrideReason: string }): Promise<RunReport> {
  const res = await runDue(
    new Request("http://localhost/api/recurring/run", {
      method: "POST",
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as RunReport;
}

/** Every timeline entry this workspace has written, newest last. */
async function timeline(): Promise<InvoiceEvent[]> {
  const rows = await db.record.findMany({ where: { orgId: ORG, store: "invoiceEvents" } });
  return rows.map((r) => JSON.parse(r.data) as InvoiceEvent).sort((a, b) => a.at.localeCompare(b.at));
}

d("running the due templates, with somebody behind it", () => {
  beforeAll(async () => {
    await wipe();
    as(NADIA);

    // A workspace that has configured roles, because a workspace that has not
    // allows everything — and the separation the override rests on is invisible
    // in that state.
    await db.organization.create({ data: { id: ORG, name: "Recurring LLC", slug: ORG } });
    for (const [id, name, email] of [
      [NADIA, "Nadia", "nadia.rec@test.ae"],
      [SALIM, "Salim", "salim.rec@test.ae"],
    ] as const) {
      await db.user.create({ data: { id, name, email, passwordHash: "x" } });
      await db.membership.create({ data: { userId: id, orgId: ORG, role: "MEMBER" } });
    }
    await seedBuiltInRoles({ orgId: ORG });
    await assignRole({ orgId: ORG, userId: NADIA, roleCode: "BOOKKEEPER" });
    await assignRole({ orgId: ORG, userId: SALIM, roleCode: "APPROVER" });

    // Entitled to transmit: the paywall stands in front of the gate and would
    // otherwise answer first.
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
     * far. It goes into the store as well as onto the books, because the ageing
     * files a movement under a customer by reading the document it came from. */
    const open: Invoice = {
      id: "rec-open", orgId: ORG, entityId: ENT, direction: "OUTBOUND", docType: "TAX_INVOICE",
      number: "REC-OPEN", issueDate: "2026-03-01", supplyDate: "2026-03-01", dueDate: "2026-03-31",
      currency: "AED", customerId: "MARINA",
      buyer: { nameEn: "Marina Works LLC", trn: "100999888700003", address: { country: "AE" } },
      seller: { nameEn: "Our Company", trn: "100123456700003", address: { country: "AE" } },
      lines: [{
        id: "rec-open-l1", lineNo: 1, description: "Hull survey", qty: 1, unitCode: "C62",
        unitPriceMinor: 100_000, taxProfileCode: "STANDARD_5", lineNetMinor: 100_000, lineVatMinor: 5_000,
      }],
      totals: { taxExclusiveMinor: 100_000, vatMinor: 5_000, taxInclusiveMinor: 105_000, payableMinor: 105_000, perCategory: [] },
      lifecycleStatus: "SENT", exchangeStatus: "SUBMITTED", reportingStatusC2: "SUBMITTED", source: "EDITOR",
      compliance: { taxableEventDate: "2026-03-01", daysRemaining: 14, breached: false },
      createdAt: "2026-03-01T00:00:00Z", updatedAt: "2026-03-01T00:00:00Z",
    };
    await seedRecord("invoices", open.id, open, ENT);
    await postInvoice({ orgId: ORG, invoice: open });
  });
  afterAll(async () => {
    await wipe();
    await db.$disconnect();
  });

  it("reports the invoice credit control stopped, with the figures, instead of counting it as unsent", async () => {
    as(NADIA);
    await dueTemplate();

    const report = await run();

    expect(report.generated).toBe(1);
    expect(report.sent).toBe(0);
    // The four figures the argument is about, in the run's own answer. Reported
    // as "generated 1, sent 0" this read exactly like a template nobody had set
    // to autosend.
    expect(report.notSent).toHaveLength(1);
    expect(report.notSent![0].error).toContain("was not sent");
    expect(report.notSent![0].error).toContain("AED 2,000.00"); // the limit
    expect(report.notSent![0].error).toContain("AED 1,050.00"); // what they carry
    expect(report.notSent![0].error).toContain("AED 2,100.00"); // where this takes them
    expect(report.notSent![0].error).toContain("ar.credit_hold"); // and who may let it through
    expect(report.notSentNote).toContain("raised and not sent");

    // The invoice was raised and left where it can be dealt with.
    const draft = JSON.parse(
      (await db.record.findUniqueOrThrow({ where: { store_id: { store: "invoices", id: report.notSent![0].invoiceId } } })).data,
    ) as Invoice;
    expect(draft.lifecycleStatus).toBe("DRAFT");
    expect(draft.number).toBe(report.notSent![0].number);
    expect(await timeline()).toEqual([]);
  });

  it("will not take a reason from somebody who does not hold the grant", async () => {
    // Nadia raises invoices and posts them. Releasing a credit hold is somebody
    // else's grant, and that separation is the whole of the control — so the
    // reason travelling in the body is checked, not believed.
    as(NADIA);
    await dueTemplate();

    const report = await run({ creditOverrideReason: "I said it was fine" });

    expect(report.generated).toBe(1);
    expect(report.notSent).toHaveLength(1);
    expect(report.notSent![0].error).toContain("Place and release credit holds");
    // Told what she may not do and why the sale was stopped: replacing the
    // credit refusal with an access refusal would lose the grounds.
    expect(report.notSent![0].error).toContain("over their limit");
    expect(await timeline()).toEqual([]);
  });

  it("sends over the refusal for somebody who does, and puts their name on the timeline", async () => {
    as(SALIM);
    await dueTemplate();

    const report = await run({ creditOverrideReason: "Cash on delivery agreed with the yard" });

    expect(report.generated).toBe(1);
    // Nothing was refused. It is not counted as sent either: the buyer carries
    // no Peppol id, so the run stopped at the network preflight — a fact about
    // their registration and not about their credit.
    expect(report.notSent).toBeUndefined();
    expect(report.sent).toBe(0);

    const override = (await timeline()).find((e) => e.type === "credit_override")!;
    expect(override).toBeTruthy();
    expect(override.actor).toBe(SALIM);
    expect(override.tone).toBe("warning");
    expect(override.detail).toContain("Cash on delivery agreed with the yard");
    // The figures travel with it: the check will answer differently by the time
    // anybody reads this back, because the exposure will have moved.
    expect(override.detail).toContain("AED 2,000.00");
    expect(override.detail).toContain("AED 1,050.00");
  });
});

/* ------------------------------------------------------------------ */
/* What the recurring screen's own run posts, and reads back           */
/* ------------------------------------------------------------------ */

/**
 * `runRecurring` is the only run the browser has, and it answered
 * `{ generated, sent }` and posted no body at all.
 *
 * So the report above — which invoices were raised and refused, and why — was
 * dropped on the floor between the route and the screen. A template every one
 * of whose invoices credit control stopped reported "generated 1, sent 0",
 * which is exactly what a template nobody had set to autosend reports, and the
 * drafts sat where nobody would think to look for them. And with no body, no
 * screen could hand the run a reason to send over such a refusal.
 *
 * No database and no server here: this is about what leaves the browser and
 * what reaches the screen from what the route answers.
 */
describe("what the recurring screen's own run posts", () => {
  const posted: { url: string; body: unknown }[] = [];
  let reply: { status: number; payload: unknown } = { status: 200, payload: {} };

  beforeAll(() => {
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
    reply = { status: 200, payload: { generated: 0, sent: 0 } };

    await runRecurring();
    expect(posted.at(-1)!.url).toBe("/api/recurring/run");
    expect(posted.at(-1)!.body).toEqual({});

    // Trimmed, because a reason of three spaces is not a reason and the gate
    // would take it as one.
    await runRecurring("  Cash on delivery agreed with the yard  ");
    expect(posted.at(-1)!.body).toEqual({ creditOverrideReason: "Cash on delivery agreed with the yard" });

    await runRecurring("   ");
    expect(posted.at(-1)!.body).toEqual({});
  });

  it("hands back every invoice the run raised and could not send, with its reason", async () => {
    reply = {
      status: 200,
      payload: {
        generated: 2,
        sent: 1,
        notSent: [
          {
            invoiceId: "rec-refused-1",
            number: "REC-2026-00007",
            error: "REC-2026-00007 was not sent. Marina Works LLC is over their limit by AED 100.00.",
          },
        ],
        notSentNote: "1 invoice was raised and not sent.",
      },
    };

    const run = await runRecurring();

    expect(run.generated).toBe(2);
    expect(run.sent).toBe(1);
    // Whole, not counted: the number says which document, and the sentence is
    // what tells a credit refusal from a template nobody set to autosend.
    expect(run.notSent).toHaveLength(1);
    expect(run.notSent[0].invoiceId).toBe("rec-refused-1");
    expect(run.notSent[0].number).toBe("REC-2026-00007");
    expect(run.notSent[0].error).toContain("over their limit");
  });

  it("says nothing was refused rather than leaving the screen to guess", async () => {
    // A run with no refusals answers without the key at all, and a screen that
    // had to check for undefined would draw the dialog on a missing field
    // sooner or later.
    reply = { status: 200, payload: { generated: 1, sent: 1 } };

    expect((await runRecurring()).notSent).toEqual([]);
  });
});
