import { Response } from "express";
import { prisma } from "../lib/prisma";
import { OrgRequest } from "../middleware/orgContext";
import { ok, created, notFound, badRequest, serverError, forbidden } from "../utils/response";
import { getEmployeeIdForUser } from "../utils/employeeLookup";
import { writeAuditLog, getIp } from "../utils/auditLog";
import { MemberRole, Prisma } from "@prisma/client";

const WBA_CATEGORY_VALUES = ["VAPT", "GRC", "SOC", "DIGITAL_FORENSICS", "AWARENESS_TRAINING", "COACHING"];
const WBA_STATUS_VALUES = ["NOT_STARTED", "STARTED", "ABOUT_TO_COMPLETE", "AWAITING_CLIENT_CONFIRMATION", "COMPLETED"];

// "" / null / undefined → null; anything else must parse as a real date.
// Returns undefined for an unparseable value so the caller can 400 on it
// instead of letting `new Date("garbage")` reach Prisma as a raw 500.
function parseOptionalDate(v: unknown): Date | null | undefined {
  if (v === undefined || v === null || v === "") return null;
  const d = new Date(String(v));
  return isNaN(d.getTime()) ? undefined : d;
}

type MemberInput = { employeeId: string; employeeDeadline?: string };

// Every employeeId in a create/convert `members` list must be an employee of
// THIS org — addMember already checked that, but the bulk paths didn't, so a
// foreign employee id could be attached to a project. Returns the rows to
// create, or an error message.
async function verifyMembers(orgId: string, members: unknown): Promise<{ rows: { employeeId: string; employeeDeadline: Date | null }[] } | { error: string }> {
  if (members === undefined || members === null) return { rows: [] };
  if (!Array.isArray(members)) return { error: "members must be a list" };
  const list = members as MemberInput[];
  const ids = [...new Set(list.map((m) => m?.employeeId).filter((x): x is string => typeof x === "string" && x.length > 0))];
  if (ids.length !== list.length) return { error: "Each team member needs a valid employee" };
  const found = await prisma.employee.count({ where: { id: { in: ids }, organizationId: orgId } });
  if (found !== ids.length) return { error: "One or more team members aren't employees of this organization" };
  const rows: { employeeId: string; employeeDeadline: Date | null }[] = [];
  for (const m of list) {
    const d = parseOptionalDate(m.employeeDeadline);
    if (d === undefined) return { error: "A team member's deadline is not a valid date" };
    rows.push({ employeeId: m.employeeId, employeeDeadline: d });
  }
  return { rows };
}

// ── Access levels ────────────────────────────────────────────────
// WBA's permission model is deliberately NOT the generic platform role
// (OWNER/ADMIN/MANAGER/STAFF) — a platform ADMIN auto-bypasses every
// module's access checks org-wide, which makes it impossible to express
// "the org owner is the only administrator of this module" using the
// generic role alone. Instead we key off each person's Employee record —
// but that record has two independent "role" conventions depending on how
// it was created: a plain HR-module employee's orgRole comes from
// ORG_ROLES (EMPLOYEE | TEAM_LEAD | PROJECT_MANAGER | HR | MANAGEMENT —
// see HRPage.tsx), while an employee created with a login account instead
// gets one of JOB_ROLES (MANAGER | ACCOUNTANT | PROJECT_MANAGER | EXECUTIVE
// | STAFF | INTERN | HR — see org.controller.ts). Both "MANAGEMENT" and
// "MANAGER" are accepted as the same tier here since either can show up:
//   OWNER      — the org owner: full control, including staffing a
//                project's team (adding employees to the org itself is a
//                separate, HR-module permission, not this one).
//   PM         — orgRole "PROJECT_MANAGER", or the org's platform ADMIN
//                (at WBA: Swarada, decided 2026-12-20): creates/edits
//                projects, sets status & deadlines, and staffs the team too.
//   LEADERSHIP — orgRole "MANAGEMENT" or "MANAGER" (and not an ADMIN):
//                read-only visibility into every project and deadline.
//   STAFF      — everyone else: sees only projects they're assigned to.
// Orgs that haven't adopted the orgRole convention fall back to the
// generic platform role so the module still works out of the box.
type WBALevel = "OWNER" | "PM" | "LEADERSHIP" | "STAFF";

