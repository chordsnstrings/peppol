import { prisma } from "./prisma";
import { getRecord } from "./store";
import { includedFor, isPlanCode, type PlanCode } from "@/lib/domain/billing";
import type { Entity } from "@/lib/domain/types";

/**
 * Server-side billing meter. Usage is a COUNT over UsageEvent rows (one per
 * billable exchange, idempotent per invoice), so it can't drift from reality the
 * way a client-side invoice count could.
 */

export function currentBillingYear(): number {
  return new Date().getUTCFullYear();
}

/** Record a billable exchange. Idempotent per (invoiceId, kind) — safe to call on re-send. */
export async function recordExchange(orgId: string, entityId: string, invoiceId: string): Promise<void> {
  try {
    await prisma.usageEvent.create({
      data: { orgId, entityId, invoiceId, kind: "EXCHANGE", year: currentBillingYear() },
    });
  } catch (e) {
    // Unique violation on (invoiceId, kind) → already counted; ignore.
    if ((e as { code?: string }).code !== "P2002") throw e;
  }
}

/** Billable exchanges used by one entity in a given year (defaults to this year). */
export async function usageFor(orgId: string, entityId: string, year = currentBillingYear()): Promise<number> {
  return prisma.usageEvent.count({ where: { orgId, entityId, year } });
}

export async function getPlan(orgId: string): Promise<PlanCode> {
  const row = await prisma.orgBilling.findUnique({ where: { orgId } });
  return row && isPlanCode(row.plan) ? row.plan : "FREE_MANDATE";
}

export async function setPlan(orgId: string, plan: PlanCode): Promise<void> {
  await prisma.orgBilling.upsert({
    where: { orgId },
    create: { orgId, plan },
    update: { plan },
  });
}

export interface UsageSummary {
  entityId: string;
  year: number;
  used: number;
  included: number;
  plan: PlanCode;
  remaining: number;
  overage: number;
}

/** Effective allowance for an org: an operator comp override, else the plan's. */
export async function effectiveAllowance(orgId: string): Promise<{ plan: PlanCode; included: number; override: number | null }> {
  const row = await prisma.orgBilling.findUnique({ where: { orgId } });
  const plan = row && isPlanCode(row.plan) ? row.plan : "FREE_MANDATE";
  const override = row?.allowanceOverride ?? null;
  return { plan, included: override ?? includedFor(plan), override };
}

/**
 * An entityId this workspace does not have — a typo, or one belonging to
 * somebody else's. It carries a status, which is how `handleError` answers 404
 * on both usage routes without either of them knowing about this class; the MCP
 * tool reports the message.
 */
export class UnknownEntityError extends Error {
  status = 404;
  constructor(message = "Entity not found") {
    super(message);
    this.name = "UnknownEntityError";
  }
}

/**
 * The meter for one entity, checked to be this workspace's before the answer
 * counts as one.
 *
 * The count is a `where` over UsageEvent, and an entityId nobody here
 * recognises simply matches no rows — so without this the reply to a foreign or
 * mistyped id was a confident `used: 0` against the caller's own allowance,
 * which reads as a fact about their billing and is nothing of the kind. The
 * check belongs here rather than at each door: `/api/v1/usage` had it, the
 * app's own route and the MCP `get_usage` tool did not, and a control that
 * three callers each have to remember is a control two of them will forget.
 */
export async function usageSummary(orgId: string, entityId: string): Promise<UsageSummary> {
  const year = currentBillingYear();
  const [entity, used, alw] = await Promise.all([
    getRecord<Entity>(orgId, "entities", entityId),
    usageFor(orgId, entityId, year),
    effectiveAllowance(orgId),
  ]);
  if (!entity) throw new UnknownEntityError();
  const { plan, included } = alw;
  return {
    entityId,
    year,
    used,
    included,
    plan,
    remaining: Math.max(0, included - used),
    overage: Math.max(0, used - included),
  };
}
