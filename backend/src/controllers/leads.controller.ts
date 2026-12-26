import { Response } from "express";
import { prisma } from "../lib/prisma";
import { OrgRequest } from "../middleware/orgContext";
import { z } from "zod";
import { ok, created, badRequest, notFound, forbidden, serverError } from "../utils/response";
import { bustCache } from "../middleware/cacheMiddleware";
import { isWBAOrgId, canAssignWBALeads, LEAD_DEFAULT_FOLLOWUP_MS } from "../utils/wbaOrg";
import { isDeployraOrgId, isDeployraSalesEmployee } from "../utils/deployraOrg";
import { getEmployeeIdForUser } from "../utils/employeeLookup";
import { writeAuditLog, getIp } from "../utils/auditLog";
import { MemberRole } from "@prisma/client";

const db = () => (prisma as any);

const LEAD_SOURCES = ["WEBSITE", "REFERRAL", "SOCIAL_MEDIA", "EMAIL", "PHONE", "EXHIBITION", "JUSTDIAL", "INDIAMART", "FACEBOOK", "INSTAGRAM", "WHATSAPP", "OTHER"] as const;
const LEAD_STATUSES = ["NEW", "CONTACTED", "QUALIFIED", "PROPOSAL", "NEGOTIATION", "WON", "LOST"] as const;
// How keen the lead is — independent of the pipeline stage and the A–D grade.
const LEAD_RATINGS = ["HOT", "WARM", "NORMAL", "COLD"] as const;
const STATUS_LABEL: Record<string, string> = { NEW: "New", CONTACTED: "Contacted", QUALIFIED: "Qualified", PROPOSAL: "Proposal", NEGOTIATION: "Negotiation", WON: "Won", LOST: "Lost" };
const RATING_LABEL: Record<string, string> = { HOT: "Hot", WARM: "Warm", NORMAL: "Normal", COLD: "Cold" };

// Optional text fields accept "" so the Edit form can clear them.
const optText = z.string().optional().nullable();

const leadSchema = z.object({
  name: z.string().min(1),
  company: optText,
  email: z.string().email().optional().nullable().or(z.literal("")),
  website: optText,
  phone: optText,
  phone2: optText,
  city: optText,
  industry: optText,
  // No .default() here — updateLead uses leadSchema.partial(), and a
  // defaulted field re-applies its default on a PATCH that simply omits
  // it, silently resetting an existing lead's real source/status back to
  // OTHER/NEW. createLead applies the "defaults to OTHER/NEW" behavior
  // explicitly instead, so create keeps working the same way.
  source: z.enum(LEAD_SOURCES).optional(),
  status: z.enum(LEAD_STATUSES).optional(),
  value: z.number().optional().nullable(),
  campaignId: optText,
  assignedToId: optText,
  notes: optText,
  tags: z.array(z.string()).optional(),
  score: z.number().int().min(0).max(100).optional(),
  leadGrade: z.enum(["A", "B", "C", "D"]).optional().nullable().or(z.literal("")),
  rating: z.enum(LEAD_RATINGS).optional().nullable().or(z.literal("")),
  isDoNotCall: z.boolean().optional(),
  nextFollowUpDate: optText,
  lastContactedAt: optText,
});

// ── Shared helpers ────────────────────────────────────────────

// IST calendar-day bounds for a "YYYY-MM-DD" filter value (the business runs
// on IST regardless of where the server sits). null = not a valid date.
function istDayStart(d: string | undefined): Date | null {
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const x = new Date(`${d}T00:00:00.000+05:30`);
  return isNaN(x.getTime()) ? null : x;
}
function istDayEnd(d: string | undefined): Date | null {
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const x = new Date(`${d}T23:59:59.999+05:30`);
  return isNaN(x.getTime()) ? null : x;
}
function istToday(): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

// "" / null → null, a parseable value → Date, anything else → undefined (so the caller can 400).
function parseDateField(v: string | null | undefined): Date | null | undefined {
  if (v === null || v === "") return null;
  if (v === undefined) return undefined;
  const d = new Date(v);
  return isNaN(d.getTime()) ? undefined : d;
}

const isManagerRole = (role?: MemberRole | null) =>
  role === MemberRole.OWNER || role === MemberRole.ADMIN || role === MemberRole.MANAGER;

// Lead.assignedToId holds an Employee.id (the Assign To dropdown lists
// Employee rows). Older data and automation rules may hold a User.id
// instead — fall back to the User table for anything not found as an employee.
async function assigneeNamesById(orgId: string, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  const names = new Map<string, string>();
  if (!unique.length) return names;
  // Both reads at once (one round trip, not two); an Employee name wins over
  // a User name for the same id, exactly as before.
  const [emps, users] = await Promise.all([
    prisma.employee.findMany({ where: { organizationId: orgId, id: { in: unique } }, select: { id: true, name: true } }),
    prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } }),
  ]);
  for (const u of users) names.set(u.id, u.name);
  for (const e of emps) names.set(e.id, e.name);
  return names;
}

async function userNamesById(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unique.length) return new Map();
  const users = await prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
  return new Map(users.map((u) => [u.id, u.name]));
}

// Overdue = open, not flagged "no follow-up needed", and past its follow-up.
// WBA adds an implicit rule: no follow-up date at all → due 48h after the last
// contact (or creation).
function overdueWhereFor(orgId: string, wba: boolean, now: Date): any {
  if (wba) {
    const cutoff = new Date(now.getTime() - LEAD_DEFAULT_FOLLOWUP_MS);
    return {
      organizationId: orgId, isActive: true,
      status: { notIn: ["WON", "LOST"] },
      noFollowUp: false,
      OR: [
        { nextFollowUpDate: { lt: now } },
        { nextFollowUpDate: null, lastContactedAt: { lt: cutoff } },
        { nextFollowUpDate: null, lastContactedAt: null, createdAt: { lt: cutoff } },
      ],
    };
  }
  const startOfToday = istDayStart(istToday())!;
  return { organizationId: orgId, isActive: true, nextFollowUpDate: { lt: startOfToday }, status: { notIn: ["WON", "LOST"] } };
}

// Timeline entries written by the system (not a call/email someone logged).
async function logLeadEvent(leadId: string, userId: string | undefined, type: string, description: string) {
  await db().leadActivity.create({ data: { leadId, type, description, createdById: userId ?? null } });
}