async function getAccessLevel(req: OrgRequest): Promise<WBALevel> {
  if (req.memberRole === MemberRole.OWNER) return "OWNER";
  // Admins (Settings → Team role "Admin") edit projects like the Project
  // Manager. Managers in the MANAGEMENT tier stay view-only.
  if (req.memberRole === MemberRole.ADMIN) return "PM";

  // Prefer the ACTIVE record — a login can be linked to an old terminated
  // Employee row as well as its current one.
  const employee =
    await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId!, status: "ACTIVE" }, select: { orgRole: true }, orderBy: { createdAt: "desc" } })
    ?? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { orgRole: true }, orderBy: { createdAt: "desc" } });

  if (employee?.orgRole === "PROJECT_MANAGER") return "PM";
  if (employee?.orgRole === "MANAGEMENT" || employee?.orgRole === "MANAGER") return "LEADERSHIP";

  // Fallback for orgs not using the orgRole convention on their Employee records.
  if (!employee?.orgRole && req.memberRole === MemberRole.MANAGER) return "PM";
  return "STAFF";
}

const CAN_SEE_ALL: WBALevel[] = ["OWNER", "PM", "LEADERSHIP"];
const CAN_WRITE: WBALevel[] = ["OWNER", "PM"];

const PROJECT_INCLUDE = {
  party: { select: { id: true, name: true } },
  quotation: { select: { id: true, quotationNumber: true, total: true } },
  createdBy: { select: { id: true, name: true } },
  members: {
    include: { employee: { select: { id: true, name: true, designation: true, userId: true } } },
    orderBy: { assignedAt: "asc" as const },
  },
};

async function currentEmployeeId(organizationId: string, userId: string): Promise<string | null> {
  return getEmployeeIdForUser(userId, organizationId);
}

// ── My access level — lets the frontend adapt its UI ─────────────
export async function getMyAccessLevel(req: OrgRequest, res: Response): Promise<void> {
  try {
    ok(res, { level: await getAccessLevel(req) });
  } catch (err) {
    serverError(res, err);
  }
}

// ── List projects ─────────────────────────────────────────────
export async function listProjects(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const { status, category, search } = req.query as Record<string, string>;
    const level = await getAccessLevel(req);
    const seesAll = CAN_SEE_ALL.includes(level);
    const employeeId = seesAll ? null : await currentEmployeeId(orgId, req.userId!);

    if (!seesAll && !employeeId) { ok(res, []); return; }

    const projects = await prisma.wBAProject.findMany({
      where: {
        organizationId: orgId,
        ...(status && status !== "ALL" && { status: status as any }),
        ...(category && category !== "ALL" && { category: category as any }),
        ...(search && {
          OR: [
            { projectName: { contains: search, mode: "insensitive" } },
            { clientName: { contains: search, mode: "insensitive" } },
          ],
        }),
        ...(!seesAll && { members: { some: { employeeId: employeeId! } } }),
      },
      include: PROJECT_INCLUDE,
      orderBy: { createdAt: "desc" },
    });

    ok(res, projects);
  } catch (err) {
    serverError(res, err);
  }
}

// ── Get single project ────────────────────────────────────────
export async function getProject(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const id = req.params.id as string;
    const level = await getAccessLevel(req);
    const seesAll = CAN_SEE_ALL.includes(level);
    const employeeId = seesAll ? null : await currentEmployeeId(orgId, req.userId!);

    const project = await prisma.wBAProject.findFirst({
      where: {
        id,
        organizationId: orgId,
        ...(!seesAll && { members: { some: { employeeId: employeeId ?? "" } } }),
      },
      include: PROJECT_INCLUDE,
    });

    if (!project) { notFound(res, "Project not found"); return; }
    ok(res, project);
  } catch (err) {
    serverError(res, err);
  }
}

