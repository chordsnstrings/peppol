import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { includedFor, isPlanCode, MANDATE_FREE_FLOOR, PLAN_BY_CODE } from "@/lib/domain/billing";
import { createApiKey } from "@/lib/server/api-key";
import { recordExchange } from "@/lib/server/billing";
import { GET as usageGet } from "@/app/api/v1/usage/route";

/**
 * The app's own meter route authenticates a browser session, and a route
 * handler is a function from a Request to a Response — so the only thing
 * between a test and one is who is asking.
 */
const seat = vi.hoisted(() => ({ orgId: "t-org-usage", userId: "u-usage" }));
vi.mock("@/lib/server/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/session")>();
  return { ...actual, requireSession: async () => ({ orgId: seat.orgId, userId: seat.userId }) };
});

import { GET as appUsageGet } from "@/app/api/usage/route";
import { MCP_TOOL_BY_NAME } from "@/lib/mcp/tools";

describe("billing plans", () => {
  it("includes the mandate floor for the free plan", () => {
    expect(includedFor("FREE_MANDATE")).toBe(MANDATE_FREE_FLOOR);
  });
  it("scales the allowance for paid plans", () => {
    expect(includedFor("GROWTH")).toBe(2400);
    expect(includedFor("SCALE")).toBe(12000);
  });
  it("never drops below the mandate floor", () => {
    expect(includedFor("STARTER")).toBeGreaterThanOrEqual(MANDATE_FREE_FLOOR);
  });
  it("validates plan codes", () => {
    expect(isPlanCode("GROWTH")).toBe(true);
    expect(isPlanCode("bogus")).toBe(false);
  });
  it("exposes prices in minor units", () => {
    expect(PLAN_BY_CODE.FREE_MANDATE.priceMinor).toBe(0);
    expect(PLAN_BY_CODE.GROWTH.priceMinor).toBeGreaterThan(0);
  });
});

const db = new PrismaClient();
const d = process.env.DATABASE_URL ? describe : describe.skip;

const ORG = "t-org-usage";
const ENT = "t-ent-usage";

async function wipe() {
  await db.$transaction([
    db.$executeRawUnsafe(`DELETE FROM "UsageEvent" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "ApiKey" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "OrgBilling" WHERE "orgId" = '${ORG}'`),
    db.$executeRawUnsafe(`DELETE FROM "Record" WHERE "orgId" = '${ORG}'`),
  ]);
}

/**
 * The meter, over the credential the documentation tells an integrator to use.
 *
 * `docs/api.md` sent API-key clients to `GET /api/usage` for the billing meter
 * and that route authenticates a browser session, so every integration that
 * followed the documentation got a 401 on the one figure that says whether the
 * next send will be charged for. Nothing caught it because nothing in this
 * suite had ever called the endpoint the documentation named — a documented
 * endpoint is part of the product whether or not a test has been near it.
 */
d("the billing meter over the public API", () => {
  let key = "";

  beforeAll(async () => {
    await wipe();
    await db.record.create({
      data: {
        id: ENT, orgId: ORG, store: "entities", entityId: ENT,
        data: JSON.stringify({ id: ENT, orgId: ORG, legalNameEn: "Meter Test FZE" }),
      },
    });
    // Two transmissions on two invoices, which is two billable exchanges.
    await recordExchange(ORG, ENT, "inv-meter-1");
    await recordExchange(ORG, ENT, "inv-meter-2");
    // The same invoice again: a re-send is not a second exchange, and the
    // figure the API serves has to agree with the one the app bills on.
    await recordExchange(ORG, ENT, "inv-meter-2");
    key = (await createApiKey(ORG, "Integration")).plaintext;
  });
  afterAll(async () => {
    await wipe();
    await db.$disconnect();
  });

  const get = (query: string, headers: Record<string, string> = {}) =>
    usageGet(new Request(`http://localhost/api/v1/usage${query}`, { headers }));

  it("answers a key with this year's meter for the entity", async () => {
    const res = await get(`?entityId=${ENT}`, { authorization: `Bearer ${key}` });
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body).toMatchObject({
      entityId: ENT,
      used: 2,
      included: MANDATE_FREE_FLOOR,
      plan: "FREE_MANDATE",
      remaining: MANDATE_FREE_FLOOR - 2,
      overage: 0,
    });
    expect(body.year).toBe(new Date().getUTCFullYear());
  });

  it("refuses a request carrying no key, and says what to send", async () => {
    const res = await get(`?entityId=${ENT}`);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toMatch(/Authorization: Bearer/);
  });

  it("refuses a revoked key", async () => {
    const revoked = await createApiKey(ORG, "Retired integration");
    await db.apiKey.update({ where: { id: revoked.view.id }, data: { revokedAt: new Date() } });

    const res = await get(`?entityId=${ENT}`, { authorization: `Bearer ${revoked.plaintext}` });
    expect(res.status).toBe(401);
  });

  it("asks for the entity rather than metering the whole workspace", async () => {
    const res = await get("", { authorization: `Bearer ${key}` });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/entityId/);
  });

  it("answers 404 for an entity this workspace does not have, not a reading of nought", async () => {
    // The meter counts rows against an id, and an id nobody recognises has no
    // rows — so without the lookup a typo comes back as a confident "used: 0"
    // that a client cannot tell from a quiet month.
    const res = await get("?entityId=ent-nobody-has", { authorization: `Bearer ${key}` });
    expect(res.status).toBe(404);
  });

  /**
   * The same question at the other two doors.
   *
   * The lookup above lived in the route that made it, so the app's own route
   * and the MCP `get_usage` tool — which read the same meter, with the same
   * argument, for the same figure — each answered a foreign or mistyped id with
   * a confident nought against the caller's own allowance. A control that three
   * callers have to remember separately is a control two of them will forget,
   * so it is the meter's now and these ask all three.
   */
  it("says so on the app's own route as well, which reads the same meter", async () => {
    const known = await appUsageGet(new Request(`http://localhost/api/usage?entityId=${ENT}`));
    expect(known.status).toBe(200);
    expect((await known.json()).used).toBe(2);

    const unknown = await appUsageGet(new Request("http://localhost/api/usage?entityId=ent-nobody-has"));
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error).toMatch(/not found/i);
  });

  it("refuses the MCP tool an entity this workspace does not have, rather than metering nothing", async () => {
    const usage = MCP_TOOL_BY_NAME.get("get_usage")!;

    // The tool's answer for an entity that is this workspace's is unchanged.
    expect(await usage.handler(ORG, { entityId: ENT })).toMatchObject({ entityId: ENT, used: 2 });

    // And an assistant asking about an id nobody here has is told so. A "used:
    // 0" would be repeated to a person as a fact about their own billing.
    await expect(usage.handler(ORG, { entityId: "ent-nobody-has" })).rejects.toThrow(/not found/i);
  });
});