// Every lead list (page, Pipeline board, Excel download) builds its filter
// here, so the download always matches what's on screen and the
// org-specific visibility rules (WBA Service Delivery drop-out, Deployra's
// own-leads-only) can't be skipped by one of them.
async function buildLeadWhere(req: OrgRequest, q: Record<string, string | undefined>): Promise<{ where: any } | { error: string }> {
  const { status, source, search, assignedToId, grade, rating, myQueue, followUp, industry, city, createdFrom, createdTo } = q;
  const orgId = req.organizationId!;
  const where: any = { organizationId: orgId, isActive: true };

  // Everything this filter needs to know about the org and the caller, read
  // at once (it used to be up to five DB round trips one after another).
  // WBA: clients that have reached Service Delivery (a WBAProject exists for
  // their party) drop out of Lead Management — see below.
  const wbaInfo = (async () => {
    if (!(await isWBAOrgId(orgId))) return { wba: false, sdPartyIds: [] as string[] };
    const rows = await db().wBAProject.findMany({ where: { organizationId: orgId, partyId: { not: null } }, select: { partyId: true } });
    return { wba: true, sdPartyIds: [...new Set(rows.map((p: { partyId: string | null }) => p.partyId).filter(Boolean))] as string[] };
  })();
  const deployraRestricted = (async () =>
    (await isDeployraOrgId(orgId)) && !isManagerRole(req.memberRole) && !(await isDeployraSalesEmployee(req.userId, orgId)))();
  const [{ wba, sdPartyIds }, ownEmployeeId, restrictToOwn] = await Promise.all([
    wbaInfo,
    getEmployeeIdForUser(req.userId, orgId),
    deployraRestricted,
  ]);
  const ownEmployeeOrNone = ownEmployeeId ?? "__NO_EMPLOYEE_RECORD__";

  if (status) {
    if (!(LEAD_STATUSES as readonly string[]).includes(status)) return { error: "Unknown status filter" };
    where.status = status;
  }
  if (source) {
    if (!(LEAD_SOURCES as readonly string[]).includes(source)) return { error: "Unknown source filter" };
    where.source = source;
  }
  if (grade) where.leadGrade = grade;
  if (rating) {
    if (rating === "NONE") where.rating = null;
    else if ((LEAD_RATINGS as readonly string[]).includes(rating)) where.rating = rating;
    else return { error: "Unknown rating filter" };
  }
  // Exact match, not contains — these come from the Domain/City filter
  // dropdowns (getLeadFilterOptions), which list the real distinct values
  // already on existing leads, so a bare dropdown pick should narrow to
  // exactly that value rather than a fuzzy match.
  if (industry) where.industry = industry;
  if (city) where.city = city;
  if (assignedToId) {
    // "me" = the caller's own Employee.id (assignments store Employee ids,
    // not User ids); "none" = unassigned.
    if (assignedToId === "me") where.assignedToId = ownEmployeeOrNone;
    else if (assignedToId === "none") where.assignedToId = null;
    else where.assignedToId = assignedToId;
  }
  if (createdFrom || createdTo) {
    const from = createdFrom ? istDayStart(createdFrom) : null;
    const to = createdTo ? istDayEnd(createdTo) : null;
    if ((createdFrom && !from) || (createdTo && !to)) return { error: "Dates must be YYYY-MM-DD" };
    where.createdAt = { ...(from && { gte: from }), ...(to && { lte: to }) };
  }
  if (myQueue === "true") {
    // assignedToId stores the caller's Employee.id (set via the Assign To
    // dropdown, sourced from the Employee directory), not their User.id —
    // resolve it first or "My Queue" never matches anything they're
    // actually assigned.
    where.assignedToId = ownEmployeeOrNone;
    where.status = { notIn: ["WON", "LOST"] };
  }
  // "Due today" worklist: anything with a follow-up date at or before the end
  // of today, not already won/lost, and not explicitly flagged no-follow-up.
  // Used by the dashboard's Today's Follow-ups panel — platform-wide, not WBA-specific.
  if (followUp === "due") {
    const endOfToday = istDayEnd(istToday())!;
    where.status = { notIn: ["WON", "LOST"] };
    where.noFollowUp = false;
    if (wba) {
      // WBA: a lead with no explicit follow-up date is still "due" once it's
      // gone 48h without contact — same implicit rule the Overdue count
      // uses, so this list and that count agree. Nested under AND so it
      // can't collide with the `search` OR-clause below.
      const cutoff = new Date(Date.now() - LEAD_DEFAULT_FOLLOWUP_MS);
      where.AND = [...(where.AND ?? []), {
        OR: [
          { nextFollowUpDate: { lte: endOfToday } },
          { nextFollowUpDate: null, lastContactedAt: { lt: cutoff } },
          { nextFollowUpDate: null, lastContactedAt: null, createdAt: { lt: cutoff } },
        ],
      }];
    } else {
      where.nextFollowUpDate = { lte: endOfToday };
    }
  }
  if (search) {
    where.OR = [
      { name: { contains: search, mode: "insensitive" } },
      { company: { contains: search, mode: "insensitive" } },
      { email: { contains: search, mode: "insensitive" } },
      { phone: { contains: search } },
      { phone2: { contains: search } },
      { city: { contains: search, mode: "insensitive" } },
    ];
  }

  // White Band Associates: once a lead's client has reached Service Delivery
  // (a WBAProject exists for its party), drop it out of Lead Management.
  if (wba) {
    if (sdPartyIds.length > 0) {
      where.AND = [...(where.AND ?? []), { OR: [{ partyId: null }, { partyId: { notIn: sdPartyIds } }] }];
    }
  }

  // Deployra: the fresh/raw (unassigned) lead pool is only visible to
  // Sales + Owner/Admin/Manager — anyone else only ever sees leads already
  // assigned to them, no matter what filter they pass. Overrides any
  // assignedToId/myQueue the request tried to set, so it can't be bypassed.
  if (restrictToOwn) {
    where.assignedToId = ownEmployeeOrNone;
  }
  return { where };
}

// Assign To must name an employee of this org.
async function assertAssignableEmployee(orgId: string, employeeId: string | null | undefined): Promise<string | null> {
  if (!employeeId) return null;
  const emp = await prisma.employee.findFirst({ where: { id: employeeId, organizationId: orgId }, select: { id: true } });
  return emp ? null : "The selected employee doesn't belong to this organization";
}

const activitySchema = z.object({
  type: z.string().min(1),
  subject: z.string().optional(),
  description: z.string().min(1),
  outcome: z.string().optional(),
  callOutcome: z.enum(["ANSWERED", "NO_ANSWER", "BUSY", "CALLBACK_REQUESTED", "WRONG_NUMBER", "VOICEMAIL"]).optional(),
  duration: z.number().int().positive().optional(),
  followUpDate: z.string().optional(),
  noFollowUp: z.boolean().optional(), // "no follow-up needed" — suppresses the auto-overdue rule
  // Logging a call can also record the pipeline-stage decision that came out
  // of it (e.g. moved to QUALIFIED, or LOST) — same "the call isn't logged
  // without a status decision" idea as the Cars module's lead editor.
  status: z.enum(["NEW", "CONTACTED", "QUALIFIED", "PROPOSAL", "NEGOTIATION", "WON", "LOST"]).optional(),
});

const campaignSchema = z.object({
  name: z.string().min(1),
  type: z.string().default("Email"),
  status: z.string().default("Draft"),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  budget: z.number().optional(),
  description: z.string().optional(),
});

// Distinct Domain/City values already present on this org's leads — feeds
// the Leads page's filter dropdowns. Deliberately not a managed/fixed list:
// Domain and City are free-text fields on the lead itself (manual add, edit,
// or bulk import), so a brand-new value typed there just shows up here next
// time this is fetched — nothing else to configure.
export async function getLeadFilterOptions(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const [industries, cities] = await Promise.all([
      db().lead.findMany({ where: { organizationId: orgId, isActive: true, industry: { not: null } }, select: { industry: true }, distinct: ["industry"] }),
      db().lead.findMany({ where: { organizationId: orgId, isActive: true, city: { not: null } }, select: { city: true }, distinct: ["city"] }),
    ]);
    ok(res, {
      industries: industries.map((i: { industry: string }) => i.industry).filter(Boolean).sort(),
      cities: cities.map((c: { city: string }) => c.city).filter(Boolean).sort(),
    });
  } catch (e) { serverError(res, e); }
}

