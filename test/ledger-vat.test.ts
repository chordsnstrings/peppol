import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { postInvoice } from "@/lib/server/ledger/ar";
import { postBill } from "@/lib/server/ledger/ap";
import { post, reverse } from "@/lib/server/ledger/post";
import {
  vatReturn, registrationThreshold, correctionsToFiledPeriods,
  VOLUNTARY_DISCLOSURE_THRESHOLD_AED_MINOR,
} from "@/lib/server/ledger/vat";
import { rateToScaled, convert } from "@/lib/server/ledger/revaluation";
import { openBooks, openFiscalYear } from "@/lib/server/ledger/setup";
import { recordFiling, recordRegistration } from "@/lib/server/ledger/tax-periods";
import type { Invoice, InvoiceLine, TaxProfileCode } from "@/lib/domain/types";

/**
 * Who is asking, for the route tests at the bottom of this file.
 *
 * A route handler is a function from a Request to a Response and needs no
 * server to call; the only thing between a test and one is the session. This
 * workspace configures no roles, and a workspace with no roles is allowed
 * everything by design, so the guard runs for real and says yes.
 */
const seat = vi.hoisted(() => ({ orgId: "t-org-vat", userId: "u-vat" }));
vi.mock("@/lib/server/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/session")>();
  return { ...actual, requireSession: async () => ({ orgId: seat.orgId, userId: seat.userId }) };
});

import { GET as vatGet } from "@/app/api/ledger/vat/route";

const db = new PrismaClient();
const d = process.env.DATABASE_URL ? describe : describe.skip;

const ORG = "t-org-vat";
const ENT = "t-ent-vat";