/**
 * And the documentation itself, checked against the routes it names.
 *
 * The defect this covers was not in any endpoint: every one of them worked. It
 * was that `docs/api.md` pointed a bearer-key client at a route that takes a
 * browser session, and no test could see it because no test read the document.
 * So this reads it, and asks of every endpoint it advertises whether that route
 * exists and takes the credential the page opens by telling the caller to send.
 */
describe("docs/api.md advertises endpoints that exist and take an API key", () => {
  const docs = readFileSync("docs/api.md", "utf8");

  /** `### \`GET /api/v1/usage\`` → the method and the path it names. */
  const advertised = [...docs.matchAll(/^### `(GET|POST|PUT|PATCH|DELETE) (\/api\/v1\/[^`]+)`/gm)]
    .map((m) => ({ method: m[1], path: m[2] }));

  it("advertises the endpoints this file expects to check", () => {
    expect(advertised.length).toBeGreaterThan(1);
    // The meter among them: the figure an integration needs before it sends,
    // and the one the documentation used to send it to a session route for.
    expect(advertised).toContainEqual({ method: "GET", path: "/api/v1/usage" });
  });

  it.each(advertised)("$method $path is a route that authenticates an API key", ({ method, path }) => {
    // `:id` in the documentation is `[id]` on disk — the same segment, written
    // the way each audience writes it.
    const file = `src/app${path.replace(/:([A-Za-z]+)/g, "[$1]")}/route.ts`;
    expect(existsSync(file), `${path} is documented and ${file} does not exist`).toBe(true);

    const source = readFileSync(file, "utf8");
    expect(source, `${path} is documented but exports no ${method}`)
      .toMatch(new RegExp(`export async function ${method}\\b`));
    expect(source, `${path} is documented as taking a bearer key and authenticates something else`)
      .toMatch(/authenticateApiKey/);
  });
});

/**
 * And `docs/mcp.md`, checked against the endpoint whose behaviour it states.
 *
 * That page told readers, in bold, that no override sent through a tool was
 * ever accepted. It was true of an endpoint that handed each tool the tenant
 * and dropped the person behind the token; it stopped being true the day the
 * endpoint started passing the user id an OAuth access token has always
 * carried. Nothing noticed, because the sentence lived in a file no test had
 * opened — and a document that confidently states the opposite of the code is
 * worse than one that says nothing, because somebody reads it instead of trying
 * it. So this reads both and asks whether they still agree.
 */
describe("docs/mcp.md describes the credit override the MCP endpoint applies", () => {
  const doc = readFileSync("docs/mcp.md", "utf8");
  const route = readFileSync("src/app/api/mcp/route.ts", "utf8");

  /** The section that makes the claim, from its heading to the next one. */
  const start = doc.indexOf("## Credit refusals and the override");
  const rest = start === -1 ? "" : doc.slice(start + 1);
  const end = rest.indexOf("\n## ");
  const section = end === -1 ? rest : rest.slice(0, end);

  it("still has the section the rest of this block reads", () => {
    expect(start, "docs/mcp.md no longer has a section on the credit override").toBeGreaterThan(-1);
  });

  it("threads the person an OAuth sign-in names all the way to the tool", () => {
    // The two halves of it: the token's user id becomes the caller's actor, and
    // the actor reaches the handler. Either one missing and the document's
    // account of a signed-in person overriding is fiction again.
    expect(route, "the endpoint no longer takes the actor from the access token")
      .toMatch(/actorId:\s*jwt\.userId/);
    expect(route, "the endpoint no longer passes the actor to the tool")
      .toMatch(/tool\.handler\([^)]*actorId/);
    // And a key still names nobody, which is what makes the refusal below real.
    expect(route, "an API-key caller is being given an actor from somewhere").toMatch(/actorId:\s*null/);
  });

  it("does not tell the reader that an override can never be accepted", () => {
    expect(section, "the endpoint passes the person, and the document still refuses every override")
      .not.toMatch(/no override[^.]*(is|are) accepted/i);
  });

  it("separates the sign-in that names a person from the one that does not", () => {
    expect(section, "the document does not say an OAuth sign-in can override").toMatch(/OAuth/);
    expect(section, "the document does not name the grant an override is checked against")
      .toMatch(/ar\.credit_hold/);
    expect(section, "the document does not say what happens on a workspace API key").toMatch(/API key/);
    // The refusal a key still gets, quoted as the endpoint words it.
    expect(section).toMatch(/nobody to hold/);
    // And the figures that come back with either refusal: the sale was stopped
    // by the customer's credit, which is true whichever way the caller signed in.
    expect(section).toMatch(/limit/);
  });
});