// ── List leads ────────────────────────────────────────────────
export async function listLeads(req: OrgRequest, res: Response): Promise<void> {
  try {
    const q = req.query as Record<string, string>;
    const built = await buildLeadWhere(req, q);
    if ("error" in built) { badRequest(res, built.error); return; }
    const { where } = built;
    // Capped: the Pipeline board asks for up to 500 at once; nothing needs more per page.
    const take = Math.min(Math.max(parseInt(q.limit ?? "50") || 50, 1), 500);
    const pageNum = Math.max(parseInt(q.page ?? "1") || 1, 1);

    const orderBy: any = (q.myQueue === "true" || q.followUp === "due")
      ? [{ nextFollowUpDate: "asc" }, { score: "desc" }]
      : { createdAt: "desc" };

    const [leads, total] = await Promise.all([
      db().lead.findMany({
        where, skip: (pageNum - 1) * take, take,
        include: { _count: { select: { activities: true, appointments: true } }, campaign: { select: { id: true, name: true } } },
        orderBy,
      }),
      db().lead.count({ where }),
    ]);

    // assignedToId has no Prisma relation, so attach the assignee's name —
    // including someone who has since left (the Assign To list only offers
    // current staff, so the card would otherwise show nobody).
    const names = await assigneeNamesById(req.organizationId!, leads.map((l: any) => l.assignedToId));
    const leadsOut = leads.map((l: any) => ({ ...l, assignedTo: l.assignedToId ? { name: names.get(l.assignedToId) ?? "Unknown" } : null }));

    ok(res, { leads: leadsOut, total, page: pageNum, limit: take });
  } catch (e) { serverError(res, e); }
}

// ── Get single lead (with its full history) ───────────────────
export async function getLead(req: OrgRequest, res: Response): Promise<void> {
  try {
    const lead = await db().lead.findFirst({
      where: { id: req.params.id as string, organizationId: req.organizationId!, isActive: true },
      include: {
        activities: { orderBy: { createdAt: "desc" } },
        appointments: { orderBy: { scheduledAt: "asc" }, where: { status: { not: "CANCELLED" } } },
        campaign: true,
      },
    });
    if (!lead) { notFound(res, "Lead not found"); return; }
    const [users, assignees] = await Promise.all([
      userNamesById([lead.createdById, ...lead.activities.map((a: any) => a.createdById)]),
      assigneeNamesById(req.organizationId!, [lead.assignedToId]),
    ]);
    ok(res, {
      ...lead,
      createdByName: lead.createdById ? (users.get(lead.createdById) ?? null) : null,
      assignedTo: lead.assignedToId ? { name: assignees.get(lead.assignedToId) ?? "Unknown" } : null,
      activities: lead.activities.map((a: any) => ({ ...a, createdByName: a.createdById ? (users.get(a.createdById) ?? null) : null })),
    });
  } catch (e) { serverError(res, e); }
}

// ── Create lead ───────────────────────────────────────────────
export async function createLead(req: OrgRequest, res: Response): Promise<void> {
  try {
    const data = leadSchema.safeParse(req.body);
    if (!data.success) { badRequest(res, "Invalid data", data.error.flatten()); return; }
    const orgId = req.organizationId!;
    // WBA: anyone can add a lead, but only Shubham (or the owner) may assign it to an employee.
    if (data.data.assignedToId && await isWBAOrgId(orgId) && !canAssignWBALeads(req.userEmail, req.memberRole)) {
      forbidden(res, "Only Shubham or the owner can assign a lead to an employee"); return;
    }
    const badAssignee = await assertAssignableEmployee(orgId, data.data.assignedToId);
    if (badAssignee) { badRequest(res, badAssignee); return; }

    const { nextFollowUpDate, lastContactedAt, email, source, status, rating, leadGrade, value, ...rest } = data.data;
    const followUp = parseDateField(nextFollowUpDate);
    const contacted = parseDateField(lastContactedAt);
    if (followUp === undefined && nextFollowUpDate) { badRequest(res, "Next follow-up is not a valid date"); return; }
    if (contacted === undefined && lastContactedAt) { badRequest(res, "Last contacted is not a valid date"); return; }
    // Blank optional text → leave unset.
    const clean = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v === "" ? null : v]));

    const lead = await db().lead.create({
      data: {
        ...clean,
        source: source ?? "OTHER",
        status: status ?? "NEW",
        email: email || null,
        rating: rating || null,
        leadGrade: leadGrade || null,
        value: value ?? null,
        organizationId: orgId,
        createdById: req.userId ?? null,
        nextFollowUpDate: followUp ?? null,
        lastContactedAt: contacted ?? null,
        ...((status ?? "NEW") === "WON" && { convertedAt: new Date() }),
      },
    });
    if (lead.assignedToId) {
      const names = await assigneeNamesById(orgId, [lead.assignedToId]);
      await logLeadEvent(lead.id, req.userId, "ASSIGNMENT", `Assigned to ${names.get(lead.assignedToId) ?? "an employee"}`);
    }
    bustCache(orgId, "/api/leads");
    created(res, lead);
  } catch (e) { serverError(res, e); }
}

// ── Update lead ───────────────────────────────────────────────
export async function updateLead(req: OrgRequest, res: Response): Promise<void> {
  try {
    const data = leadSchema.partial().safeParse(req.body);
    if (!data.success) { badRequest(res, "Invalid data", data.error.flatten()); return; }
    const orgId = req.organizationId!;
    const existing = await db().lead.findFirst({ where: { id: req.params.id as string, organizationId: orgId, isActive: true } });
    if (!existing) { notFound(res, "Lead not found"); return; }

    // "" and null both mean "cleared" for the optional fields.
    const norm = (v: unknown) => (v === "" ? null : v);
    const newAssignee = data.data.assignedToId === undefined ? undefined : (norm(data.data.assignedToId) as string | null);
    const assigneeChanged = newAssignee !== undefined && newAssignee !== existing.assignedToId;

    // WBA: only Shubham (or the owner) may (re)assign a lead — anyone else's
    // attempt to change assignedToId is rejected, not just hidden in the UI.
    if (assigneeChanged && await isWBAOrgId(orgId) && !canAssignWBALeads(req.userEmail, req.memberRole)) {
      forbidden(res, "Only Shubham or the owner can assign a lead to an employee"); return;
    }
    if (assigneeChanged) {
      const badAssignee = await assertAssignableEmployee(orgId, newAssignee);
      if (badAssignee) { badRequest(res, badAssignee); return; }
    }

    const { nextFollowUpDate, lastContactedAt, email, assignedToId: _ignored, ...rest } = data.data;
    const followUp = parseDateField(nextFollowUpDate);
    const contacted = parseDateField(lastContactedAt);
    if (followUp === undefined && nextFollowUpDate) { badRequest(res, "Next follow-up is not a valid date"); return; }
    if (contacted === undefined && lastContactedAt) { badRequest(res, "Last contacted is not a valid date"); return; }
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) if (v !== undefined) clean[k] = norm(v);
    const statusChanged = !!rest.status && rest.status !== existing.status;
    const newRating = rest.rating === undefined ? undefined : (norm(rest.rating) as string | null);
    const ratingChanged = newRating !== undefined && newRating !== existing.rating;

    const lead = await db().lead.update({
      where: { id: existing.id },
      data: {
        ...clean,
        ...(email !== undefined && { email: email || null }),
        ...(assigneeChanged && { assignedToId: newAssignee }),
        ...(nextFollowUpDate !== undefined && { nextFollowUpDate: followUp ?? null }),
        ...(lastContactedAt !== undefined && { lastContactedAt: contacted ?? null }),
        // Auto-set lastContactedAt if status changes to CONTACTED
        ...(rest.status === "CONTACTED" && !lastContactedAt && { lastContactedAt: new Date() }),
        // Remember when it was won — the team report counts wins by this date.
        ...(statusChanged && rest.status === "WON" && !existing.convertedAt && { convertedAt: new Date() }),
      },
    });

    // History: who changed the stage / owner / rating, and when.
    if (statusChanged) {
      await logLeadEvent(lead.id, req.userId, "STATUS_CHANGE", `Status: ${STATUS_LABEL[existing.status] ?? existing.status} → ${STATUS_LABEL[rest.status!] ?? rest.status}`);
    }
    if (assigneeChanged) {
      const names = await assigneeNamesById(orgId, [existing.assignedToId, newAssignee]);
      const was = existing.assignedToId ? names.get(existing.assignedToId) ?? "someone" : null;
      await logLeadEvent(lead.id, req.userId, "ASSIGNMENT", newAssignee
        ? `Assigned to ${names.get(newAssignee) ?? "an employee"}${was ? ` (was ${was})` : ""}`
        : `Unassigned${was ? ` (was ${was})` : ""}`);
    }
    if (ratingChanged) {
      await logLeadEvent(lead.id, req.userId, "RATING", `Rating: ${existing.rating ? RATING_LABEL[existing.rating] ?? existing.rating : "Not rated"} → ${newRating ? RATING_LABEL[newRating] ?? newRating : "Not rated"}`);
    }
    bustCache(orgId, "/api/leads");

    // Fire automation rules if status changed
    if (statusChanged) {
      fireAutomationRules(orgId, "status_changed", rest.status!, lead.id).catch(() => {});
    }

    ok(res, lead);
  } catch (e) { serverError(res, e); }
}

