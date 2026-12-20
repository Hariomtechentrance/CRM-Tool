import { Response } from "express";
import { prisma } from "../lib/prisma";
import { AuthRequest } from "../middleware/auth";
import { OrgRequest } from "../middleware/orgContext";
import { ok, notFound, forbidden, serverError } from "../utils/response";
import { liveSessions, endSession, MAX_DEVICES } from "../lib/deviceSessions";
import { writeAuditLog, getIp } from "../utils/auditLog";
import { recordLoginEvent } from "../lib/loginEvents";

// ── My signed-in devices ──────────────────────────────────────
export async function listSessions(req: AuthRequest, res: Response): Promise<void> {
  try {
    const sessions = await liveSessions(req.userId!);
    ok(res, sessions.map((s) => ({ ...s, isCurrent: s.id === req.sessionId })), `Limit: ${MAX_DEVICES} devices`);
  } catch (e) { serverError(res, e); }
}

// ── Sign out one of my devices ────────────────────────────────
export async function revokeSession(req: AuthRequest, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    const session = await prisma.userSession.findFirst({ where: { id, userId: req.userId } });
    if (!session) { notFound(res, "Session not found"); return; }
    await endSession(id);
    recordLoginEvent(null, { userId: req.userId, email: req.userEmail, event: "SIGNED_OUT", sessionId: id, device: session, detail: "Signed out by the user from Security settings" });
    ok(res, null, "Device signed out");
  } catch (e) { serverError(res, e); }
}

// ── Sign out all my other devices (keep this one) ─────────────
export async function revokeAllOtherSessions(req: AuthRequest, res: Response): Promise<void> {
  try {
    const others = (await liveSessions(req.userId!)).filter((s) => s.id !== req.sessionId);
    for (const s of others) {
      await endSession(s.id);
      recordLoginEvent(null, { userId: req.userId, email: req.userEmail, event: "SIGNED_OUT", sessionId: s.id, device: s, detail: "Signed out by the user (\"sign out other devices\")" });
    }
    ok(res, { revoked: others.length }, `${others.length} device(s) signed out`);
  } catch (e) { serverError(res, e); }
}

// ── Admin: a team member's signed-in devices ──────────────────
// Owner/Admin of the org only, and only for someone who is a member of it.
// An Admin can't manage the Owner's devices.
async function assertCanManageMember(req: OrgRequest, res: Response, userId: string): Promise<boolean> {
  if (req.memberRole !== "OWNER" && req.memberRole !== "ADMIN" && !req.isSuperAdmin) {
    forbidden(res, "Only the owner or an admin can manage team members' devices.");
    return false;
  }
  const member = await prisma.organizationMember.findUnique({
    where: { userId_organizationId: { userId, organizationId: req.organizationId! } },
    select: { role: true },
  });
  if (!member) { notFound(res, "Not a member of this organisation"); return false; }
  if (member.role === "OWNER" && req.memberRole !== "OWNER" && !req.isSuperAdmin && userId !== req.userId) {
    forbidden(res, "Only the owner can manage the owner's devices.");
    return false;
  }
  return true;
}

export async function listMemberSessions(req: OrgRequest, res: Response): Promise<void> {
  try {
    const userId = String(req.params.userId);
    if (!(await assertCanManageMember(req, res, userId))) return;
    const sessions = await liveSessions(userId);
    ok(res, { limit: MAX_DEVICES, sessions: sessions.map((s) => ({ ...s, isCurrent: s.id === req.sessionId })) });
  } catch (e) { serverError(res, e); }
}

export async function revokeMemberSession(req: OrgRequest, res: Response): Promise<void> {
  try {
    const userId = String(req.params.userId);
    const sessionId = String(req.params.sessionId);
    if (!(await assertCanManageMember(req, res, userId))) return;
    const session = await prisma.userSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) { notFound(res, "Device not found"); return; }
    await endSession(sessionId);
    const target = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
    recordLoginEvent(null, { userId, email: target?.email, event: "SIGNED_OUT", sessionId, device: session, detail: `Signed out by ${req.userEmail ?? "an admin"} (organisation admin)` });
    writeAuditLog({
      organizationId: req.organizationId!, userId: req.userId!, action: "MEMBER_DEVICE_SIGNED_OUT", resource: "UserSession", resourceId: sessionId,
      description: `Signed out ${target?.name ?? "a member"}'s device (${session.browser ?? "?"} on ${session.os ?? "?"})`, ipAddress: getIp(req as any),
    });
    ok(res, null, "Device signed out");
  } catch (e) { serverError(res, e); }
}