// ── Create project ────────────────────────────────────────────
// Anyone in the org can add a project shell — not gated to PM/Sales, per
// the "anyone can get a project from their end" requirement. Staffing it
// with employees, though, is the org owner's call alone — so a `members`
// array from anyone else is silently ignored, not just hidden in the UI.
export async function createProject(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const level = await getAccessLevel(req);
    const {
      projectName, clientName, description, category, resources,
      clientDeadline, partyId, quotationId,
      members,
    } = req.body as {
      projectName: string; clientName: string; description?: string; category: string; resources?: string;
      clientDeadline?: string; partyId?: string; quotationId?: string;
      members?: { employeeId: string; employeeDeadline?: string }[];
    };

    if (!projectName || !clientName || !category) {
      badRequest(res, "projectName, clientName and category are required");
      return;
    }
    if (!WBA_CATEGORY_VALUES.includes(category)) { badRequest(res, "Pick a valid service category"); return; }
    const deadline = parseOptionalDate(clientDeadline);
    if (deadline === undefined) { badRequest(res, "Client deadline is not a valid date"); return; }
    // Members are only honoured from the owner / PM (see below) — verify them
    // only then, so anyone else's stray list is still simply ignored.
    let memberRows: { employeeId: string; employeeDeadline: Date | null }[] = [];
    if (CAN_WRITE.includes(level)) {
      const checked = await verifyMembers(orgId, members);
      if ("error" in checked) { badRequest(res, checked.error); return; }
      memberRows = checked.rows;
    }

    // Never trust a client-supplied partyId/quotationId at face value — verify
    // it actually belongs to this org before linking, or a cross-tenant id
    // could leak another organization's client name/quotation into this one.
    let verifiedPartyId: string | null = null;
    if (partyId) {
      const party = await prisma.party.findFirst({ where: { id: partyId, organizationId: orgId }, select: { id: true } });
      if (!party) { badRequest(res, "Party not found"); return; }
      verifiedPartyId = party.id;
    }
    let verifiedQuotationId: string | null = null;
    if (quotationId) {
      const quotation = await prisma.quotation.findFirst({ where: { id: quotationId, organizationId: orgId }, select: { id: true } });
      if (!quotation) { badRequest(res, "Quotation not found"); return; }
      verifiedQuotationId = quotation.id;
    }

    const project = await prisma.wBAProject.create({
      data: {
        organizationId: orgId,
        projectName,
        clientName,
        description: description || null,
        category: category as any,
        resources: resources || null,
        clientDeadline: deadline,
        partyId: verifiedPartyId,
        quotationId: verifiedQuotationId,
        createdById: req.userId!,
        members: { create: memberRows },
      },
      include: PROJECT_INCLUDE,
    });

    created(res, project);
  } catch (err) {
    serverError(res, err);
  }
}

// ── Update project (status, deadline, description, etc.) ───────
// The PM runs status/deadlines/description day to day; the owner can too.
// Pure leadership visibility (Swarada/Akanksha's tier) is read-only here.
export async function updateProject(req: OrgRequest, res: Response): Promise<void> {
  try {
    const level = await getAccessLevel(req);
    if (!CAN_WRITE.includes(level)) { forbidden(res, "Only the org owner, an admin or the Project Manager can update a project."); return; }

    const orgId = req.organizationId!;
    const id = req.params.id as string;

    const existing = await prisma.wBAProject.findFirst({ where: { id, organizationId: orgId } });
    if (!existing) { notFound(res, "Project not found"); return; }

    const { projectName, clientName, description, category, status, resources, clientDeadline, partyId } =
      req.body as Record<string, any>;

    if (category !== undefined && !WBA_CATEGORY_VALUES.includes(category)) { badRequest(res, "Pick a valid service category"); return; }
    if (status !== undefined && !WBA_STATUS_VALUES.includes(status)) { badRequest(res, "Pick a valid project status"); return; }
    if (projectName !== undefined && !String(projectName).trim()) { badRequest(res, "Project name can't be empty"); return; }
    if (clientName !== undefined && !String(clientName).trim()) { badRequest(res, "Client name can't be empty"); return; }
    const deadline = clientDeadline !== undefined ? parseOptionalDate(clientDeadline) : null;
    if (deadline === undefined) { badRequest(res, "Client deadline is not a valid date"); return; }

    let verifiedPartyId: string | null | undefined = undefined;
    if (partyId !== undefined) {
      if (partyId) {
        const party = await prisma.party.findFirst({ where: { id: partyId, organizationId: orgId }, select: { id: true } });
        if (!party) { badRequest(res, "Party not found"); return; }
        verifiedPartyId = party.id;
      } else {
        verifiedPartyId = null;
      }
    }

    const project = await prisma.wBAProject.update({
      where: { id },
      data: {
        ...(projectName !== undefined && { projectName }),
        ...(clientName !== undefined && { clientName }),
        ...(description !== undefined && { description: description || null }),
        ...(category !== undefined && { category }),
        ...(status !== undefined && { status }),
        ...(resources !== undefined && { resources: resources || null }),
        ...(clientDeadline !== undefined && { clientDeadline: deadline }),
        ...(verifiedPartyId !== undefined && { partyId: verifiedPartyId }),
      },
      include: PROJECT_INCLUDE,
    });

    ok(res, project);
  } catch (err) {
    serverError(res, err);
  }
}