// ── Delete lead ─────────────────────────────────────────────
export async function deleteLead(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (req.memberRole === MemberRole.VIEWER || req.memberRole === MemberRole.STAFF) {
      forbidden(res, "Insufficient permissions to delete"); return;
    }
    const existing = await db().lead.findFirst({ where: { id: req.params.id as string, organizationId: req.organizationId!, isActive: true } });
    if (!existing) { notFound(res, "Lead not found"); return; }

    await db().lead.update({ where: { id: existing.id }, data: { isActive: false } });
    bustCache(req.organizationId!, "/api/leads");
    ok(res, null, "Lead deleted");
  } catch (e) { serverError(res, e); }
}

// ── Add activity ──────────────────────────────────────────────
export async function addLeadActivity(req: OrgRequest, res: Response): Promise<void> {
  try {
    const data = activitySchema.safeParse(req.body);
    if (!data.success) { badRequest(res, "Invalid data", data.error.flatten()); return; }
    const lead = await db().lead.findFirst({ where: { id: req.params.id as string, organizationId: req.organizationId! } });
    if (!lead) { notFound(res, "Lead not found"); return; }

    const { followUpDate, noFollowUp, status, ...rest } = data.data;
    const followUp = followUpDate ? new Date(followUpDate) : null;
    if (followUp && isNaN(followUp.getTime())) { badRequest(res, "Follow-up is not a valid date"); return; }
    const act = await db().leadActivity.create({
      data: {
        leadId: req.params.id as string,
        ...rest,
        createdById: req.userId,
        ...(followUp && { followUpDate: followUp }),
      },
    });

    // An explicit status (the pipeline-stage decision that came out of this
    // call) wins over the old NEW->CONTACTED auto-bump, which only kicks in
    // when the caller doesn't send one at all.
    const newStatus = status ?? (rest.type === "CALL" && lead.status === "NEW" ? "CONTACTED" : undefined);
    if (newStatus && newStatus !== lead.status) {
      await logLeadEvent(lead.id, req.userId, "STATUS_CHANGE", `Status: ${STATUS_LABEL[lead.status] ?? lead.status} → ${STATUS_LABEL[newStatus] ?? newStatus}`);
    }

    // Auto-update lead lastContactedAt and nextFollowUpDate.
    // "No follow-up needed" wins: it clears any pending follow-up and flags the
    // lead so the 48h auto-overdue rule skips it. A real follow-up date clears the flag.
    await db().lead.update({
      where: { id: req.params.id as string },
      data: {
        lastContactedAt: new Date(),
        ...(noFollowUp
          ? { noFollowUp: true, nextFollowUpDate: null }
          : followUp
            ? { nextFollowUpDate: followUp, noFollowUp: false }
            : {}),
        ...(newStatus && { status: newStatus }),
        ...(newStatus === "WON" && lead.status !== "WON" && !lead.convertedAt && { convertedAt: new Date() }),
      },
    });

    if (newStatus && newStatus !== lead.status) {
      fireAutomationRules(req.organizationId!, "status_changed", newStatus, lead.id).catch(() => {});
    }

    bustCache(req.organizationId!, "/api/leads");
    created(res, act);
  } catch (e) { serverError(res, e); }
}

// Header aliases wide enough to cover both our own simple template
// (name,phone,email,company,city) and real CRM exports — HubSpot's contacts
// export in particular splits First/Last Name, calls the phone column
// "Phone Number", and names the company column "Associated Company".
// Same generous-matching + notes-fallback approach as the Cars module's
// importers, so a real export's columns are never silently dropped.
const LEAD_FIELD_ALIASES: Record<string, string[]> = {
  name: ["name", "full name", "contact name", "agency name", "agency"],
  firstName: ["first name"],
  lastName: ["last name"],
  phone: ["phone", "phone number", "mobile", "mobile number", "mobile_phone", "contact number", "contact"],
  email: ["email", "email address", "email_address"],
  company: ["company", "company name", "company_name", "associated company", "organization"],
  website: ["website", "web site", "web", "url", "company website"],
  city: ["city", "location"],
  // "domain" (e.g. barber, clinic, cafe, resale car shop) is just a business
  // category — same idea as "industry", so it's folded into the same column.
  industry: ["industry", "domain", "business domain", "category"],
  leadStatus: ["lead status", "status", "contact status"],
  rating: ["rating", "lead rating", "temperature", "lead temperature", "hot/cold"],
  notesCol: ["notes", "note", "remarks", "comment", "comments"],
  nextFollowUp: ["next follow up date", "next follow-up date", "follow up date", "followup date", "next followup", "next follow up"],
  createDate: ["create date", "created date"],
  lastActivityDate: ["last activity date", "last activity"],
};

