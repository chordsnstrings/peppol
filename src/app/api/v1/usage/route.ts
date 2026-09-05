import { json, handleError } from "@/lib/server/http";
import { authenticateApiKey } from "@/lib/server/api-key";
import { usageSummary } from "@/lib/server/billing";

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
 * The entity is confirmed to be this workspace's before the count means
 * anything: `usageSummary` counts rows against an id, and an id nobody
 * recognises has no rows, so an entity from another workspace or a typo would
 * otherwise come back as a confident `"used": 0` that a client cannot tell from
 * a quiet month. That check was here, on the one route that thought to make it,
 * while the app's own route and the MCP tool answered nought; it belongs to the
 * meter now, which is why nothing below looks the entity up and an unknown one
 * still leaves here as a 404.
 */
export async function GET(req: Request) {
  try {
    const { orgId } = await authenticateApiKey(req);
    const entityId = new URL(req.url).searchParams.get("entityId");
    if (!entityId) return json({ error: "entityId is required" }, 400);

    return json(await usageSummary(orgId, entityId));
  } catch (e) {
    return handleError(e);
  }
}
