import { getRecord, listRecords, putRecord } from "@/lib/server/store";
import { buildInvoiceFromApi, type ApiInvoiceInput } from "@/lib/server/invoice-build";
import { runSendPipeline } from "@/lib/server/send";
import { validateInvoice } from "@/lib/domain/validation";
import { usageSummary } from "@/lib/server/billing";
import { TAX_PROFILES } from "@/lib/domain/tax";
import type { Customer, Entity, Invoice } from "@/lib/domain/types";

/**
 * ARKS capabilities exposed as MCP tools. Each handler runs with an authenticated
 * tenant — the orgId behind the bearer token, whether that was a workspace API
 * key or an OAuth access token — reusing the exact same server logic as the
 * public REST API, so an AI client and a script behave identically.
 *
 * Identically includes the refusals. A tool that quietly worked round a control
 * the REST API enforces would make the assistant the way past it: the buyer's
 * address, the AED conversion on a foreign-currency invoice and the customer's
 * credit limit all answer here exactly as they answer there.
 */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * `actorId` is the person the transport authenticated, where it authenticated
   * one. An OAuth sign-in names a user; a workspace API key names nobody, and
   * is left undefined rather than filled in with something plausible. Only the
   * credit override reads it, and it is the difference between an override
   * somebody can be held to and one nobody can.
   */
  handler: (orgId: string, args: Record<string, unknown>, actorId?: string | null) => Promise<unknown>;
}

const TAX_CODES = Object.keys(TAX_PROFILES);

const lineSchema = {
  type: "object",
  properties: {
    description: { type: "string" },
    qty: { type: "number", description: "Quantity" },
    unitPriceMinor: { type: "integer", description: "Unit price in minor units (fils; 1 AED = 100)" },
    taxProfileCode: { type: "string", enum: TAX_CODES, description: "Defaults to STANDARD_5" },
    unitCode: { type: "string", description: "UN/ECE unit code, default C62 (each)" },
  },
  required: ["description", "qty", "unitPriceMinor"],
};

/**
 * The buyer's address. Required on a tax invoice, not decorative: BR-08 and
 * BR-10 make the customer's postal address group mandatory and Article 59(1)(c)
 * of the Executive Regulation asks for it on the face of the document, so a
 * payload without one builds a draft that validation refuses to send.
 */
const addressSchema = {
  type: "object",
  properties: {
    street: { type: "string" },
    additional: { type: "string" },
    city: { type: "string" },
    emirate: { type: "string", description: "UAE emirate, for an address in the UAE" },
    poBox: { type: "string" },
    country: { type: "string", description: "ISO country code, e.g. AE" },
  },
  required: ["country"],
};

const buyerSchema = {
  type: "object",
  properties: {
    nameEn: { type: "string" },
    nameAr: { type: "string" },
    trn: { type: "string", description: "15-digit UAE tax registration number" },
    peppolId: { type: "string", description: "Peppol participant id, e.g. 0235:100..." },
    email: { type: "string" },
    phone: { type: "string" },
    address: addressSchema,
  },
  required: ["nameEn", "address"],
};

/**
 * The rate a foreign-currency document converts to dirhams at.
 *
 * Article 69 of Federal Decree-Law 8/2017 requires the tax on it to be stated
 * in AED and Article 59(1)(k) of the Executive Regulation requires the
 * converted figure and the rate to appear on the invoice — so an invoice in
 * anything but AED that charges tax cannot be sent without this.
 */
const fxSchema = {
  type: "object",
  properties: {
    rateToAED: { type: "string", description: "Units of AED per unit of the invoice currency, e.g. \"3.6725\"" },
    source: { type: "string", enum: ["CBUAE", "MANUAL"], description: "Where the rate came from; anything else is recorded as MANUAL" },
    rateDate: { type: "string", description: "The day the rate is for; defaults to the supply date, which is the day Article 69 fixes" },
  },
  required: ["rateToAED"],
};

/**
 * What a caller says when it means to send over a credit refusal.
 *
 * The same words on both tools that transmit, because the refusal reaches them
 * both the same way: sending a draft finalises it, and finalising is where the
 * customer's limit is checked.
 */