// ── Assign / update a team member on the project ────────────────
// Staffing a project is the org owner's or the Project Manager's call.
export async function addMember(req: OrgRequest, res: Response): Promise<void> {
  try {
    const level = await getAccessLevel(req);
    if (!CAN_WRITE.includes(level)) { forbidden(res, "Only the org owner, an admin or the Project Manager can assign employees to a project."); return; }

    const orgId = req.organizationId!;
    const id = req.params.id as string;
    const { employeeId, employeeDeadline } = req.body as { employeeId: string; employeeDeadline?: string };

    const project = await prisma.wBAProject.findFirst({ where: { id, organizationId: orgId } });
    if (!project) { notFound(res, "Project not found"); return; }

    const employee = await prisma.employee.findFirst({ where: { id: employeeId, organizationId: orgId } });
    if (!employee) { notFound(res, "Employee not found"); return; }
    const memberDeadline = parseOptionalDate(employeeDeadline);
    if (memberDeadline === undefined) { badRequest(res, "Deadline is not a valid date"); return; }

    const member = await prisma.wBAProjectMember.upsert({
      where: { wbaProjectId_employeeId: { wbaProjectId: id, employeeId } },
      create: { wbaProjectId: id, employeeId, employeeDeadline: memberDeadline },
      update: { employeeDeadline: memberDeadline },
      include: { employee: { select: { id: true, name: true, designation: true } } },
    });

    created(res, member);
  } catch (err) {
    serverError(res, err);
  }
}

export async function removeMember(req: OrgRequest, res: Response): Promise<void> {
  try {
    const level = await getAccessLevel(req);
    if (!CAN_WRITE.includes(level)) { forbidden(res, "Only the org owner, an admin or the Project Manager can update a project's team."); return; }

    const orgId = req.organizationId!;
    const id = req.params.id as string;
    const memberId = req.params.memberId as string;

    const project = await prisma.wBAProject.findFirst({ where: { id, organizationId: orgId } });
    if (!project) { notFound(res, "Project not found"); return; }

    await prisma.wBAProjectMember.deleteMany({ where: { id: memberId, wbaProjectId: id } });
    ok(res, { removed: true });
  } catch (err) {
    serverError(res, err);
  }
}

// ── Ready-to-Start queue ────────────────────────────────────────
// Quotations that were ACCEPTED but haven't been turned into a WBA
// project yet — this is the Sales → PM handoff surface.
export async function listOpportunities(req: OrgRequest, res: Response): Promise<void> {
  try {
    // Accepted quotations carry client names and amounts — only the tiers
    // that see every project (owner / PM / leadership) get this queue, the
    // same people the Service Delivery page shows it to.
    const level = await getAccessLevel(req);
    if (!CAN_SEE_ALL.includes(level)) { forbidden(res, "Only the owner, Project Manager or leadership can see this queue."); return; }
    const orgId = req.organizationId!;
    const quotations = await prisma.quotation.findMany({
      where: { organizationId: orgId, status: "ACCEPTED", wbaProject: null },
      include: { party: { select: { id: true, name: true } } },
      orderBy: { updatedAt: "desc" },
    });
    ok(res, quotations);
  } catch (err) {
    serverError(res, err);
  }
}

