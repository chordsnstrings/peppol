import { json, handleError } from "@/lib/server/http";
import { authenticateApiKey } from "@/lib/server/api-key";
import { getRecord } from "@/lib/server/store";
import { usageSummary } from "@/lib/server/billing";
import type { Entity } from "@/lib/domain/types";

export const runtime = "nodejs";

/**
 * GET /api/v1/usage — this year's billable exchanges for one entity, against
 * the allowance they are counted towards.
 *
 * The meter has always been readable, and never by the caller the documentation
 * sent to it. `GET /api/usage` authenticates a browser session, so an
 * integration following `docs/api.md` presented its key and got a 401 on the
 * one figure that tells it whether the next send will be charged for — and the
 * MCP `get_usage` tool has been serving exactly this to a token-authenticated
 * client the whole time. So this is that read, behind the credential the rest
 * of `/api/v1` already uses; the app's own route is left alone for the screen
 * it serves.
 *
 * The entity is looked up before the count, which the meter itself does not do:
 * `usageSummary` counts rows against an id and an id nobody recognises has no
 * rows, so an entity from another workspace or a typo would come back as a
 * confident `"used": 0`. A client cannot tell that from a quiet month.
 */
export async function GET(req: Request) {
  try {
    const { orgId } = await authenticateApiKey(req);
    const entityId = new URL(req.url).searchParams.get("entityId");
    if (!entityId) return json({ error: "entityId is required" }, 400);

    const entity = await getRecord<Entity>(orgId, "entities", entityId);
    if (!entity) return json({ error: "Entity not found" }, 404);

    return json(await usageSummary(orgId, entityId));
  } catch (e) {
    return handleError(e);
  }
}