function leadPick(row: Record<string, any>, keys: string[]): string {
  for (const k of keys) {
    const v = row[k];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
}

// HubSpot (and similar CRMs') lead-status strings, mapped to our enum —
// generous on purpose since every export spells these slightly differently.
const IMPORT_STATUS_MAP: Record<string, string> = {
  NEW: "NEW", OPEN: "NEW", "OPEN DEAL": "QUALIFIED",
  "ATTEMPTED TO CONTACT": "CONTACTED", "IN PROGRESS": "CONTACTED", CONNECTED: "CONTACTED", CONTACTED: "CONTACTED",
  QUALIFIED: "QUALIFIED", "BAD TIMING": "LOST", UNQUALIFIED: "LOST", LOST: "LOST",
  PROPOSAL: "PROPOSAL", NEGOTIATION: "NEGOTIATION",
  WON: "WON", CUSTOMER: "WON",
};

function parseImportDate(raw: string): Date | undefined {
  if (!raw) return undefined;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? undefined : d;
}

// ── Bulk import leads from CSV ────────────────────────────────
export async function bulkImportLeads(req: OrgRequest, res: Response): Promise<void> {
  try {
    const { leads: rawLeads, campaignId, source = "OTHER", assignedToId } = req.body;
    if (!Array.isArray(rawLeads) || rawLeads.length === 0) {
      badRequest(res, "leads array is required"); return;
    }
    if (rawLeads.length > 1000) { badRequest(res, "Max 1000 leads per import"); return; }

    const results = { created: 0, skipped: 0, errors: [] as string[] };
    const orgId = req.organizationId!;
    if (typeof source !== "string" || !(LEAD_SOURCES as readonly string[]).includes(source)) { badRequest(res, "Unknown source"); return; }
    // Same assignment rule as adding a single lead — the import must not be a
    // way around it.
    if (assignedToId) {
      if (await isWBAOrgId(orgId) && !canAssignWBALeads(req.userEmail, req.memberRole)) {
        forbidden(res, "Only Shubham or the owner can assign leads to an employee"); return;
      }
      const badAssignee = await assertAssignableEmployee(orgId, assignedToId);
      if (badAssignee) { badRequest(res, badAssignee); return; }
    }
    if (campaignId) {
      const campaign = await db().campaign.findFirst({ where: { id: campaignId, organizationId: orgId }, select: { id: true } });
      if (!campaign) { badRequest(res, "Campaign not found"); return; }
    }
    const recognizedKeys = new Set(Object.values(LEAD_FIELD_ALIASES).flat());
    // Deployra: agency leads are scraped from online directories, so Agency
    // Name, Website, Email and Contact (phone) are required on every row —
    // anything else about this importer stays the same for every other org.
    const deployraOrg = await isDeployraOrgId(orgId);

    // Header keys are matched case-/space-insensitively.
    const normRows = rawLeads.map((rawRow: Record<string, unknown>) => {
      const row: Record<string, any> = Object.create(null);
      for (const [k, v] of Object.entries(rawRow ?? {})) row[k.trim().toLowerCase()] = v;
      return row;
    });

    // Deduplicate by phone within the same org: every phone in the file is
    // checked in ONE query (it was one query per row — ~1,000 round trips,
    // minutes on a far-away database, for a full sheet). A phone repeated
    // inside the file is also only created once.
    const filePhones = [...new Set(normRows.map((r: Record<string, any>) => leadPick(r, LEAD_FIELD_ALIASES.phone)).filter(Boolean))] as string[];
    const knownPhones = new Set<string>();
    if (filePhones.length) {
      const existing = await db().lead.findMany({ where: { organizationId: orgId, phone: { in: filePhones } }, select: { phone: true } });
      for (const e of existing as { phone: string | null }[]) if (e.phone) knownPhones.add(e.phone);
    }

    const batchSize = 50;
    let rowNumber = 1; // header is row 1, so the first data row is row 2
    for (let i = 0; i < normRows.length; i += batchSize) {
      const batch = normRows.slice(i, i + batchSize);
      const toCreate: any[] = [];

      for (const row of batch) {
        rowNumber++;

        const directName = leadPick(row, LEAD_FIELD_ALIASES.name);
        const combinedName = [leadPick(row, LEAD_FIELD_ALIASES.firstName), leadPick(row, LEAD_FIELD_ALIASES.lastName)].filter(Boolean).join(" ").trim();
        const name = directName || combinedName;
        if (!name) { results.skipped++; continue; }

        const phone = leadPick(row, LEAD_FIELD_ALIASES.phone);
        const email = leadPick(row, LEAD_FIELD_ALIASES.email);
        const website = leadPick(row, LEAD_FIELD_ALIASES.website);
        const company = leadPick(row, LEAD_FIELD_ALIASES.company);
        const city = leadPick(row, LEAD_FIELD_ALIASES.city);
        const rawStatus = leadPick(row, LEAD_FIELD_ALIASES.leadStatus).toUpperCase();
        const ratingText = leadPick(row, LEAD_FIELD_ALIASES.rating);
        const rawRating = ratingText.toUpperCase();
        const rating = (LEAD_RATINGS as readonly string[]).includes(rawRating) ? rawRating : (rawRating === "MEDIUM" ? "NORMAL" : undefined);
        const status = IMPORT_STATUS_MAP[rawStatus] || "NEW";
        const notesCol = leadPick(row, LEAD_FIELD_ALIASES.notesCol);
        const nextFollowUpDate = parseImportDate(leadPick(row, LEAD_FIELD_ALIASES.nextFollowUp));
        const createdAt = parseImportDate(leadPick(row, LEAD_FIELD_ALIASES.createDate)) ?? new Date();
        const lastContactedAt = parseImportDate(leadPick(row, LEAD_FIELD_ALIASES.lastActivityDate));

        // Website/Email were mandatory here originally, but real-world
        // scraped lead sheets (Google Maps business listings etc.) almost
        // never carry an email and rarely a real website — only Contact is
        // actually enforceable without rejecting nearly every row.
        if (deployraOrg && !phone) {
          results.skipped++;
          results.errors.push(`Row ${rowNumber} (${name}): missing Contact`);
          continue;
        }

        // Deduplicate by phone within same org (looked up above).
        if (phone) {
          if (knownPhones.has(phone)) { results.skipped++; continue; }
          knownPhones.add(phone);
        }

        // Anything not mapped to a real column (e.g. HubSpot's Record ID,
        // Contact owner, Primary Associated Company ID) is preserved as a
        // labeled note line rather than silently dropped.
        const noteLines: string[] = notesCol ? [notesCol] : [];
        if (rawStatus && !IMPORT_STATUS_MAP[rawStatus]) noteLines.push(`Status (from import): ${rawStatus}`);
        if (ratingText && !rating) noteLines.push(`Rating (from import): ${ratingText}`);
        for (const [key, value] of Object.entries(row)) {
          if (recognizedKeys.has(key)) continue;
          const v = (value ?? "").toString().trim();
          if (v) noteLines.push(`${key}: ${v}`);
        }

        toCreate.push({
          id: require("crypto").randomUUID().replace(/-/g, "").substring(0, 25),
          organizationId: orgId,
          name,
          phone: phone || undefined,
          email: email || undefined,
          website: website || undefined,
          company: company || undefined,
          city: city || undefined,
          industry: leadPick(row, LEAD_FIELD_ALIASES.industry) || undefined,
          source,
          status,
          rating,
          createdById: req.userId ?? null,
          ...(status === "WON" && { convertedAt: createdAt }),
          notes: noteLines.length > 0 ? noteLines.join("\n") : undefined,
          campaignId: campaignId || undefined,
          assignedToId: assignedToId || undefined,
          nextFollowUpDate,
          createdAt,
          lastContactedAt,
          updatedAt: new Date(),
        });
      }

      if (toCreate.length > 0) {
        await db().lead.createMany({ data: toCreate, skipDuplicates: true });
        results.created += toCreate.length;
      }
    }

    bustCache(req.organizationId!, "/api/leads");
    ok(res, results);
  } catch (e) { serverError(res, e); }
}

const WBA_SERVICE_CATEGORIES = ["VAPT", "GRC", "SOC", "DIGITAL_FORENSICS", "AWARENESS_TRAINING", "COACHING"];

// ── Convert lead to deal (or, for WBA, straight to a Service Delivery
// project — their actual sales process has no separate Deal/Quotation
// stage before delivery starts) ──────────────────────────────────
export async function convertLeadToDeal(req: OrgRequest, res: Response): Promise<void> {
  try {
    const lead = await db().lead.findFirst({ where: { id: req.params.id as string, organizationId: req.organizationId! } });
    if (!lead) { notFound(res, "Lead not found"); return; }

    if (await isWBAOrgId(req.organizationId!)) {
      const orgId = req.organizationId!;
      const { category, clientDeadline, resources } = req.body as { category?: string; clientDeadline?: string; resources?: string };
      if (!category || !WBA_SERVICE_CATEGORIES.includes(category)) {
        badRequest(res, "A valid service category is required", { category: WBA_SERVICE_CATEGORIES }); return;
      }
      const deadline = clientDeadline ? new Date(clientDeadline) : null;
      if (deadline && isNaN(deadline.getTime())) { badRequest(res, "Client deadline is not a valid date"); return; }
      const clientName = (lead.company || lead.name).trim();

      // The client becomes a real CRM client (Party) — before, the project
      // only carried the name as text, so a won client never showed up under
      // CRM → Parties. Reuse an existing client with the same phone or name.
      const phone = (lead.phone ?? "").trim();
      const existingParty =
        (lead.partyId && await db().party.findFirst({ where: { id: lead.partyId, organizationId: orgId }, select: { id: true } }))
        || (phone && await db().party.findFirst({ where: { organizationId: orgId, isActive: true, OR: [{ phone }, { mobile: phone }] }, select: { id: true } }))
        || await db().party.findFirst({ where: { organizationId: orgId, isActive: true, name: { equals: clientName, mode: "insensitive" } }, select: { id: true } });

      let project: any;
      try {
        project = await prisma.$transaction(async (tx: any) => {
          // Claim the lead first: a second click (or a second person) finds it
          // already Won and stops here instead of creating a duplicate project.
          const claimed = await tx.lead.updateMany({
            where: { id: lead.id, organizationId: orgId, status: { not: "WON" } },
            data: { status: "WON", convertedAt: new Date() },
          });
          if (claimed.count === 0) throw new Error("ALREADY_WON");
          const partyId = existingParty?.id ?? (await tx.party.create({
            data: {
              organizationId: orgId, type: "CUSTOMER", name: clientName,
              phone: phone || null, email: lead.email || null, website: lead.website || null, city: lead.city || null,
              notes: lead.company && lead.name !== lead.company ? `Contact person: ${lead.name}` : null,
            },
            select: { id: true },
          })).id;
          await tx.lead.update({ where: { id: lead.id }, data: { partyId } });
          return tx.wBAProject.create({
            data: {
              organizationId: orgId,
              projectName: clientName,
              clientName,
              description: lead.notes || undefined,
              category,
              resources: resources || undefined,
              clientDeadline: deadline ?? undefined,
              partyId,
              createdById: req.userId,
            },
          });
        });
      } catch (err) {
        if (err instanceof Error && err.message === "ALREADY_WON") { badRequest(res, "This lead is already won — its project was started earlier"); return; }
        throw err;
      }
      await logLeadEvent(lead.id, req.userId, "STATUS_CHANGE", `Status: ${STATUS_LABEL[lead.status] ?? lead.status} → Won`);
      await logLeadEvent(lead.id, req.userId, "CONVERTED", `Started Service Delivery project "${project.projectName}" (${category.replace(/_/g, " ")}); client added to CRM`);
      bustCache(orgId, "/api/leads");
      created(res, { project, message: "Lead converted to a Service Delivery project" });
      return;
    }

    // Deployra: a converted lead becomes a real Project (the generic
    // Project/ProjectMember model, not WBA's WBAProject) that a developer
    // can then be assigned to — see MyWorkPage for the developer-facing view
    // and projects.controller.ts for who's allowed to do that assigning.
    if (await isDeployraOrgId(req.organizationId!)) {
      const project = await db().project.create({
        data: {
          organizationId: req.organizationId!,
          name: lead.company || lead.name,
          description: lead.notes || undefined,
          clientName: lead.company || lead.name,
          managerId: req.userId,
          createdById: req.userId,
        },
      });
      await db().lead.update({ where: { id: req.params.id as string }, data: { status: "WON", convertedAt: new Date() } });
      bustCache(req.organizationId!, "/api/leads");
      created(res, { project, message: "Lead converted to a project" });
      return;
    }

    const deal = await db().deal.create({
      data: {
        organizationId: req.organizationId!,
        title: `${lead.name}${lead.company ? ` — ${lead.company}` : ""}`,
        stage: "QUALIFICATION",
        value: lead.value ?? 0,
        probability: 20,
        partyId: lead.partyId ?? undefined,
        description: lead.notes ?? undefined,
        expectedCloseDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    await db().lead.update({ where: { id: req.params.id as string }, data: { status: "WON", convertedAt: new Date() } });

    ok(res, { deal, message: "Lead converted to deal" });
  } catch (e) { serverError(res, e); }
}

// ── Stats ─────────────────────────────────────────────────────
export async function getLeadStats(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const now = new Date();
    const today = istToday();
    const startOfDay = istDayStart(today)!;
    const endOfDay = istDayEnd(today)!;

    // Overdue: past its follow-up (WBA also: 48h with no follow-up date at
    // all). Leads explicitly marked "no follow-up needed" are never overdue.
    // Assignments store the Employee.id, not the login's User.id.
    const [wba, myEmployeeId] = await Promise.all([isWBAOrgId(orgId), getEmployeeIdForUser(req.userId, orgId)]);
    const overdueWhere = overdueWhereFor(orgId, wba, now);
    const base = { organizationId: orgId, isActive: true };
    const open = { notIn: ["WON", "LOST"] };
    // WBA's Overdue is time-precise (a follow-up at 10:00 is overdue at
    // 10:01), so its "Today" counts only what's still ahead today — the two
    // cards then add up to exactly the Follow-ups Due list they both open.
    const todayWhere = wba
      ? { ...base, status: open, noFollowUp: false, nextFollowUpDate: { gte: now, lte: endOfDay } }
      : { ...base, status: open, nextFollowUpDate: { gte: startOfDay, lte: endOfDay } };
    const [byStatus, bySource, byRating, pipeline, todayFollowUps, overdue, myQueue] = await Promise.all([
      db().lead.groupBy({ by: ["status"], where: base, _count: true }),
      db().lead.groupBy({ by: ["source"], where: base, _count: true }),
      db().lead.groupBy({ by: ["rating"], where: base, _count: true }),
      db().lead.aggregate({ where: { ...base, status: open }, _sum: { value: true } }),
      db().lead.count({ where: todayWhere }),
      db().lead.count({ where: overdueWhere }),
      myEmployeeId ? db().lead.count({ where: { ...base, assignedToId: myEmployeeId, status: open } }) : Promise.resolve(0),
    ]);

    // Total / won / lost come from the status breakdown (they were three
    // more counts over the same rows).
    const statusRows = byStatus as { status: string; _count: number }[];
    const total = statusRows.reduce((sum, r) => sum + r._count, 0);
    const won = statusRows.find((r) => r.status === "WON")?._count ?? 0;
    const lost = statusRows.find((r) => r.status === "LOST")?._count ?? 0;

    const ratings: Record<string, number> = { HOT: 0, WARM: 0, NORMAL: 0, COLD: 0, NONE: 0 };
    for (const r of byRating as { rating: string | null; _count: number }[]) ratings[r.rating ?? "NONE"] = (ratings[r.rating ?? "NONE"] ?? 0) + r._count;

    const convRate = total > 0 ? Math.round((won / total) * 100) : 0;
    ok(res, { total, won, lost, pipeline: pipeline._sum.value || 0, byStatus, bySource, ratings, convRate, todayFollowUps, overdue, myQueue });
  } catch (e) { serverError(res, e); }
}

// ── Excel download ────────────────────────────────────────────
// Same filters as the list on screen (buildLeadWhere), every matching lead
// rather than one page, plus who it's assigned to, who added it and its
// latest logged activity. Managers and above only — it's the whole contact
// list leaving the system — and every download is audit-logged.
const LEADS_EXPORT_MAX = 10000;
export async function exportLeads(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!isManagerRole(req.memberRole)) { forbidden(res, "Only the owner, admins and managers can download leads"); return; }
    const orgId = req.organizationId!;
    const built = await buildLeadWhere(req, req.query as Record<string, string>);
    if ("error" in built) { badRequest(res, built.error); return; }

    const rows: any[] = await db().lead.findMany({
      where: built.where, orderBy: { createdAt: "desc" }, take: LEADS_EXPORT_MAX + 1,
      include: { _count: { select: { activities: true } }, campaign: { select: { name: true } } },
    });
    const truncated = rows.length > LEADS_EXPORT_MAX;
    const leads = truncated ? rows.slice(0, LEADS_EXPORT_MAX) : rows;

    // Latest logged activity per lead (calls/emails/notes — not system entries).
    const lastByLead = new Map<string, any>();
    const ids = leads.map((l) => l.id);
    for (let i = 0; i < ids.length; i += 2000) {
      const acts: any[] = await db().leadActivity.findMany({
        where: { leadId: { in: ids.slice(i, i + 2000) }, type: { in: ["CALL", "EMAIL", "WHATSAPP", "MEETING", "NOTE"] } },
        orderBy: [{ leadId: "asc" }, { createdAt: "desc" }],
        distinct: ["leadId"],
        select: { leadId: true, type: true, callOutcome: true, description: true, createdAt: true, createdById: true },
      });
      for (const a of acts) lastByLead.set(a.leadId, a);
    }
    const [assignees, users] = await Promise.all([
      assigneeNamesById(orgId, leads.map((l) => l.assignedToId)),
      userNamesById([...leads.map((l) => l.createdById), ...[...lastByLead.values()].map((a) => a.createdById)]),
    ]);

    const out = leads.map((l) => {
      const last = lastByLead.get(l.id);
      return {
        id: l.id, name: l.name, company: l.company, phone: l.phone, phone2: l.phone2, email: l.email, website: l.website,
        city: l.city, industry: l.industry, source: l.source, status: l.status, rating: l.rating, leadGrade: l.leadGrade,
        value: l.value, tags: l.tags, notes: l.notes, isDoNotCall: l.isDoNotCall, campaign: l.campaign?.name ?? null,
        assignedTo: l.assignedToId ? assignees.get(l.assignedToId) ?? "Unknown" : null,
        createdBy: l.createdById ? users.get(l.createdById) ?? null : null,
        createdAt: l.createdAt, nextFollowUpDate: l.nextFollowUpDate, noFollowUp: l.noFollowUp,
        lastContactedAt: l.lastContactedAt, convertedAt: l.convertedAt, activityCount: l._count?.activities ?? 0,
        lastActivity: last ? {
          type: last.type, callOutcome: last.callOutcome, description: last.description, createdAt: last.createdAt,
          by: last.createdById ? users.get(last.createdById) ?? null : null,
        } : null,
      };
    });

    writeAuditLog({ organizationId: orgId, userId: req.userId, userEmail: req.userEmail, action: "LEADS_EXPORTED", resource: "Lead", description: `Downloaded ${out.length} lead${out.length === 1 ? "" : "s"}`, metadata: { filters: req.query, count: out.length, truncated }, ipAddress: getIp(req as any) });
    ok(res, { leads: out, total: out.length, truncated, maxRows: LEADS_EXPORT_MAX });
  } catch (e) { serverError(res, e); }
}

// Resolve ?from=&to= (IST YYYY-MM-DD) to a period, defaulting to today.
function periodFrom(q: Record<string, string | undefined>): { from: Date; to: Date; fromStr: string; toStr: string } | null {
  const fromStr = q.from || istToday();
  const toStr = q.to || fromStr;
  const from = istDayStart(fromStr);
  const to = istDayEnd(toStr);
  if (!from || !to || from > to) return null;
  return { from, to, fromStr, toStr };
}

const WORK_TYPES = ["CALL", "EMAIL", "WHATSAPP", "MEETING", "NOTE"];

// ── Team report ───────────────────────────────────────────────
// What each person did in a period (calls, other logged activity, leads
// added, leads won) next to their current workload (open leads, due today,
// overdue). Managers and above only.
export async function getTeamPerformance(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!isManagerRole(req.memberRole)) { forbidden(res, "Only the owner, admins and managers can see the team report"); return; }
    const orgId = req.organizationId!;
    const period = periodFrom(req.query as Record<string, string>);
    if (!period) { badRequest(res, "Pick a valid date range"); return; }
    const { from, to } = period;
    const now = new Date();
    const wba = await isWBAOrgId(orgId);
    const base = { organizationId: orgId, isActive: true };
    const open = { notIn: ["WON", "LOST"] };
    const endOfToday = istDayEnd(istToday())!;
    const inPeriod = { gte: from, lte: to };
    const actWhere = { createdAt: inPeriod, lead: { organizationId: orgId } };

    const [openBy, overdueBy, dueTodayBy, wonBy, addedBy, actsBy, answeredBy, lastActBy, employees] = await Promise.all([
      db().lead.groupBy({ by: ["assignedToId"], where: { ...base, status: open }, _count: true }),
      db().lead.groupBy({ by: ["assignedToId"], where: overdueWhereFor(orgId, wba, now), _count: true }),
      db().lead.groupBy({
        by: ["assignedToId"],
        where: { ...base, status: open, noFollowUp: false, nextFollowUpDate: { gte: wba ? now : istDayStart(istToday())!, lte: endOfToday } },
        _count: true,
      }),
      db().lead.groupBy({ by: ["assignedToId"], where: { ...base, status: "WON", convertedAt: inPeriod }, _count: true }),
      db().lead.groupBy({ by: ["createdById"], where: { ...base, createdAt: inPeriod }, _count: true }),
      db().leadActivity.groupBy({ by: ["createdById", "type"], where: actWhere, _count: true }),
      db().leadActivity.groupBy({ by: ["createdById"], where: { ...actWhere, type: "CALL", callOutcome: "ANSWERED" }, _count: true }),
      db().leadActivity.groupBy({ by: ["createdById"], where: { lead: { organizationId: orgId }, type: { in: WORK_TYPES } }, _max: { createdAt: true } }),
      prisma.employee.findMany({
        where: { organizationId: orgId },
        select: { id: true, name: true, designation: true, status: true, userId: true },
        orderBy: { name: "asc" },
      }),
    ]);

    const countMap = (rows: any[], key: string) => new Map<string | null, number>(rows.map((r) => [r[key] ?? null, r._count]));
    const openM = countMap(openBy, "assignedToId"), overdueM = countMap(overdueBy, "assignedToId");
    const dueM = countMap(dueTodayBy, "assignedToId"), wonM = countMap(wonBy, "assignedToId");
    const addedM = countMap(addedBy, "createdById"), answeredM = countMap(answeredBy, "createdById");
    const lastM = new Map<string, Date>(lastActBy.filter((r: any) => r.createdById).map((r: any) => [r.createdById, r._max.createdAt]));
    const acts = new Map<string, Record<string, number>>();
    for (const r of actsBy as any[]) {
      if (!r.createdById) continue;
      const m = acts.get(r.createdById) ?? {};
      m[r.type] = (m[r.type] ?? 0) + r._count;
      acts.set(r.createdById, m);
    }

    const users = await prisma.user.findMany({
      where: { id: { in: [...new Set([...employees.map((e) => e.userId), ...acts.keys(), ...[...addedM.keys()]].filter((x): x is string => !!x))] } },
      select: { id: true, name: true, lastLoginAt: true },
    });
    const userById = new Map(users.map((u) => [u.id, u]));

    const rowFor = (employeeId: string | null, userId: string | null, name: string, extra: Record<string, unknown>) => {
      const a = (userId && acts.get(userId)) || {};
      const work = (k: string) => a[k] ?? 0;
      return {
        employeeId, userId, name, ...extra,
        lastLoginAt: userId ? userById.get(userId)?.lastLoginAt ?? null : null,
        openLeads: employeeId ? openM.get(employeeId) ?? 0 : 0,
        dueToday: employeeId ? dueM.get(employeeId) ?? 0 : 0,
        overdue: employeeId ? overdueM.get(employeeId) ?? 0 : 0,
        won: employeeId ? wonM.get(employeeId) ?? 0 : 0,
        calls: work("CALL"),
        answeredCalls: userId ? answeredM.get(userId) ?? 0 : 0,
        otherActivities: work("EMAIL") + work("WHATSAPP") + work("MEETING") + work("NOTE"),
        stageChanges: work("STATUS_CHANGE"),
        leadsAdded: userId ? addedM.get(userId) ?? 0 : 0,
        lastActivityAt: userId ? lastM.get(userId) ?? null : null,
      };
    };

    // Everyone currently employed, plus anyone who has left but still holds
    // open leads (those need reassigning, so they must stay visible). A login
    // linked to more than one Employee row (an old record plus a new one) is
    // one person: one row, with the lead counts of all their records added up.
    type Row = ReturnType<typeof rowFor>;
    const byLogin = new Map<string, Row>();
    const rows: Row[] = [];
    for (const e of employees.filter((x) => x.status === "ACTIVE" || (openM.get(x.id) ?? 0) > 0)) {
      const row = rowFor(e.id, e.userId, e.name, { designation: e.designation, active: e.status === "ACTIVE", hasLogin: !!e.userId });
      const prev = e.userId ? byLogin.get(e.userId) : undefined;
      if (!prev) { rows.push(row); if (e.userId) byLogin.set(e.userId, row); continue; }
      prev.openLeads += row.openLeads; prev.dueToday += row.dueToday; prev.overdue += row.overdue; prev.won += row.won;
      if (e.status === "ACTIVE") { prev.employeeId = e.id; (prev as any).active = true; (prev as any).designation = e.designation ?? (prev as any).designation; }
      (prev as any).employeeIds = [...((prev as any).employeeIds ?? [prev.employeeId]), e.id];
    }
    // Logins that did work but have no employee record (e.g. an owner who isn't in HR).
    const covered = new Set(employees.map((e) => e.userId).filter(Boolean));
    for (const uid of new Set([...acts.keys(), ...[...addedM.keys()].filter((x): x is string => !!x)])) {
      if (covered.has(uid)) continue;
      rows.push(rowFor(null, uid, userById.get(uid)?.name ?? "Unknown user", { designation: null, active: true, hasLogin: true }));
    }

    ok(res, {
      from: period.fromStr, to: period.toStr,
      rows,
      unassigned: { openLeads: openM.get(null) ?? 0, dueToday: dueM.get(null) ?? 0, overdue: overdueM.get(null) ?? 0 },
    });
  } catch (e) { serverError(res, e); }
}

