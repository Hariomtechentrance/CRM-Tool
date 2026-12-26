import { prisma } from "../lib/prisma";
import { cachedLoad } from "../lib/cache";

// An org's id/slug/name practically never change, and the "is this WBA /
// Deployra / Shreya Cars?" checks run on most requests (lead lists, HR, Cars,
// stats). One cached read per org serves all three instead of a DB round
// trip per check per request.
const ORG_IDENTITY_TTL_MS = 10 * 60_000;

export interface OrgIdentity { id: string; slug: string | null; name: string | null }

export function orgIdentity(organizationId: string): Promise<OrgIdentity | null> {
  return cachedLoad(`orgident:${organizationId}`, ORG_IDENTITY_TTL_MS, () =>
    prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, slug: true, name: true },
    }),
  );
}