// ── Convert an accepted quotation into a project ────────────────
export async function convertOpportunity(req: OrgRequest, res: Response): Promise<void> {
  try {
    const level = await getAccessLevel(req);
    if (!CAN_WRITE.includes(level)) { forbidden(res, "Only the org owner, an admin or the Project Manager can start a project from a quotation."); return; }

    const orgId = req.organizationId!;
    const quotationId = req.params.quotationId as string;
    const { category, resources, clientDeadline, members } = req.body as {
      category: string; resources?: string; clientDeadline?: string;
      members?: { employeeId: string; employeeDeadline?: string }[];
    };

    if (!category) { badRequest(res, "category is required"); return; }
    if (!WBA_CATEGORY_VALUES.includes(category)) { badRequest(res, "Pick a valid service category"); return; }
    const deadline = parseOptionalDate(clientDeadline);
    if (deadline === undefined) { badRequest(res, "Client deadline is not a valid date"); return; }
    const checked = await verifyMembers(orgId, members);
    if ("error" in checked) { badRequest(res, checked.error); return; }

    const quotation = await prisma.quotation.findFirst({
      where: { id: quotationId, organizationId: orgId, status: "ACCEPTED" },
      include: { party: true },
    });
    if (!quotation) { notFound(res, "Accepted quotation not found"); return; }

    const alreadyConverted = await prisma.wBAProject.findFirst({ where: { quotationId } });
    if (alreadyConverted) { badRequest(res, "This quotation has already been converted to a project"); return; }

    const project = await prisma.wBAProject.create({
      data: {
        organizationId: orgId,
        projectName: quotation.subject || `${quotation.party?.name ?? "Client"} — ${quotation.quotationNumber}`,
        clientName: quotation.party?.name || "Unknown client",
        category: category as any,
        resources: resources || null,
        clientDeadline: deadline,
        partyId: quotation.partyId,
        quotationId: quotation.id,
        createdById: req.userId!,
        members: { create: checked.rows },
      },
      include: PROJECT_INCLUDE,
    });

    created(res, project);
  } catch (err) {
    // Two clicks racing past the alreadyConverted check both reach create();
    // the unique quotationId rejects the second — say so instead of a 500.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      badRequest(res, "This quotation has already been converted to a project"); return;
    }
    serverError(res, err);
  }
}

// ── Delete a project ────────────────────────────────────────────
// For a project created by mistake. Owner / PM only — the same people who
// can edit one. Its team assignments go with it; the client (party) and any
// quotation it came from are left untouched.
export async function deleteProject(req: OrgRequest, res: Response): Promise<void> {
  try {
    const level = await getAccessLevel(req);
    if (!CAN_WRITE.includes(level)) { forbidden(res, "Only the org owner, an admin or the Project Manager can delete a project."); return; }
    const orgId = req.organizationId!;
    const id = req.params.id as string;
    const project = await prisma.wBAProject.findFirst({ where: { id, organizationId: orgId }, select: { id: true, projectName: true } });
    if (!project) { notFound(res, "Project not found"); return; }
    await prisma.$transaction([
      prisma.wBAProjectMember.deleteMany({ where: { wbaProjectId: id } }),
      prisma.wBAProject.delete({ where: { id } }),
    ]);
    writeAuditLog({ organizationId: orgId, userId: req.userId, userEmail: req.userEmail, action: "WBA_PROJECT_DELETED", resource: "WBAProject", resourceId: id, description: `Deleted project "${project.projectName}"`, ipAddress: getIp(req as any) });
    ok(res, { deleted: true }, "Project deleted");
  } catch (err) {
    serverError(res, err);
  }
}

// ── My work — projects/deadlines for the logged-in employee ─────
export async function getMyProjects(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const employeeId = await currentEmployeeId(orgId, req.userId!);
    if (!employeeId) { ok(res, []); return; }

    const projects = await prisma.wBAProject.findMany({
      where: { organizationId: orgId, members: { some: { employeeId } } },
      include: PROJECT_INCLUDE,
      orderBy: { createdAt: "desc" },
    });

    const withOwnDeadline = projects.map((p) => ({
      ...p,
      myDeadline: p.members.find((m) => m.employeeId === employeeId)?.employeeDeadline ?? null,
    }));

    ok(res, withOwnDeadline);
  } catch (err) {
    serverError(res, err);
  }
}