async function wipe() {
  await db.$transaction([
    db.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`),
    db.$executeRawUnsafe(`DELETE FROM "JournalLineDimension" WHERE "lineId" IN (SELECT id FROM "JournalLine" WHERE "orgId" = '${ORG}')`),
    db.$executeRawUnsafe(`DELETE FROM "JournalLine" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "JournalEntry" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "AccountBalance" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "Account" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "AccountingPeriod" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "FiscalYear" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "Book" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "DocumentSequence" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "TaxFiling" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "TaxRegistration" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "FxRate" WHERE "orgId" = '${ORG}'`),
  ]);
}

let seq = 0;
const line = (net: number, vat: number, profile: TaxProfileCode = "STANDARD_5"): InvoiceLine => ({
  id: `l${++seq}`, lineNo: seq, description: "Item", qty: 1, unitCode: "C62",
  unitPriceMinor: net, taxProfileCode: profile, lineNetMinor: net, lineVatMinor: vat,
});

function doc(direction: "OUTBOUND" | "INBOUND", lines: InvoiceLine[], over: Partial<Invoice> = {}): Invoice {
  const net = lines.reduce((a, l) => a + l.lineNetMinor, 0);
  const vat = lines.reduce((a, l) => a + l.lineVatMinor, 0);
  return {
    id: `d-${++seq}`, orgId: ORG, entityId: ENT, direction, docType: "TAX_INVOICE",
    number: `DOC-${seq}`, issueDate: "2026-05-15", supplyDate: "2026-05-15", currency: "AED",
    buyer: { nameEn: "Buyer" }, seller: { nameEn: "Seller", address: { emirate: "DU" } },
    lines,
    totals: { taxExclusiveMinor: net, vatMinor: vat, taxInclusiveMinor: net + vat, payableMinor: net + vat, perCategory: [] },
    lifecycleStatus: "SENT", exchangeStatus: "NOT_SENT", reportingStatusC2: "NOT_REPORTED", source: "EDITOR",
    compliance: { taxableEventDate: "2026-05-15", daysRemaining: 14, breached: false },
    createdAt: "2026-05-15T00:00:00Z", updatedAt: "2026-05-15T00:00:00Z",
    ...over,
  } as Invoice;
}

const box = (r: Awaited<ReturnType<typeof vatReturn>>, which: "sales" | "expenses", n: string) =>
  r[which].find((b) => b.box === n)!;

d("VAT 201 return", () => {
  beforeAll(async () => {
    await wipe();
    await openFiscalYear({ orgId: ORG, entityId: ENT, label: "2026", startsOn: "2026-01-01" });
    await openBooks({ orgId: ORG, entityId: ENT });

    // A quarter's trading: standard-rated sales, an export, a standard-rated
    // purchase, and an imported service under reverse charge.
    await postInvoice({ orgId: ORG, invoice: doc("OUTBOUND", [line(1_000_000, 50_000)]) });
    await postInvoice({ orgId: ORG, invoice: doc("OUTBOUND", [line(400_000, 0, "ZERO_EXPORT")]) });
    await postBill({ orgId: ORG, bill: doc("INBOUND", [line(200_000, 10_000)]) });
    await postBill({ orgId: ORG, bill: doc("INBOUND", [line(100_000, 0, "REVERSE_CHARGE")]) });
  });
  afterAll(async () => { await wipe(); await db.$disconnect(); });

  it("puts standard-rated sales and their tax on the emirate row of box 1", async () => {
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-01", to: "2026-05-31" });
    // The seller is registered in Dubai, so the supply is on row 1b. The FTA
    // splits box 1 seven ways because the tax is distributed between the
    // emirates on that basis.
    expect(box(r, "sales", "1b").amountMinor).toBe("1000000");
    expect(box(r, "sales", "1b").vatMinor).toBe("50000");
    // And on none of the other six.
    for (const b of ["1a", "1c", "1d", "1e", "1f", "1g", "1x"]) {
      expect(box(r, "sales", b).amountMinor).toBe("0");
      expect(box(r, "sales", b).vatMinor).toBe("0");
    }
  });

  it("puts zero-rated exports in box 4 with no tax figure at all", async () => {
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-01", to: "2026-05-31" });
    expect(box(r, "sales", "4").amountMinor).toBe("400000");
    // Not "0.00" — a zero-rated box has no tax, and saying so is different
    // from reporting a computed zero.
    expect(box(r, "sales", "4").vatMinor).toBeNull();
  });

  it("reports reverse-charge purchases on both sides, as the FTA requires", async () => {
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-01", to: "2026-05-31" });
    // Box 3 — the supply the buyer must self-account for.
    expect(box(r, "sales", "3").vatMinor).toBe("5000");
    // Box 10 — the same amount, recoverable.
    expect(box(r, "expenses", "10").amountMinor).toBe("100000");
    expect(box(r, "expenses", "10").vatMinor).toBe("5000");
  });

  it("puts standard-rated purchases and their recoverable tax in box 9", async () => {
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-01", to: "2026-05-31" });
    expect(box(r, "expenses", "9").amountMinor).toBe("200000");
    expect(box(r, "expenses", "9").vatMinor).toBe("10000");
  });

  it("computes the net position", async () => {
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-01", to: "2026-05-31" });
    // Output: 50,000 on sales + 5,000 self-accounted. Input: 10,000 charged +
    // 5,000 reclaimed. Net 40,000 payable.
    expect(r.totalOutputVatMinor).toBe("55000");
    expect(r.totalInputVatMinor).toBe("15000");
    expect(r.netVatMinor).toBe("40000");
    expect(r.payable).toBe(true);
  });

  it("reconciles to the VAT control accounts", async () => {
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-01", to: "2026-05-31" });
    expect(r.reconciliation.outputMatches).toBe(true);
    expect(r.reconciliation.inputMatches).toBe(true);
    expect(r.reconciliation.outputVatPerLedgerMinor).toBe(r.totalOutputVatMinor);
    expect(r.warnings).toEqual([]);
  });

  it("excludes anything outside the period", async () => {
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-06-01", to: "2026-06-30" });
    expect(r.totalOutputVatMinor).toBe("0");
    expect(r.netVatMinor).toBe("0");
  });

  it("warns about revenue posted without a tax treatment rather than hiding it", async () => {
    // A hand-written journal straight to revenue carries no tax code. Silently
    // leaving it out of the return is how output tax gets understated.
    await post({
      orgId: ORG, entityId: ENT, entryDate: "2026-05-20", source: "manual",
      memo: "Miscellaneous income",
      lines: [{ account: "1010", debit: 30_000 }, { account: "4900", credit: 30_000 }],
    });
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-01", to: "2026-05-31" });
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(r.warnings[0]).toMatch(/no tax treatment/i);
    expect(r.warnings[0]).toMatch(/4900/);
  });

  it("reports a reclaim as a negative net rather than as a payment", async () => {
    await postBill({
      orgId: ORG,
      bill: doc("INBOUND", [line(2_000_000, 100_000)], { issueDate: "2026-07-10", supplyDate: "2026-07-10" }),
    });
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-07-01", to: "2026-07-31" });
    expect(r.netVatMinor).toBe("-100000");
    expect(r.payable).toBe(false);
  });

  it("takes a reversed invoice off the return along with its reversal", async () => {
    // A reversed entry's lines are real postings; the reversing entry offsets
    // them. Counting only "posted" drops the original and keeps the reversal,
    // so reversing a sale would leave NEGATIVE output tax on the return — an
    // understatement that looks like a legitimate credit.
    const before = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-08-01", to: "2026-08-31" });
    expect(before.totalOutputVatMinor).toBe("0");

    const e = await post({
      orgId: ORG, entityId: ENT, entryDate: "2026-08-10", source: "invoice", memo: "Sale to reverse",
      lines: [
        { account: "1010", debit: 105_000 },
        { account: "4000", credit: 100_000, taxCode: "STANDARD_5" },
        { account: "2100", credit: 5_000, taxCode: "OUTPUT_VAT" },
      ],
    });
    const withSale = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-08-01", to: "2026-08-31" });
    expect(withSale.totalOutputVatMinor).toBe("5000");

    await reverse({ orgId: ORG, entryId: e.id, entryDate: "2026-08-12" });
    const after = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-08-01", to: "2026-08-31" });
    expect(after.totalOutputVatMinor).toBe("0");
    expect(after.reconciliation.outputMatches).toBe(true);
  });

  it("keeps a designated-zone supply of goods off box 4 and reports it separately", async () => {
    // Article 51 of Federal Decree-Law 8/2017 and Article 51 of the Executive
    // Regulation treat a designated zone as outside the State for goods, so the
    // supply is outside the scope. Box 4 is zero-rated supplies, which are IN
    // scope at a rate of nothing — putting the zone figure there overstates the
    // taxable supplies the business declares it made.
    //
    // AED 4,000 zero-rated export and AED 2,500 of goods sold inside a zone.
    // Box 4 must read 400,000 fils, not 650,000.
    await postInvoice({
      orgId: ORG,
      invoice: doc("OUTBOUND", [line(400_000, 0, "ZERO_EXPORT")], { issueDate: "2026-09-05", supplyDate: "2026-09-05" }),
    });
    await postInvoice({
      orgId: ORG,
      invoice: doc("OUTBOUND", [line(250_000, 0, "DESIGNATED_ZONE")], { issueDate: "2026-09-08", supplyDate: "2026-09-08" }),
    });

    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-09-01", to: "2026-09-30" });
    expect(box(r, "sales", "4").amountMinor).toBe("400000");
    expect(box(r, "sales", "4").vatMinor).toBeNull();
    // On no other box either.
    expect(box(r, "sales", "1b").amountMinor).toBe("0");
    expect(box(r, "sales", "3").amountMinor).toBe("0");
    expect(box(r, "sales", "5").amountMinor).toBe("0");

    const dz = r.outsideTheReturn.find((o) => o.taxCode === "DESIGNATED_ZONE")!;
    expect(dz.amountMinor).toBe("250000");
    // And it says the thing a bookkeeper has to know: services in a zone are
    // not out of scope at all.
    expect(dz.note).toMatch(/SERVICES/);
    expect(dz.note).toMatch(/standard rated/i);
    expect(dz.note).toMatch(/Article 51/);
  });

  it("puts a capital asset adjustment in box 9's adjustment column, not its VAT column", async () => {
    // AED 2,000 of standard-rated purchases bearing AED 100 of tax, and an
    // AED 300 capital asset adjustment under Executive Regulation Articles 57
    // and 58, which restates tax on a supply years old and no supply of this
    // period. Box 9 must read 200,000 net, 10,000 VAT and 30,000 adjustment —
    // and 40,000 of input tax in total, which is what it was before.
    await postBill({
      orgId: ORG,
      bill: doc("INBOUND", [line(200_000, 10_000)], { issueDate: "2026-10-04", supplyDate: "2026-10-04" }),
    });
    await post({
      orgId: ORG, entityId: ENT, entryDate: "2026-10-20",
      // Not "manual": 1350 is a control account and the database refuses a
      // manual journal against one. This is the shape `vat-schemes.ts` posts.
      source: "vat",
      sourceType: "CAPITAL_ASSET_ADJUSTMENT",
      memo: "Capital asset adjustment — interval 3",
      lines: [
        { account: "1350", debit: 30_000, taxCode: "INPUT_VAT" },
        { account: "6900", credit: 30_000 },
      ],
    });

    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-10-01", to: "2026-10-31" });
    const box9 = box(r, "expenses", "9");
    expect(box9.amountMinor).toBe("200000");
    expect(box9.vatMinor).toBe("10000");
    expect(box9.adjustmentMinor).toBe("30000");
    // The layout changed; the total did not.
    expect(r.totalInputVatMinor).toBe("40000");
    expect(BigInt(box9.vatMinor!) + BigInt(box9.adjustmentMinor!)).toBe(40_000n);
    expect(r.reconciliation.inputMatches).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it("says which boxes it does not report an adjustment column for, rather than reporting a nil", async () => {
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-10-01", to: "2026-10-31" });
    // The real VAT 201 carries an Adjustment column on more boxes than box 9.
    // Nothing in this codebase establishes which, and nothing posts into one,
    // so they report null — "not reported here" — instead of a nought that
    // would read as "there were no adjustments".
    for (const b of r.sales) expect(b.adjustmentMinor).toBeNull();
    expect(box(r, "expenses", "10").adjustmentMinor).toBeNull();
  });

  it("warns that a margin-scheme supply carries tax the ledger never saw", async () => {
    // A used car sold for AED 35,000, bought for AED 30,000. The invoice states
    // no tax (Executive Regulation Article 43), so nothing reaches 2100 — but
    // AED 238.10 of output tax is still due on the margin under Article 29.
    // The return can see the supply and cannot see the purchase price, so it
    // says so rather than reporting a nil and letting it be filed.
    await post({
      orgId: ORG, entityId: ENT, entryDate: "2026-11-09", source: "invoice",
      memo: "Used vehicle — profit margin scheme",
      lines: [
        { account: "1010", debit: 3_500_000 },
        { account: "4000", credit: 3_500_000, taxCode: "MARGIN_SCHEME" },
      ],
    });
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-11-01", to: "2026-11-30" });
    // Not silently folded into box 1 with the standard-rated supplies.
    expect(box(r, "sales", "1b").amountMinor).toBe("0");
    const w = r.warnings.find((x) => /profit margin scheme/i.test(x))!;
    expect(w).toMatch(/5\/105/);
    expect(w).toMatch(/Article 29/);
    // It names the input that is actually missing, which is the purchase price
    // on the line — not a manual journal to 2100, which the ledger refuses.
    expect(w).toMatch(/purchase price/i);
  });

  it("says nothing about the margin scheme once the tax on the margin has been posted", async () => {
    // The same used car, sold in a month of its own, with the purchase price
    // entered so `postInvoice` works the tax out: 5/105 of the 5,000 margin is
    // 238.10, taken out of revenue rather than added to the invoice, because
    // the customer was told the document carries no tax.
    //
    // Warning on the presence of margin supplies alone would cry wolf on every
    // correctly handled period from here on, and a return whose warnings are
    // usually wrong is a return whose warnings are not read.
    await post({
      orgId: ORG, entityId: ENT, entryDate: "2026-10-09", source: "invoice",
      memo: "Used vehicle — profit margin scheme",
      lines: [
        { account: "1010", debit: 3_500_000 },
        { account: "4000", credit: 3_476_190, taxCode: "MARGIN_SCHEME" },
        {
          account: "2100", credit: 23_810, taxCode: "OUTPUT_VAT",
          memo: "VAT on the margin — not charged to the customer",
        },
      ],
    });
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-10-01", to: "2026-10-31" });
    expect(r.warnings.find((x) => /profit margin scheme/i.test(x))).toBeUndefined();
    // And the tax is on the return, because it is output tax like any other.
    expect(BigInt(r.totalOutputVatMinor)).toBe(23_810n);
  });

  it("refuses a period that ends before it starts", async () => {
    await expect(vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-31", to: "2026-05-01" }))
      .rejects.toThrow(/ends before it starts/i);
  });

  it("splits box 1 between the emirates the supplies were made in", async () => {
    // The VAT 201 splits standard-rated supplies seven ways because the tax on
    // them is distributed between the emirates on that basis, so this is not
    // presentation — it decides where the money goes.
    //
    // April: AED 10,000 supplied from Dubai, AED 4,000 from Sharjah and
    // AED 2,000 from an establishment whose emirate nobody recorded. Rows
    // 1b, 1c and the unattributed row read 1,000,000, 400,000 and 200,000, and
    // the tax on them 50,000, 20,000 and 10,000 — 80,000 in all, which is what
    // one flat box 1 used to report on its own.
    const april = { issueDate: "2026-04-10", supplyDate: "2026-04-10" };
    await postInvoice({ orgId: ORG, invoice: doc("OUTBOUND", [line(1_000_000, 50_000)], april) });
    await postInvoice({
      orgId: ORG,
      invoice: doc("OUTBOUND", [line(400_000, 20_000)], {
        ...april,
        seller: { nameEn: "Seller", address: { emirate: "SH", country: "AE" } },
      }),
    });
    await postInvoice({
      orgId: ORG,
      invoice: doc("OUTBOUND", [line(200_000, 10_000)], { ...april, seller: { nameEn: "Seller" } }),
    });

    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-04-01", to: "2026-04-30" });
    expect(box(r, "sales", "1b").label).toBe("Standard rated supplies in Dubai");
    expect(box(r, "sales", "1b").amountMinor).toBe("1000000");
    expect(box(r, "sales", "1b").vatMinor).toBe("50000");
    expect(box(r, "sales", "1c").label).toBe("Standard rated supplies in Sharjah");
    expect(box(r, "sales", "1c").amountMinor).toBe("400000");
    expect(box(r, "sales", "1c").vatMinor).toBe("20000");

    // The unattributed supplies are shown as their own row and are NOT spread
    // across the seven. Spreading them would move real money between real
    // emirates on the strength of an assumption.
    expect(box(r, "sales", "1x").amountMinor).toBe("200000");
    expect(box(r, "sales", "1x").vatMinor).toBe("10000");
    expect(box(r, "sales", "1a").amountMinor).toBe("0");

    // The split is a split: the rows still add to the whole.
    const rows = ["1a", "1b", "1c", "1d", "1e", "1f", "1g", "1x"];
    const supplies = rows.reduce((a, b) => a + BigInt(box(r, "sales", b).amountMinor), 0n);
    const tax = rows.reduce((a, b) => a + BigInt(box(r, "sales", b).vatMinor!), 0n);
    expect(supplies).toBe(1_600_000n);
    expect(tax).toBe(80_000n);
    expect(r.totalOutputVatMinor).toBe("80000");

    const w = r.warnings.find((x) => /none of the seven rows of box 1/.test(x))!;
    expect(w).toMatch(/200000/);
    expect(w).toMatch(/has not been spread/i);
  });

  it("says an emirate it does not recognise is unrecognised rather than picking one", async () => {
    // A typo that lands in Ajman is a typo that sends Ajman money.
    await postInvoice({
      orgId: ORG,
      invoice: doc("OUTBOUND", [line(100_000, 5_000)], {
        issueDate: "2026-02-09", supplyDate: "2026-02-09",
        seller: { nameEn: "Seller", address: { emirate: "XX", country: "AE" } },
      }),
    });
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-02-01", to: "2026-02-28" });
    expect(box(r, "sales", "1x").amountMinor).toBe("100000");
    for (const b of ["1a", "1b", "1c", "1d", "1e", "1f", "1g"]) {
      expect(box(r, "sales", b).amountMinor).toBe("0");
    }
    expect(r.warnings.find((x) => /XX/.test(x))).toMatch(/not an emirate/i);
  });

  it("reports imported goods in box 6 and recovers the tax in box 10", async () => {
    // AED 5,000 of goods imported. The overseas supplier charges no UAE VAT;
    // Article 48 of Federal Decree-Law 8/2017 puts the tax on the importer, who
    // declares AED 250 of output tax and reclaims the same AED 250 — so the
    // return moves by nothing and the transaction still appears on both sides.
    // Before this the treatment had no tax code at all and the transaction could
    // not be reported at any figure.
    await post({
      orgId: ORG, entityId: ENT, entryDate: "2026-12-04",
      // Not "manual": 2000, 2100 and 1350 are control accounts and the ledger
      // refuses a manual journal against one. This is the shape a bill posts.
      source: "bill", memo: "Import of goods — customs declaration 12345",
      lines: [
        { account: "6900", debit: 500_000, taxCode: "IMPORT_GOODS" },
        { account: "1350", debit: 25_000, taxCode: "IMPORT_INPUT_VAT" },
        { account: "2000", credit: 500_000 },
        { account: "2100", credit: 25_000, taxCode: "IMPORT_OUTPUT_VAT" },
      ],
    });
    // And AED 1,000 of adjustment to an earlier import. Box 6 is pre-populated
    // by the FTA from customs and cannot be edited, so a correction to it has
    // to go in box 7 — which is what the source type on the entry says it is.
    await post({
      orgId: ORG, entityId: ENT, entryDate: "2026-12-18",
      source: "bill", sourceType: "IMPORT_ADJUSTMENT",
      memo: "Adjustment to an earlier import",
      lines: [
        { account: "6900", debit: 100_000, taxCode: "IMPORT_GOODS" },
        { account: "1350", debit: 5_000, taxCode: "IMPORT_INPUT_VAT" },
        { account: "2000", credit: 100_000 },
        { account: "2100", credit: 5_000, taxCode: "IMPORT_OUTPUT_VAT" },
      ],
    });

    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-12-01", to: "2026-12-31" });
    expect(box(r, "sales", "6").amountMinor).toBe("500000");
    expect(box(r, "sales", "6").vatMinor).toBe("25000");
    expect(box(r, "sales", "7").amountMinor).toBe("100000");
    expect(box(r, "sales", "7").vatMinor).toBe("5000");
    // Not in box 9 with the ordinary standard-rated expenses.
    expect(box(r, "expenses", "9").amountMinor).toBe("0");
    // Recovered in box 10 with the rest of the reverse-charge input tax.
    expect(box(r, "expenses", "10").amountMinor).toBe("600000");
    expect(box(r, "expenses", "10").vatMinor).toBe("30000");

    expect(r.totalOutputVatMinor).toBe("30000");
    expect(r.totalInputVatMinor).toBe("30000");
    expect(r.netVatMinor).toBe("0");
    // The point of the whole exercise: the self-reconciliation used to report
    // that the return agreed with 2100 and 1350 while carrying no import box at
    // all, so it confirmed a return that could not be filed.
    expect(r.reconciliation.outputMatches).toBe(true);
    expect(r.reconciliation.inputMatches).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it("warns when goods are coded as imported and nobody accounted for the tax", async () => {
    await post({
      orgId: ORG, entityId: ENT, entryDate: "2026-01-15", source: "bill",
      memo: "Import with no self-accounted tax",
      lines: [
        { account: "6900", debit: 300_000, taxCode: "IMPORT_GOODS" },
        { account: "2000", credit: 300_000 },
      ],
    });
    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-01-01", to: "2026-01-31" });
    expect(box(r, "sales", "6").amountMinor).toBe("300000");
    expect(box(r, "sales", "6").vatMinor).toBe("0");
    const w = r.warnings.find((x) => /coded as imported/.test(x))!;
    expect(w).toMatch(/Article 48/);
    expect(w).toMatch(/pre-populated/);
  });

  it("uses the registration's own tax period rather than the dates it was asked for", async () => {
    // Registered on the FTA's February stagger: periods end in February, May,
    // August and November. A caller asking for calendar May is asking for a
    // period this registrant does not have — and every reminder in the product
    // used to ask for exactly that.
    await recordRegistration({
      orgId: ORG, entityId: ENT, regime: "VAT",
      trn: "100123456700003", frequency: "QUARTERLY", firstPeriodEndMonth: 2,
      registeredOn: "2026-01-01",
    });

    const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-01", to: "2026-05-31" });
    expect(r.taxPeriod).toEqual({
      label: "Mar-May 2026",
      from: "2026-03-01",
      to: "2026-05-31",
      dueOn: "2026-06-28",
      matchesRequest: false,
      filedOn: null,
    });
    // The figures are for the period, and the return says which period.
    expect(r.periodFrom).toBe("2026-03-01");
    expect(r.periodTo).toBe("2026-05-31");
    expect(r.warnings.find((x) => /is not a tax period of this registration/.test(x)))
      .toMatch(/Mar-May 2026/);

    // Asked for the real period, it says so and says nothing more.
    const exact = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-03-01", to: "2026-05-31" });
    expect(exact.taxPeriod?.matchesRequest).toBe(true);
    expect(exact.warnings.find((x) => /is not a tax period/.test(x))).toBeUndefined();
    expect(exact.totalOutputVatMinor).toBe(r.totalOutputVatMinor);

    // And once a filing is recorded, "is this filed" stops being an inference
    // from whether somebody happened to close a month.
    await recordFiling({
      orgId: ORG, entityId: ENT, periodLabel: "Mar-May 2026",
      filedOn: "2026-06-25", filedBy: "u-1", reference: "FTA-1", asOf: "2026-07-01",
    });
    const filed = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-03-01", to: "2026-05-31" });
    expect(filed.taxPeriod?.filedOn).toBe("2026-06-25");
  });

  it("says nothing about tax periods for an entity with no registration", async () => {
    // Every entity that existed before registrations did, which is all of them.
    // The dates asked for are the dates computed, and the return claims nothing
    // it cannot know.
    await db.$executeRawUnsafe(`DELETE FROM "TaxFiling" WHERE "orgId" = '${ORG}'`);
    await db.$executeRawUnsafe(`DELETE FROM "TaxRegistration" WHERE "orgId" = '${ORG}'`);
    const plain = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-05-01", to: "2026-05-31" });
    expect(plain.taxPeriod).toBeNull();
    expect(plain.periodFrom).toBe("2026-05-01");
    expect(plain.periodTo).toBe("2026-05-31");
    expect(plain.warnings.find((x) => /tax period/.test(x))).toBeUndefined();
  });
  /* ------------------------------- Article 10: corrections to filed returns */

  /* ------------------------------------------- what the return actually reads */

  describe("the lines a return reads", () => {
    /**
     * A return is grouped by the tax treatment on the line, and most of a
     * quarter's lines carry none — the bank, receivables and payables sides of
     * every invoice and every receipt. Those are not read, and the two kinds of
     * uncoded line that ARE read are the two the return would be wrong without.
     */
    const RD = "t-ent-vat-read";
    const D = { orgId: ORG, entityId: RD };

    beforeAll(async () => {
      await openFiscalYear({ ...D, label: "2026", startsOn: "2026-01-01" });
      await openBooks(D);

      // An ordinary sale: AED 1,000 and AED 50 of tax.
      await post({
        ...D, entryDate: "2026-01-10", source: "invoice", memo: "Sale",
        lines: [
          { account: "1010", debit: 105_000 },
          { account: "4000", credit: 100_000, taxCode: "STANDARD_5", taxEmirate: "DU" },
          { account: "2100", credit: 5_000, taxCode: "OUTPUT_VAT", taxEmirate: "DU" },
        ],
      });

      // And AED 30 credited to the output tax account carrying no treatment at
      // all. 2100 refuses a manual journal, so this arrives the only way it
      // can: on a posting the ledger accepts as a document.
      await post({
        ...D, entryDate: "2026-01-20", source: "invoice", memo: "Tax accrued by hand",
        lines: [
          { account: "1010", debit: 3_000 },
          { account: "2100", credit: 3_000 },
        ],
      });

      // An expense with no treatment on it, which is genuinely outside the
      // return: the grouping has nothing to put it under.
      await post({
        ...D, entryDate: "2026-01-25", source: "bill", memo: "Uncoded cost",
        lines: [
          { account: "6900", debit: 40_000 },
          { account: "2000", credit: 40_000 },
        ],
      });
    });

    it("still sees a posting on the tax control account that carries no tax code", async () => {
      const r = await vatReturn({ ...D, from: "2026-01-01", to: "2026-03-31" });

      // The return can only report what it can group, so the uncoded 30.00 is
      // on no box — and the reconciliation against 2100 is the only thing that
      // can say so. A read narrowed to coded lines alone would make the two
      // agree by construction, which is exactly what this check exists to
      // disprove.
      expect(r.totalOutputVatMinor).toBe("5000");
      expect(r.reconciliation.outputVatPerLedgerMinor).toBe("8000");
      expect(r.reconciliation.outputMatches).toBe(false);
      expect(r.warnings.some((w) => /does not match account 2100/.test(w))).toBe(true);
    });

    it("leaves an expense with no treatment out of the return, as it always did", async () => {
      const r = await vatReturn({ ...D, from: "2026-01-01", to: "2026-03-31" });
      expect(box(r, "expenses", "9").amountMinor).toBe("0");
      expect(r.totalInputVatMinor).toBe("0");
      expect(r.reconciliation.inputMatches).toBe(true);
    });
  });

  /* --------------------------------------------- the registration threshold */

  describe("the registration threshold", () => {
    /**
     * Its own entity, with its own two years of books.
     *
     * The threshold is measured over a window that moves, so it is a function
     * of every supply in the ledger and of the day it is asked on. Sharing the
     * entity above — which is posted to by a dozen tests, several of which post
     * hundreds of thousands of dirhams — would make every figure below depend
     * on the order the file happens to run in.
     */
    const REG = "t-ent-vat-reg";
    const R = { orgId: ORG, entityId: REG };
    /** Every read below is as at a fixed day: the window is the whole answer. */
    const AS_OF = "2026-06-30";

    /** A sale carrying tax, posted the way an invoice posts one. */
    const sale = (entryDate: string, net: number, vat: number, code = "STANDARD_5", account = "4000") =>
      post({
        ...R, entryDate, source: "invoice", memo: `Sale ${entryDate}`,
        lines: [
          { account: "1010", debit: net + vat },
          { account, credit: net, taxCode: code, taxEmirate: "DU" },
          ...(vat === 0 ? [] : [{ account: "2100", credit: vat, taxCode: "OUTPUT_VAT", taxEmirate: "DU" }]),
        ],
      });

    beforeAll(async () => {
      await openFiscalYear({ ...R, label: "2025", startsOn: "2025-01-01" });
      await openFiscalYear({ ...R, label: "2026", startsOn: "2026-01-01" });
      await openBooks(R);

      // AED 500,000 of exempt supplies, which are not taxable supplies and
      // belong nowhere near this test. If they were counted the business would
      // have crossed the threshold in February 2025 and every figure below
      // would be wrong by half a million dirhams.
      await sale("2025-02-10", 50_000_000, 0, "EXEMPT");
      // AED 10,000 outside the twelve months the current figure covers.
      await sale("2025-05-05", 1_000_000, 50_000);
      // AED 200,000 and AED 130,000 inside it.
      await sale("2025-09-15", 20_000_000, 1_000_000);
      await sale("2026-02-20", 13_000_000, 0, "ZERO_EXPORT", "4200");
      // AED 20,000 of services bought from abroad. Article 19(2) counts what
      // the business accounts for itself towards the same threshold.
      await post({
        ...R, entryDate: "2026-04-10", source: "bill", memo: "Design work from overseas",
        lines: [
          { account: "6900", debit: 2_000_000, taxCode: "REVERSE_CHARGE" },
          { account: "2000", credit: 2_000_000 },
        ],
      });
    });

    it("measures a rolling twelve months, not a financial year", async () => {
      const t = await registrationThreshold({ ...R, asOf: AS_OF });

      // Both ends inclusive, ending on the day it was asked about.
      expect(t.from).toBe("2025-07-01");
      expect(t.to).toBe("2026-06-30");
      // 200,000 + 130,000 of supplies. The May 2025 sale is a month outside the
      // window and the exempt supplies are outside the measure altogether.
      expect(t.suppliesMinor).toBe("33000000");
      expect(t.concernedMinor).toBe("2000000");
      expect(t.totalMinor).toBe("35000000");
      expect(t.mandatoryMinor).toBe("37500000");
      expect(t.voluntaryMinor).toBe("18750000");
      expect(t.currencyDiffers).toBe(false);
    });

    it("says nothing has been crossed while no twelve months has crossed it", async () => {
      const t = await registrationThreshold({ ...R, asOf: AS_OF });
      // 350,000 against 375,000 is inside a tenth of it and over nothing.
      expect(t.standing).toBe("approaching_mandatory");
      expect(t.crossedOn).toBeNull();
      expect(t.crossedTotalMinor).toBeNull();
      expect(t.applyBy).toBeNull();
    });

    it("names the day the threshold was crossed and the day the application was due", async () => {
      // AED 50,000 more, which takes the twelve months to 2026-06-20 to
      // AED 400,000.
      await sale("2026-06-20", 5_000_000, 250_000);

      const t = await registrationThreshold({ ...R, asOf: AS_OF });
      expect(t.standing).toBe("over_mandatory");
      expect(t.totalMinor).toBe("40000000");
      expect(t.crossedOn).toBe("2026-06-20");
      expect(t.crossedTotalMinor).toBe("40000000");
      // Thirty days to apply, and not a day of it depends on when the return
      // for the quarter falls due.
      expect(t.applyBy).toBe("2026-07-20");
    });

    it("does not let a quiet quarter undo a crossing that has already happened", async () => {
      // Four months later the last twelve months are AED 200,000 — well under
      // the threshold. The obligation was triggered in June all the same, and a
      // business in this position applies to deregister rather than never
      // having had to register.
      const t = await registrationThreshold({ ...R, asOf: "2026-10-15" });
      expect(t.totalMinor).toBe("20000000");
      expect(BigInt(t.totalMinor!)).toBeLessThan(BigInt(t.mandatoryMinor));
      expect(t.standing).toBe("over_mandatory");
      expect(t.crossedOn).toBe("2026-06-20");
      expect(t.applyBy).toBe("2026-07-20");
    });

    it("refuses a date it cannot read rather than quietly using today", async () => {
      await expect(registrationThreshold({ ...R, asOf: "the fifteenth" })).rejects.toThrow(/valid date/i);
    });

    it("stops measuring once a registration is recorded, and says so rather than reporting a nil", async () => {
      await recordRegistration({
        ...R, regime: "VAT", trn: "100123456700003", frequency: "QUARTERLY", firstPeriodEndMonth: 3,
        registeredOn: "2026-07-01",
      });

      const t = await registrationThreshold({ ...R, asOf: AS_OF });
      expect(t.standing).toBe("registered");
      expect(t.registered).toBe(true);
      expect(t.trn).toBe("100123456700003");
      // Not measured, which is a different statement from nothing supplied.
      expect(t.totalMinor).toBeNull();
      expect(t.suppliesMinor).toBeNull();
      expect(t.crossedOn).toBeNull();
    });

    it("watches again once a registration has been given up", async () => {
      await recordRegistration({
        ...R, regime: "VAT", trn: "100123456700003", frequency: "QUARTERLY", firstPeriodEndMonth: 3,
        registeredOn: "2026-07-01", deregisteredOn: "2026-08-31",
      });

      // Deregistering does not put a business outside the threshold; it puts it
      // back on the near side of it.
      const t = await registrationThreshold({ ...R, asOf: "2026-10-15" });
      expect(t.registered).toBe(false);
      expect(t.standing).toBe("over_mandatory");
      expect(t.totalMinor).toBe("20000000");
    });

    /**
     * The last hop, and the one that was missing.
     *
     * Everything above proves the measure. None of it proved that anybody
     * could obtain it: the only reader in the whole product was the attention
     * list, which raises "VAT registration is now required" and links to the
     * VAT screen for the figures behind it — a screen whose route served the
     * return and nothing else. So the route is called here rather than the
     * module, over the fixture this describe has already built, because a
     * function that works and an answer a screen can reach are different facts
     * and only the second one is a product.
     */
    it("is served by the VAT route, as at the day the caller asks about", async () => {
      const res = await vatGet(new Request(
        "http://ledger.test/api/ledger/vat?entityId=t-ent-vat-reg&from=2026-10-01&to=2026-10-31&asOf=2026-10-15",
      ));
      expect(res.status).toBe(200);
      const body = await res.json();

      // The return is still the return; the threshold rides beside it.
      expect(body.netVatMinor).toBeDefined();
      expect(body.registrationThreshold.registered).toBe(false);
      expect(body.registrationThreshold.standing).toBe("over_mandatory");
      expect(body.registrationThreshold.totalMinor).toBe("20000000");
      expect(body.registrationThreshold.crossedOn).toBe("2026-06-20");
      expect(body.registrationThreshold.applyBy).toBe("2026-07-20");
      // The window the figure covers, so a screen can say which twelve months
      // it is rather than implying the period the return is for.
      expect(body.registrationThreshold.from).toBe("2025-10-16");
      expect(body.registrationThreshold.to).toBe("2026-10-15");
    });

    it("refuses a date the route cannot read rather than answering as at today", async () => {
      const res = await vatGet(new Request(
        "http://ledger.test/api/ledger/vat?entityId=t-ent-vat-reg&from=2026-10-01&to=2026-10-31&asOf=the fifteenth",
      ));
      expect(res.status).toBe(422);
      expect((await res.json()).error).toMatch(/valid date/i);
    });
  });

  describe("corrections to a return already filed", () => {
    // Its own registration, so the periods are known rather than assumed, and
    // its own months, so nothing above is disturbed.
    beforeAll(async () => {
      await recordRegistration({
        orgId: ORG, entityId: ENT, regime: "VAT",
        trn: "100000000000003", frequency: "QUARTERLY", firstPeriodEndMonth: 3,
      });
    });

    it("reports a reversal of a filed quarter, grouped by the return it belongs to", async () => {
      // A January sale carrying 12,000 of output tax, in a quarter that is then
      // filed. In April somebody reverses it. `reverse()` refuses a closed
      // period, so the correction necessarily lands in an open one and flows
      // into the CURRENT return as ordinary movement — the tax quietly moving
      // from the quarter it belonged to into the quarter somebody noticed,
      // which is the thing Article 10 exists to stop.
      const original = await post({
        orgId: ORG, entityId: ENT, entryDate: "2026-01-20", source: "invoice",
        memo: "Sale later found to be wrong",
        lines: [
          { account: "1010", debit: 252_000 },
          { account: "4000", credit: 240_000, taxCode: "STANDARD_5", taxEmirate: "DU" },
          { account: "2100", credit: 12_000, taxCode: "OUTPUT_VAT", taxEmirate: "DU" },
        ],
      });
      await recordFiling({
        orgId: ORG, entityId: ENT, periodLabel: "Jan-Mar 2026",
        filedOn: "2026-04-20", filedBy: "u-1", reference: "FTA-Q1", asOf: "2026-05-01",
      });

      const rev = await reverse({ orgId: ORG, entryId: original.id, entryDate: "2026-04-15" });

      const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-04-01", to: "2026-06-30" });
      const vd = r.voluntaryDisclosure;

      expect(vd.corrections).toHaveLength(1);
      expect(vd.corrections[0]).toMatchObject({
        reference: `${rev.series}-${rev.number}`,
        originalReference: `${original.series}-${original.number}`,
        originalPeriodLabel: "Jan-Mar 2026",
        filedOn: "2026-04-20",
        netMinor: "-12000",
      });

      // Grouped by the period the ORIGINAL belongs to, because Article 10
      // measures per return and not in aggregate.
      expect(vd.byPeriod).toHaveLength(1);
      expect(vd.byPeriod[0].label).toBe("Jan-Mar 2026");
      // 120.00 of tax is nowhere near AED 10,000.
      expect(vd.byPeriod[0].overThreshold).toBe(false);
      expect(r.warnings.find((x) => /Article 10/.test(x))).toBeUndefined();
      expect(vd.note).toMatch(/Articles 61 or 62/);
    });

    it("warns once the movement on a filed return passes AED 10,000", async () => {
      const big = await post({
        orgId: ORG, entityId: ENT, entryDate: "2026-02-10", source: "invoice",
        memo: "Large sale later found to be wrong",
        lines: [
          { account: "1010", debit: 21_000_000 },
          { account: "4000", credit: 20_000_000, taxCode: "STANDARD_5", taxEmirate: "DU" },
          { account: "2100", credit: 1_000_000, taxCode: "OUTPUT_VAT", taxEmirate: "DU" },
        ],
      });
      await reverse({ orgId: ORG, entryId: big.id, entryDate: "2026-04-16" });

      const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-04-01", to: "2026-06-30" });
      const q1 = r.voluntaryDisclosure.byPeriod.find((p) => p.label === "Jan-Mar 2026")!;
      // 10,000.00 of tax plus the 120.00 above, and the threshold is 10,000.00.
      expect(BigInt(q1.netMinor)).toBe(-1_012_000n);
      expect(q1.overThreshold).toBe(true);
      expect(q1.corrections).toBe(2);

      const w = r.warnings.find((x) => /Article 10/.test(x))!;
      expect(w).toMatch(/Jan-Mar 2026/);
      expect(w).toMatch(/20 business days/);
      // The population, never a verdict.
      expect(w).toMatch(/not a verdict/);
      expect(w).toMatch(/61 and 62/);
    });

    it("says nothing about a reversal of a period nobody has filed or closed", async () => {
      // A correction to a return that has not gone anywhere is bookkeeping.
      const open = await post({
        orgId: ORG, entityId: ENT, entryDate: "2026-08-05", source: "invoice",
        memo: "Sale corrected before the return went",
        lines: [
          { account: "1010", debit: 21_000_000 },
          { account: "4000", credit: 20_000_000, taxCode: "STANDARD_5", taxEmirate: "DU" },
          { account: "2100", credit: 1_000_000, taxCode: "OUTPUT_VAT", taxEmirate: "DU" },
        ],
      });
      await reverse({ orgId: ORG, entryId: open.id, entryDate: "2026-08-20" });

      const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-07-01", to: "2026-09-30" });
      expect(r.voluntaryDisclosure.corrections).toEqual([]);
      expect(r.voluntaryDisclosure.note).toMatch(/nothing here calls for a voluntary disclosure/);
      expect(r.warnings.find((x) => /Article 10/.test(x))).toBeUndefined();
    });

    /**
     * The threshold is AED 10,000 and the movement is in whatever the books are
     * kept in, so on a book that is not in dirhams those are two different
     * quantities. Testing one against the other at face value is not a test at
     * all — it is a coincidence of the exchange rate — and it is the boolean it
     * produces that decides whether a chip tells a business it owes the FTA a
     * disclosure. So the threshold is converted first, at the rate on file, the
     * way every other foreign amount in this ledger is converted.
     */
    it("converts the threshold into the currency the books are kept in before comparing anything with it", async () => {
      // A rate for the period being reported: one and a half units of the
      // book's currency to the dirham. Written straight to the table because
      // `setRate` refuses a rate for the book's own currency and this book
      // really is in dirhams — the currency below is the one the caller states.
      await db.fxRate.create({
        data: {
          orgId: ORG, entityId: ENT, currency: "AED",
          rate: "1.5", rateDate: new Date("2026-04-30"), source: "TEST",
        },
      });

      const from = new Date("2026-04-01T00:00:00Z");
      const to = new Date("2026-06-30T00:00:00Z");

      const inDirhams = await correctionsToFiledPeriods({ orgId: ORG, entityId: ENT, from, to, currency: "AED" });
      expect(inDirhams.currencyDiffers).toBe(false);
      // The law's own figure, applying as written, with no conversion to disclose.
      expect(inDirhams.thresholdInBookCurrencyMinor).toBe("1000000");
      expect(inDirhams.rate).toBeNull();
      expect(inDirhams.byPeriod.find((p) => p.label === "Jan-Mar 2026")!.overThreshold).toBe(true);

      const inOther = await correctionsToFiledPeriods({ orgId: ORG, entityId: ENT, from, to, currency: "USD" });
      expect(inOther.currencyDiffers).toBe(true);
      expect(Number(inOther.rate!.rate)).toBe(1.5);
      expect(inOther.rate!.rateDate).toBe("2026-04-30");
      expect(inOther.thresholdInBookCurrencyMinor).toBe("1500000");

      // 1,012,000 of movement against a threshold of 1,500,000 in the same
      // money: under it. Against the dirham figure at face value it is over —
      // the same books and the same movement, given opposite verdicts by
      // nothing but the currency the threshold happens to be written in.
      expect(inOther.byPeriod.find((p) => p.label === "Jan-Mar 2026")!.overThreshold).toBe(false);
      // Only the test changed: the figures are the same rows read the same way.
      expect(inOther.byPeriod.map((p) => p.netMinor)).toEqual(inDirhams.byPeriod.map((p) => p.netMinor));
      expect(inOther.largestMinor).toBe(inDirhams.largestMinor);
      expect(inOther.note).toMatch(/converted at 1\.5/);
      expect(inOther.note).toMatch(/2026-04-30/);
    });

    /**
     * And it converts it with the ledger's own arithmetic, not a second copy
     * of it.
     *
     * This module used to hold its own 1e9 scale and its own half-up rounding,
     * written to match `revaluation.ts` and identical to it on the day it was
     * written — which is the whole of what two copies of a rounding rule ever
     * promise. What the two of them round is the same rate applied to the same
     * books: the balances a revaluation posts, and the threshold that decides
     * whether a disclosure is owed on them. So the figure is asserted against
     * the shared conversion rather than against a number typed here, because a
     * number typed here would go on passing after they parted.
     */
    it("converts the threshold with the same arithmetic a revaluation converts a balance with", async () => {
      // Ten decimal places, which is what the column holds and the place where
      // a rate has to be rounded rather than dropped.
      const rate = "3.6712345675";
      await db.fxRate.create({
        data: {
          orgId: ORG, entityId: ENT, currency: "AED",
          rate, rateDate: new Date("2026-06-29"), source: "TEST",
        },
      });
      try {
        const inOther = await correctionsToFiledPeriods({
          orgId: ORG, entityId: ENT,
          from: new Date("2026-04-01T00:00:00Z"), to: new Date("2026-06-30T00:00:00Z"),
          currency: "EUR",
        });

        expect(inOther.rate!.rateDate).toBe("2026-06-29");
        expect(inOther.thresholdInBookCurrencyMinor)
          .toBe(convert(VOLUNTARY_DISCLOSURE_THRESHOLD_AED_MINOR, rateToScaled(rate)).toString());
      } finally {
        // The rest of this block reads the rate on file for its own periods.
        await db.fxRate.deleteMany({ where: { orgId: ORG, entityId: ENT, rateDate: new Date("2026-06-29") } });
      }
    });

    /**
     * And where the conversion cannot be made, the answer is that the test was
     * not made. Not the comparison at face value, and not silence — a period
     * that says nothing about Article 10 is read as a period that passed it.
     */
    it("says the test could not be made where no dirham rate is on file, rather than making it anyway", async () => {
      // A window that closes before the rate above is dated. A rate dated after
      // the period is not information the period had, which is the closing-rate
      // rule the revaluation applies for the same reason.
      const from = new Date("2026-04-01T00:00:00Z");
      const to = new Date("2026-04-15T00:00:00Z");

      const inDirhams = await correctionsToFiledPeriods({ orgId: ORG, entityId: ENT, from, to, currency: "AED" });
      expect(inDirhams.corrections).toHaveLength(1);
      // A dirham book needs no rate and asks for none: 120.00 is under it.
      expect(inDirhams.byPeriod[0].overThreshold).toBe(false);

      const inOther = await correctionsToFiledPeriods({ orgId: ORG, entityId: ENT, from, to, currency: "USD" });
      expect(inOther.corrections).toHaveLength(1);
      expect(inOther.thresholdInBookCurrencyMinor).toBeNull();
      expect(inOther.rate).toBeNull();
      // Not tested, which is not the same answer as under it.
      expect(inOther.byPeriod[0].overThreshold).toBeNull();
      // The threshold and the law have not changed, so both are still reported.
      expect(inOther.thresholdMinor).toBe("1000000");
      expect(inOther.note).toMatch(/no AED rate is on file as at 2026-04-15/);
      expect(inOther.note).toMatch(/not the same as their passing it/);
    });

    /**
     * The same last hop, from the other end. This describe's registration is
     * in force, which is the case the threshold answers without reading the
     * ledger at all — and the case a screen can most easily get wrong, because
     * every amount comes back null and a nil is not what null means.
     */
    it("is served by the VAT route beside the return it belongs to", async () => {
      const res = await vatGet(new Request(
        `http://ledger.test/api/ledger/vat?entityId=${ENT}&from=2026-04-01&to=2026-06-30`,
      ));
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.voluntaryDisclosure.byPeriod.length).toBeGreaterThan(0);
      expect(body.voluntaryDisclosure.currencyDiffers).toBe(false);
      expect(body.voluntaryDisclosure.thresholdMinor).toBe("1000000");

      expect(body.registrationThreshold.standing).toBe("registered");
      expect(body.registrationThreshold.trn).toBe("100000000000003");
      // Not measured, which is a different statement from nothing supplied.
      expect(body.registrationThreshold.totalMinor).toBeNull();
      expect(body.registrationThreshold.suppliesMinor).toBeNull();
      // The dirham thresholds are quoted all the same: they are what the
      // figure would have been measured against.
      expect(body.registrationThreshold.mandatoryMinor).toBe("37500000");
    });

    it("refuses a request that names no period at all", async () => {
      const res = await vatGet(new Request(`http://ledger.test/api/ledger/vat?entityId=${ENT}`));
      expect(res.status).toBe(400);
    });

    /**
     * The same absence one level up. A return that is silent about Article 10
     * is a return its preparer reads as clear of it, and a test that could not
     * be made has cleared nothing — so the return says which of the two it is.
     *
     * Last in this block on purpose: the currency is read off the book rather
     * than passed in, so reaching the branch means keeping these books in
     * something other than dirhams for the length of one call.
     */
    it("warns on the return itself when the threshold could not be brought into the books' currency", async () => {
      await db.fxRate.deleteMany({ where: { orgId: ORG, entityId: ENT } });
      await db.book.updateMany({
        where: { orgId: ORG, entityId: ENT, code: "PRIMARY" },
        data: { functionalCurrency: "USD" },
      });
      try {
        const r = await vatReturn({ orgId: ORG, entityId: ENT, from: "2026-04-01", to: "2026-06-30" });
        expect(r.voluntaryDisclosure.byPeriod.length).toBeGreaterThan(0);
        expect(r.voluntaryDisclosure.byPeriod.every((p) => p.overThreshold === null)).toBe(true);

        const w = r.warnings.find((x) => /could not be established/.test(x))!;
        expect(w).toMatch(/Jan-Mar 2026/);
        expect(w).toMatch(/kept in USD/);
        expect(w).toMatch(/no AED rate is on file as at 2026-06-30/);
        // And it does not also announce a threshold nobody managed to apply.
        expect(r.warnings.find((x) => /moving the tax due/.test(x))).toBeUndefined();
      } finally {
        await db.book.updateMany({
          where: { orgId: ORG, entityId: ENT, code: "PRIMARY" },
          data: { functionalCurrency: "AED" },
        });
      }
    });
  });
});

