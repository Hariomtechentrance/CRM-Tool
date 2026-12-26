import { prisma } from "../lib/prisma";
import { apiCache } from "../lib/cache";

// Same short-TTL convention as the module-access cache: this runs on every
// lead list / stats call for a non-Owner Shreya Cars login. 30 s means a
// login newly linked to an Employee row sees its leads within half a minute.
const EMPLOYEE_ID_TTL_MS = 30_000;

/**
 * "Assign To" fields across the app (Lead.assignedToId, CarLead.assignedToId,
 * Vehicle.assignedToId, ...) store the Employee.id of whoever was picked in
 * the Assign To dropdown (that dropdown is populated from
 * GET /organizations/current/directory, which returns Employee rows) — NOT
 * the User.id the logged-in caller is authenticated as. Any "only show me
 * what's assigned to me" check must resolve the caller's own User.id to
 * their Employee.id first, or it will never match a real assignment.
 *
 * A login can end up linked to more than one Employee row (e.g. an old
 * terminated record plus a fresh one) — the ACTIVE record is the one the
 * directory offers, so prefer it and only fall back to any other.
 */
export async function getEmployeeIdForUser(userId: string | undefined, organizationId: string): Promise<string | null> {
  if (!userId) return null;
  const cacheKey = `empid:${organizationId}:${userId}`;
  const cached = apiCache.get<string | null>(cacheKey);
  if (cached !== undefined) return cached;
  const employee =
    await prisma.employee.findFirst({ where: { organizationId, userId, status: "ACTIVE" }, select: { id: true }, orderBy: { createdAt: "desc" } })
    ?? await prisma.employee.findFirst({ where: { organizationId, userId }, select: { id: true }, orderBy: { createdAt: "desc" } });
  const id = employee?.id ?? null;
  apiCache.set(cacheKey, id, EMPLOYEE_ID_TTL_MS);
  return id;
}

/**
 * Next free EMP-#### code for an org. Counting rows alone collides as soon as
 * any code was typed by hand (or a number was skipped), which surfaced as a
 * raw 500 on the unique (organizationId, employeeCode) constraint.
 */
export async function nextEmployeeCode(organizationId: string): Promise<string> {
  // Start from COUNT()+1 (cheap, and right almost every time), then step
  // past any code that's already taken.
  let n = (await prisma.employee.count({ where: { organizationId } })) + 1;
  for (;;) {
    const code = `EMP-${String(n).padStart(4, "0")}`;
    const taken = await prisma.employee.findUnique({
      where: { organizationId_employeeCode: { organizationId, employeeCode: code } },
      select: { id: true },
    });
    if (!taken) return code;
    n++;
  }
}
