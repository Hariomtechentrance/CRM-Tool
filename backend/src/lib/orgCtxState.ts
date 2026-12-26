import { MemberRole } from "@prisma/client";
import { prisma } from "./prisma";
import { cachedLoad, dropCached } from "./cache";

// Short-lived cache of (org active? / member active+role?) so this doesn't
// cost DB round trips on EVERY authenticated request across the whole app —
// same idea and TTL as auth.ts's usersec cache. A role change or removal
// takes up to this TTL to take effect instead of immediately (unless the
// change calls invalidateOrgCtxState); that trade is already made the same
// way for account deactivation in auth.ts.
//
// Lives here rather than in middleware/orgContext.ts so authenticate() can
// start this lookup at the same time as its own checks (one DB round trip
// instead of three in a row when the cache has expired).
export interface OrgCtxState { orgActive: boolean; memberActive: boolean; memberRole: MemberRole | null }
const ORG_CTX_TTL_MS = 15_000;

const key = (userId: string, orgId: string) => `orgctx:${userId}:${orgId}`;

export function loadOrgCtxState(userId: string, orgId: string): Promise<OrgCtxState | null> {
  return cachedLoad(key(userId, orgId), ORG_CTX_TTL_MS, async () => {
    const [org, member] = await Promise.all([
      prisma.organization.findUnique({ where: { id: orgId }, select: { isActive: true } }),
      prisma.organizationMember.findUnique({
        where: { userId_organizationId: { userId, organizationId: orgId } },
        select: { isActive: true, role: true },
      }),
    ]);
    if (!org) return null;
    return {
      orgActive: org.isActive,
      memberActive: member?.isActive ?? false,
      memberRole: member?.role ?? null,
    };
  });
}

// Call after any change that must take effect immediately (role change,
// membership removed, org deactivated) to drop the cached state.
export function invalidateOrgCtxState(userId: string, orgId: string): void {
  dropCached(key(userId, orgId));
}