/**
 * The last hop, which is the one that keeps being missed.
 *
 * `registrationThreshold` was computed, tested and correct for as long as it
 * has existed, and the only thing in the product that read it was the
 * attention list — which raises "VAT registration is now required", links to
 * this screen for the figures behind it, and until now sent the reader to a
 * screen that did not carry them. A capability that is proved by a unit test
 * and reachable from nothing is not a capability, and no test in this file
 * could tell the difference, because every one of them called the module
 * directly.
 *
 * So this reads the source of the route and the screen and asks the question a
 * person would: does the answer get all the way to somebody. It is a weaker
 * check than rendering the screen and a far stronger one than none.
 */
describe("the VAT screen shows what the VAT route serves", () => {
  const read = (path: string) => {
    expect(existsSync(path), `${path} is missing`).toBe(true);
    return readFileSync(path, "utf8");
  };

  const ROUTE = "src/app/api/ledger/vat/route.ts";
  const SCREEN = "src/app/(app)/accounting/vat/page.tsx";

  /** The screen and every ledger component it hands work to. */
  const screenAndParts = () => {
    const screen = read(SCREEN);
    const parts = [...screen.matchAll(/from "@\/components\/ledger\/([a-z0-9-]+)"/g)].map((m) => {
      const base = `src/components/ledger/${m[1]}`;
      return read(existsSync(`${base}.tsx`) ? `${base}.tsx` : `${base}.ts`);
    });
    return [screen, ...parts].join("\n");
  };

  it("carries the registration threshold from the module to the screen", () => {
    const get = read(ROUTE).slice(read(ROUTE).indexOf("export async function GET"));
    expect(get.length).toBeGreaterThan(0);
    expect(get, "the VAT route no longer serves the registration threshold").toMatch(/registrationThreshold/);

    expect(screenAndParts(), "the VAT screen reads the return but not the threshold beside it")
      .toMatch(/registrationThreshold/);
  });

  it("says a figure that was not measured was not measured, rather than printing a nought", () => {
    // For a registered entity the module returns null for every amount, which
    // means "the ledger was not read" and not "nothing was supplied". A screen
    // that renders null as 0.00 turns an unasked question into a false answer.
    const parts = screenAndParts();
    expect(parts).toMatch(/totalMinor === null/);
    expect(parts).toMatch(/not measured/);
  });

  it("does not restate the Article 10 threshold as a bare dirham figure", () => {
    /*
     * `correctionsToFiledPeriods` converts AED 10,000 into the currency the
     * books are kept in and tests the movement against that, so the screen has
     * two figures to render and neither of them is a constant it can type. A
     * screen that printed "over AED 10,000" beside a figure in another currency
     * would assert a comparison nobody made.
     */
    const screen = read(SCREEN);
    expect(screen).toMatch(/thresholdMinor/);
    expect(screen).toMatch(/thresholdInBookCurrencyMinor/);
    expect(screen).toMatch(/currencyDiffers/);
    expect(screen, "the screen hard-codes the dirham threshold instead of rendering the one it was sent")
      .not.toMatch(/AED\s*10,000/);
  });

  it("renders a threshold test that could not be made as one that was not made", () => {
    /*
     * `overThreshold` is null where no rate could be found to convert the
     * threshold with. A screen that reads it as a boolean renders that null as
     * "under it" — the reassuring answer, and the one the module went to some
     * trouble not to give.
     */
    const screen = read(SCREEN);
    expect(screen, "the screen treats an untested period as a period that passed the test")
      .toMatch(/overThreshold === null/);
    expect(screen).toMatch(/not tested/);
  });
});

/**
 * One rounding rule, in one place.
 *
 * The behaviour is covered above; this is the shape of the code that keeps it
 * coverable. `vat.ts` reimplemented the scale and the half-up rounding that
 * `revaluation.ts` already had, because those were not exported — two copies
 * that agreed until one of them was corrected, converting the two figures that
 * have to agree: the closing rate a revaluation posts at, and the Article 10
 * threshold a voluntary disclosure turns on.
 */
describe("the VAT return shares the ledger's rate arithmetic rather than copying it", () => {
  const src = readFileSync("src/lib/server/ledger/vat.ts", "utf8");

  it("imports the conversion from the module that owns it", () => {
    expect(src, "vat.ts has stopped importing the rate arithmetic it shares with revaluation.ts")
      .toMatch(/import \{[^}]*\brateToScaled\b[^}]*\bconvert\b[^}]*\} from "\.\/revaluation"/);
  });

  it("keeps no scale of its own for a rate to be applied at", () => {
    expect(src, "a second 1e9 rate scale has appeared in vat.ts — two of them agree only until one is edited")
      .not.toMatch(/1_000_000_000n|1000000000n/);
  });
});