const creditOverrideSchema = {
  type: "string",
  description:
    "Send over a credit refusal, on a reason that is recorded on the invoice's timeline with the limit, the " +
    "exposure and the grounds. An override has to be somebody's: it is taken only where this connection " +
    "authenticated a person, and only where that person holds the grant that releases credit holds. A workspace " +
    "API key authenticates a workspace and names nobody, so an override sent with one is refused and says so.",
};

function compactInvoice(i: Invoice) {
  return {
    id: i.id,
    number: i.number,
    docType: i.docType,
    status: i.lifecycleStatus,
    exchangeStatus: i.exchangeStatus,
    reportingStatus: i.reportingStatusC2,
    buyer: i.buyer?.nameEn,
    currency: i.currency,
    totalMinor: i.totals?.taxInclusiveMinor,
    paymentStatus: i.paymentStatus,
    issueDate: i.issueDate,
    dueDate: i.dueDate,
  };
}

export const MCP_TOOLS: McpTool[] = [
  {
    name: "list_entities",
    description:
      "List the businesses (entities) in this ARKS workspace. Use an entity's id as `entityId` in other tools.",
    inputSchema: { type: "object", properties: {} },
    async handler(orgId) {
      const entities = await listRecords<Entity>(orgId, "entities");
      return entities.map((e) => ({
        id: e.id,
        legalNameEn: e.legalNameEn,
        legalNameAr: e.legalNameAr,
        trn: e.trn,
        defaultCurrency: e.defaultCurrency,
        einvoicingStatus: e.einvoicingStatus,
      }));
    },
  },
  {
    name: "list_customers",
    description: "List customers, optionally scoped to one entity.",
    inputSchema: {
      type: "object",
      properties: { entityId: { type: "string" } },
    },
    async handler(orgId, args) {
      const entityId = typeof args.entityId === "string" ? args.entityId : undefined;
      const customers = await listRecords<Customer>(orgId, "customers", entityId ? { entityId } : undefined);
      return customers.map((c) => ({
        id: c.id,
        displayName: c.displayName,
        trn: c.trn,
        peppolId: c.peppolId,
        participantStatus: c.participantStatus,
        email: c.emails?.[0],
      }));
    },
  },
  {
    name: "list_invoices",
    description:
      "List invoices (compact). Optional filters: entityId, and status (DRAFT, READY, SENT, DELIVERED, COMPLETED, FAILED, CANCELLED).",
    inputSchema: {
      type: "object",
      properties: {
        entityId: { type: "string" },
        status: { type: "string" },
      },
    },
    async handler(orgId, args) {
      const entityId = typeof args.entityId === "string" ? args.entityId : undefined;
      const status = typeof args.status === "string" ? args.status : undefined;
      let invoices = await listRecords<Invoice>(orgId, "invoices", entityId ? { entityId } : undefined);
      if (status) invoices = invoices.filter((i) => i.lifecycleStatus === status);
      invoices.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
      return invoices.slice(0, 100).map(compactInvoice);
    },
  },
  {
    name: "get_invoice",
    description: "Fetch one full invoice by id, including line items, totals, timeline status and payment state.",
    inputSchema: {
      type: "object",
      properties: { invoiceId: { type: "string" } },
      required: ["invoiceId"],
    },
    async handler(orgId, args) {
      const id = String(args.invoiceId ?? "");
      const invoice = await getRecord<Invoice>(orgId, "invoices", id);
      if (!invoice) throw new Error(`Invoice ${id} not found`);
      return invoice;
    },
  },
  {
    name: "validate_invoice",
    description:
      "Validate an invoice payload WITHOUT saving it. Returns whether it can be sent, any blocking/warning issues, computed totals and the derived document type. Use before create_invoice to check for problems.",
    inputSchema: {
      type: "object",
      properties: {
        entityId: { type: "string" },
        currency: { type: "string" },
        fx: fxSchema,
        buyer: buyerSchema,
        lines: { type: "array", items: lineSchema },
      },
      required: ["entityId", "lines"],
    },
    async handler(orgId, args) {
      const entity = await getRecord<Entity>(orgId, "entities", String(args.entityId ?? ""));
      if (!entity) throw new Error("Entity not found");
      const invoice = buildInvoiceFromApi(entity, args as unknown as ApiInvoiceInput);
      const r = validateInvoice(invoice);
      return { canSend: r.canSend, issues: r.issues, totals: invoice.totals, docType: invoice.docType };
    },
  },
  {
    name: "create_invoice",
    description:
      "Create a UAE-compliant invoice. Amounts are integer minor units (fils). Totals, VAT per category and document type are computed automatically. The buyer needs an address — a tax invoice has to carry one — and an invoice in any currency but AED needs `fx`, without which its tax cannot be stated in AED. Set `send: true` to also transmit it to the FTA/Peppol network (validate first); a send can be refused on the customer's credit limit, and `sendError` says so and leaves the invoice as a draft. Returns the created invoice.",
    inputSchema: {
      type: "object",
      properties: {
        entityId: { type: "string", description: "The billing business — see list_entities" },
        number: { type: "string", description: "Invoice number; omit to leave blank for a draft" },
        currency: { type: "string", description: "Defaults to the entity's currency" },
        fx: fxSchema,
        buyer: buyerSchema,
        lines: { type: "array", items: lineSchema },
        notes: { type: "string" },
        send: { type: "boolean", description: "Transmit after creating" },
        creditOverrideReason: creditOverrideSchema,
      },
      required: ["entityId", "buyer", "lines"],
    },
    async handler(orgId, args, actorId) {
      const entity = await getRecord<Entity>(orgId, "entities", String(args.entityId ?? ""));
      if (!entity) throw new Error("Entity not found");
      const invoice = buildInvoiceFromApi(entity, args as unknown as ApiInvoiceInput);
      await putRecord(orgId, "invoices", invoice);
      if (args.send === true) {
        const outcome = await runSendPipeline(orgId, invoice.id, {
          actorId: actorId ?? null,
          creditOverrideReason: typeof args.creditOverrideReason === "string" ? args.creditOverrideReason : null,
        });
        if (!outcome.ok) return { invoice, sendError: outcome.error, issues: outcome.issues, simulated: outcome.simulated };
        return { invoice: outcome.invoice, blocked: outcome.blocked, simulated: outcome.simulated };
      }
      return { invoice };
    },
  },
  {
    name: "send_invoice",
    description:
      "Send an existing invoice: validate → generate PINT AE UBL + Tax Data Document → transmit the exchange leg to the buyer and the reporting leg to the FTA. Sending a draft finalises it, which is where the customer's credit limit is checked, so this can come back refused with the limit, what they already carry and where this document would take them. Returns the updated invoice with its new status.",
    inputSchema: {
      type: "object",
      properties: {
        invoiceId: { type: "string" },
        creditOverrideReason: creditOverrideSchema,
      },
      required: ["invoiceId"],
    },
    async handler(orgId, args, actorId) {
      const outcome = await runSendPipeline(orgId, String(args.invoiceId ?? ""), {
        actorId: actorId ?? null,
        creditOverrideReason: typeof args.creditOverrideReason === "string" ? args.creditOverrideReason : null,
      });
      if (!outcome.ok) throw new Error(outcome.error ?? "Send failed");
      /* `simulated` says the acceptance was written by this deployment's own
       * driver rather than by a gateway. An assistant reporting the result to a
       * person has to repeat that qualifier, and it cannot read the deployment's
       * environment to find it out for itself. */
      return { invoice: outcome.invoice, blocked: outcome.blocked, simulated: outcome.simulated };
    },
  },
  {
    name: "get_usage",
    description:
      "Get this year's billable-exchange usage and plan allowance for an entity (used, included, remaining, overage). " +
      "An entityId this workspace does not have is an error rather than a count of nothing, so a nought here is a real one.",
    inputSchema: {
      type: "object",
      properties: { entityId: { type: "string" } },
      required: ["entityId"],
    },
    async handler(orgId, args) {
      return usageSummary(orgId, String(args.entityId ?? ""));
    },
  },
];

export const MCP_TOOL_BY_NAME = new Map(MCP_TOOLS.map((t) => [t.name, t]));