// ── Work log ──────────────────────────────────────────────────
// Every call/email/note/stage change logged in a period, newest first, with
// the lead it was on — for one person (?userId=) or the whole team. Managers
// see anyone's; everyone else only their own.
export async function getActivityFeed(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const q = req.query as Record<string, string>;
    const period = periodFrom(q);
    if (!period) { badRequest(res, "Pick a valid date range"); return; }
    const userId = q.userId || undefined;
    if (!isManagerRole(req.memberRole) && userId !== req.userId) {
      forbidden(res, "You can only see your own work log"); return;
    }
    const take = Math.min(Math.max(parseInt(q.limit ?? "300") || 300, 1), 1000);
    const acts: any[] = await db().leadActivity.findMany({
      where: { createdAt: { gte: period.from, lte: period.to }, lead: { organizationId: orgId }, ...(userId && { createdById: userId }) },
      orderBy: { createdAt: "desc" },
      take,
      include: { lead: { select: { id: true, name: true, company: true, status: true, phone: true } } },
    });
    const names = await userNamesById(acts.map((a) => a.createdById));
    ok(res, { from: period.fromStr, to: period.toStr, activities: acts.map((a) => ({ ...a, createdByName: a.createdById ? names.get(a.createdById) ?? null : null })) });
  } catch (e) { serverError(res, e); }
}

// ── Campaigns ─────────────────────────────────────────────────
export async function listCampaigns(req: OrgRequest, res: Response): Promise<void> {
  try {
    const campaigns = await db().campaign.findMany({
      where: { organizationId: req.organizationId! },
      include: { _count: { select: { leads: true } } },
      orderBy: { createdAt: "desc" },
    });
    ok(res, campaigns);
  } catch (e) { serverError(res, e); }
}

export async function createCampaign(req: OrgRequest, res: Response): Promise<void> {
  try {
    const data = campaignSchema.safeParse(req.body);
    if (!data.success) { badRequest(res, "Invalid data", data.error.flatten()); return; }
    const campaign = await db().campaign.create({
      data: {
        ...data.data,
        organizationId: req.organizationId!,
        startDate: data.data.startDate ? new Date(data.data.startDate) : undefined,
        endDate: data.data.endDate ? new Date(data.data.endDate) : undefined,
      },
    });
    created(res, campaign);
  } catch (e) { serverError(res, e); }
}

// ── Internal: fire automation rules ──────────────────────────
async function fireAutomationRules(orgId: string, trigger: string, triggerValue: string, leadId: string) {
  const rules = await db().leadAutomationRule.findMany({
    where: { organizationId: orgId, isActive: true, trigger, triggerValue },
  });

  for (const rule of rules) {
    try {
      const cfg = rule.actionConfig as any;
      if (rule.actionType === "create_followup") {
        const followUpDate = new Date(Date.now() + (cfg.daysAhead ?? 1) * 86400000);
        await db().leadActivity.create({
          data: {
            leadId,
            type: "NOTE",
            subject: cfg.subject ?? "Auto Follow-up",
            description: cfg.message ?? `Auto follow-up scheduled by rule: ${rule.name}`,
            followUpDate,
          },
        });
        await db().lead.update({ where: { id: leadId }, data: { nextFollowUpDate: followUpDate } });
      } else if (rule.actionType === "add_tag") {
        const lead = await db().lead.findUnique({ where: { id: leadId } });
        if (lead && cfg.tag && !lead.tags.includes(cfg.tag)) {
          await db().lead.update({ where: { id: leadId }, data: { tags: { push: cfg.tag } } });
        }
      } else if (rule.actionType === "update_grade") {
        await db().lead.update({ where: { id: leadId }, data: { leadGrade: cfg.grade } });
      } else if (rule.actionType === "assign_to") {
        await db().lead.update({ where: { id: leadId }, data: { assignedToId: cfg.userId } });
      }
      await db().leadAutomationRule.update({ where: { id: rule.id }, data: { executionCount: { increment: 1 } } });
    } catch {}
  }
}
