import { Response } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { OrgRequest } from "../middleware/orgContext";
import { ok, created, badRequest, notFound, forbidden, serverError, conflict } from "../utils/response";
import { assertCarsSection, hasCarsSectionAccess, hasAnyCarsSectionAccess, CarsSection } from "../middleware/requireModuleAccess";
import { bustCache } from "../middleware/cacheMiddleware";
import { writeAuditLog, getIp } from "../utils/auditLog";
import { isShreyaCarsOrgId, isShreyaCarsNonAdmin } from "../utils/shreyaCarsOrg";
import { getEmployeeIdForUser } from "../utils/employeeLookup";
import { MemberRole, Prisma } from "@prisma/client";
import { apiCache } from "../lib/cache";

const db = () => (prisma as any);

// Client convention: names, identifiers and catalog values are recorded in
// caps across every register (paper and this one) — applied at write time
// so it's consistent everywhere the value is shown or exported, not just a
// display trick on one screen. Deliberately NOT applied to email, phone,
// notes/address (long free text reads worse shouting) or anything already
// validated against a fixed enum.
function up(s?: string | null): string | undefined {
  return s ? s.toUpperCase() : (s === "" ? "" : undefined);
}

// "Not Contacted" = buyer leads with no value yet in the "Lead Status" custom
// field (the free-text call-outcome field set from the Edit Lead modal;
// distinct from the HOT/WARM/COLD `status` enum). Shared by listCarLeads'
// notContacted filter, the dashboard's "due today" worklist, and the
// Buyer Leads stat tile, so all three agree on exactly the same leads.
const NOT_CONTACTED_DEFAULT_WINDOW_DAYS = 60;

// Looked up by every Not Contacted / Contacted / due-today query and every
// stats call; the field itself is created once per org and kept. A minute's
// cache saves a round trip on each of those without ever going stale for long.
const LEAD_STATUS_FIELD_TTL_MS = 60_000;
async function getLeadStatusFieldId(orgId: string): Promise<string | null> {
  const cacheKey = `leadstatusfield:${orgId}`;
  const cached = apiCache.get<string | null>(cacheKey);
  if (cached !== undefined) return cached;
  const field = await db().customField.findUnique({
    where: { organizationId_entity_fieldKey: { organizationId: orgId, entity: "CAR_BUYER_LEAD", fieldKey: "lead_status" } },
    select: { id: true },
  });
  const id = field?.id ?? null;
  apiCache.set(cacheKey, id, LEAD_STATUS_FIELD_TTL_MS);
  return id;
}

// `raw` is the `notContactedSince` query param: "all" = no lower bound (every
// historical lead), an ISO date = that explicit bound, absent = the default
// recency window. Org-wide buyer-lead history can run into the tens of
// thousands, almost none of which have ever touched this brand-new field —
// without a bound "not contacted" would mean "basically everything," which
// isn't an actionable worklist for anyone.
function resolveNotContactedSince(raw: string | undefined): Date | undefined {
  if (raw === "all") return undefined;
  if (raw) {
    const d = new Date(raw);
    if (!isNaN(d.getTime())) { d.setHours(0, 0, 0, 0); return d; }
  }
  const d = new Date();
  d.setDate(d.getDate() - NOT_CONTACTED_DEFAULT_WINDOW_DAYS);
  d.setHours(0, 0, 0, 0);
  return d;
}

// Builds the Prisma `where` for "buyer leads with no Lead Status value",
// optionally bounded to leads created on/after `since` (undefined = no bound).
async function notContactedWhere(orgId: string, since: Date | undefined): Promise<Record<string, unknown>> {
  const where: Record<string, unknown> = { organizationId: orgId, leadType: "BUYER", isDoNotCall: false };
  if (since) where.createdAt = { gte: since };
  const fieldId = await getLeadStatusFieldId(orgId);
  if (fieldId) {
    const contacted = await db().customFieldValue.findMany({ where: { customFieldId: fieldId, value: { not: "" } }, select: { entityId: true } });
    const contactedIds = contacted.map((c: { entityId: string }) => c.entityId);
    if (contactedIds.length) where.id = { notIn: contactedIds };
  }
  return where;
}

// Buyer/Seller Leads "enquiry date" filter (createdFrom/createdTo query
// params). Matches on createdAt, which bulk import sets to the sheet's
// enquiry date (see bulkImportCarLeads), so imported and hand-added leads
// are filtered on the same meaning. The browser sends full ISO timestamps
// for its own local-day boundaries (from inclusive, to exclusive): this
// server runs in UTC, so it can't tell where an IST "1 November" begins.
// Returns undefined when neither bound is given, null when one is malformed.
function createdAtRange(rawFrom: unknown, rawTo: unknown): { gte?: Date; lt?: Date } | undefined | null {
  const range: { gte?: Date; lt?: Date } = {};
  for (const [key, raw] of [["gte", rawFrom], ["lt", rawTo]] as const) {
    if (raw === undefined || raw === "") continue;
    const d = new Date(String(raw));
    if (isNaN(d.getTime())) return null;
    range[key] = d;
  }
  return range.gte || range.lt ? range : undefined;
}

// Leads with a non-empty imported/maintained "Lead Status" custom field are
// treated as contacted. Keep this paired with notContactedWhere() so the two
// Buyer Leads filters use the same source of truth.
async function contactedWhere(orgId: string): Promise<Record<string, unknown>> {
  const where: Record<string, unknown> = { organizationId: orgId, leadType: "BUYER", isDoNotCall: false };
  const fieldId = await getLeadStatusFieldId(orgId);
  if (!fieldId) {
    where.id = "__NO_CONTACTED_LEADS__";
    return where;
  }
  const contacted = await db().customFieldValue.findMany({
    where: { customFieldId: fieldId, value: { not: "" } },
    select: { entityId: true },
  });
  const ids = contacted.map((value: { entityId: string }) => value.entityId);
  where.id = { in: ids };
  return where;
}

// Shreya Cars: importing, exporting (CSV templates are client-side, but the
// Download Leads export, every bulk import and the historical-data import
// are server calls) and the Reports tab are admin-only: the Owner/Admin
// login. Other orgs keep them for every login, unchanged. Returns true when
// the caller may go on; otherwise it has already answered 403.
async function assertCarsAdminTools(req: OrgRequest, res: Response): Promise<boolean> {
  if (await isShreyaCarsNonAdmin(req.organizationId!, req.memberRole)) {
    forbidden(res, "Only the admin login can use import, export, downloads and reports.");
    return false;
  }
  return true;
}

// Call-outcome stages that don't move the deal forward — per the client's
// own flow chart, each of these must carry a next-follow-up date so the lead
// doesn't go cold. Checked against the EFFECTIVE stage/date (existing value
// merged with whatever the request is changing), not just the raw request
// body, so a partial update can't leave a CNR/BUSY/PRODUCT_NOT_FOUND lead
// with no reminder by only touching one of the two fields.
const CAR_LEAD_FOLLOWUP_REQUIRED_STAGES = new Set(["CNR", "BUSY", "PRODUCT_NOT_FOUND"]);

function computeWarrantyEndDate(soldAt: Date | undefined | null, warrantyMonths: number | undefined | null): Date | undefined {
  if (!warrantyMonths) return undefined;
  const base = soldAt ?? new Date();
  const end = new Date(base);
  end.setMonth(end.getMonth() + warrantyMonths);
  return end;
}

// Zod's `.partial()` does NOT re-wrap a `.default(...)` field in `.optional()`
// — it already reports itself as optional, since it accepts a missing value.
// That means a key the caller never sent still gets filled in with its schema
// default (e.g. PATCHing just `{ color: "Red" }` on vehicleSchema, which has
// `status` defaulted to "IN_STOCK", would silently un-sell a SOLD vehicle;
// same for insuranceSchema's `type` default). Filtering the parsed result
// down to keys actually present on the raw request body keeps a partial
// update genuinely partial. Same fix already applied in projects.controller.ts.
function onlyProvided<T extends Record<string, unknown>>(body: Record<string, unknown>, parsed: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(body)) {
    if (key in parsed) out[key as keyof T] = parsed[key as keyof T];
  }
  return out;
}

// A registration number identifies one physical vehicle, so it's the
// duplicate key for Vehicles (the same owner/phone with several vehicles is
// normal). Compared with spaces/dashes stripped — "MH 15 KC 8870" is
// "MH15KC8870". A value with no digits ("NEW", "NA", "TBA") is a placeholder
// for a not-yet-registered car, never a duplicate of another one.
function regNoKey(reg?: string | null): string | null {
  const key = (reg ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return /\d/.test(key) ? key : null;
}

async function findVehicleByRegNo(organizationId: string, reg: string | null | undefined, excludeId?: string) {
  const key = regNoKey(reg);
  if (!key) return null;
  const rows = await prisma.$queryRaw<{ id: string; make: string; model: string; ownerName: string | null; sellerName: string | null }[]>`
    SELECT id, make, model, "ownerName", "sellerName" FROM "Vehicle"
    WHERE "organizationId" = ${organizationId}
      AND regexp_replace(upper(coalesce("registrationNo", '')), '[^A-Z0-9]', '', 'g') = ${key}
      AND id <> ${excludeId ?? ""}
    LIMIT 1`;
  return rows[0] ?? null;
}

function regNoTakenMessage(reg: string, v: { make: string; model: string; ownerName: string | null; sellerName: string | null }): string {
  const who = v.ownerName || v.sellerName;
  return `Registration number ${reg} is already in Vehicles & Insurance (${v.make} ${v.model}${who ? ` — ${who}` : ""}). Open that vehicle instead of adding it again.`;
}

// ── Validators ───────────────────────────────────────────────
const carLeadSchema = z.object({
  leadType: z.enum(["BUYER", "SELLER", "PRE_ORDER"]).default("BUYER"),
  name: z.string().min(1).regex(/^[A-Za-z ]+$/, "Letters only"),
  // Required — Zod's .partial() (used for updates) turns this back into
  // .optional(), so an update that omits phone entirely still leaves it
  // untouched; one that explicitly sends "" is still rejected either way.
  // Exactly 10 digits — no country code, spaces or dashes.
  phone: z.string().regex(/^\d{10}$/, "Phone must be exactly 10 digits"),
  email: z.string().email().optional().or(z.literal("")),
  interestedMake: z.string().optional(),
  interestedModel: z.string().optional(),
  additionalInterestedVehicles: z.array(z.object({ make: z.string(), model: z.string() })).optional(),
  budgetMin: z.number().optional(),
  budgetMax: z.number().optional(),
  hasExchangeVehicle: z.boolean().optional(),
  tradeInVehicle: z.string().optional(),
  // No .default() any more — Lead Source must be an explicit choice, same
  // reasoning as phone above.
  source: z.enum(["WALK_IN", "PHONE", "WEBSITE", "INSTAGRAM", "META_ADS", "SEO", "REFERRAL", "RS", "DS", "CTE", "OLX", "CAR_DEKHO", "OTHER"]),
  // Manual label typed in when source = OTHER (e.g. "Newspaper Ad") — only
  // meaningful alongside source: OTHER, where it's required (checked in the
  // controller against the *effective* source, same pattern as the
  // follow-up-date-required check below). Letters/spaces only.
  sourceOther: z.string().regex(/^[A-Za-z ]*$/, "Letters only").optional(),
  // Quick-add cosmetic name for Assign To — see Organization.carsAssigneeLabels.
  assignedToLabel: z.string().max(60).optional(),
  status: z.enum(["NEW", "HOT", "WARM", "COLD", "URGENT", "CONTACTED", "NOT_INTERESTED", "CONVERTED", "LOST"]).default("NEW"),
  // "Lead Status" pipeline filter — separate from `status` ("Lead Rating")
  // above, per the client's two-filter tracking sheet.
  leadStage: z.enum(["SEARCHING_CAR", "DETAILS_SENT", "TEST_DRIVE_PLANNED", "TEST_DRIVE_DONE", "IN_NEGOTIATION", "BOOKED", "CNR", "BUSY", "PRODUCT_NOT_FOUND", "ENQUIRY", "VALUATION", "INSPECTION", "OFFER_MADE", "DOCUMENTATION", "ACQUIRED"]).optional(),
  notes: z.string().optional(),
  isDoNotCall: z.boolean().optional(),
  testDriveDone: z.boolean().optional(),
  bookingDone: z.boolean().optional(),
  lastContactedAt: z.string().optional(),
  assignedToId: z.string().optional(),
  nextFollowUpDate: z.string().optional(),
  convertedVehicleId: z.string().optional(),
  // Date the enquiry came in (YYYY-MM-DD) — stored as createdAt, which is
  // what every report and the Enquiry Date column already use. Defaults to now.
  enquiryDate: z.string().optional(),

  // Shared buyer/seller
  location: z.string().optional(),

  // Buyer-only intake fields
  preferredYearFrom: z.number().int().optional(),
  preferredYearTo: z.number().int().optional(),
  fuelPreferences: z.array(z.string()).optional(),
  transmissionPreferences: z.array(z.string()).optional(),
  colorPreference: z.string().optional(),
  registrationPref: z.enum(["LOCAL", "ANY"]).optional(),
  purchasePlan: z.enum(["IMMEDIATE", "WITHIN_A_WEEK", "WITHIN_A_MONTH", "ASAP"]).optional(),
  paymentPreference: z.enum(["CASH", "LOAN"]).optional(),
  budgetRangeText: z.string().optional(),

  // Seller-only intake fields (the car being sold)
  variant: z.string().optional(),
  fuelType: z.string().optional(),
  transmission: z.string().optional(),
  mfgYear: z.string().optional(),
  mfgMonth: z.number().int().min(1).max(12).optional(),
  regYear: z.number().int().optional(),
  regMonth: z.number().int().min(1).max(12).optional(),
  sellerInsuranceType: z.enum(["THIRD_PARTY", "COMPREHENSIVE", "ZERO_DEP"]).optional(),
  insuranceValidTill: z.string().optional(),
  kms: z.number().int().optional(),
  showroomHistory: z.enum(["YES", "NO", "PARTIAL"]).optional(),
  hypothecationStatus: z.enum(["YES", "CLOSED", "NO"]).optional(),
  refurbNotes: z.string().optional(),
});

const vehicleSchema = z.object({
  // Not required — a vehicle can be entered before Make/Model are known and
  // filled in later; createVehicle/updateVehicle fall back to "Unknown"
  // rather than blocking the save.
  make: z.string().optional(),
  model: z.string().optional(),
  variant: z.string().optional(),
  year: z.number().int().optional(),
  registrationNo: z.string().optional(),
  chassisNo: z.string().optional(),
  engineNo: z.string().optional(),
  color: z.string().optional(),
  odometer: z.number().int().optional(),
  fuelType: z.string().optional(),
  transmission: z.string().optional(),
  purchasePrice: z.number().optional(),
  sellerName: z.string().regex(/^[A-Za-z ]*$/, "Letters only").optional(),
  sellerPhone: z.string().regex(/^\d{10}$/, "Phone must be exactly 10 digits").optional().or(z.literal("")),
  sellerEmail: z.string().email().optional().or(z.literal("")),
  purchasedAt: z.string().optional(),
  registrationDate: z.string().optional(),
  salePrice: z.number().optional(),
  status: z.enum(["IN_STOCK", "RESERVED", "SOLD"]).default("IN_STOCK"),
  ownerName: z.string().regex(/^[A-Za-z ]*$/, "Letters only").optional(),
  ownerPhone: z.string().regex(/^\d{10}$/, "Phone must be exactly 10 digits").optional().or(z.literal("")),
  ownerEmail: z.string().email().optional().or(z.literal("")),
  ownerAddress: z.string().optional(),
  soldAt: z.string().optional(),
  warrantyMonths: z.number().int().optional(),
  assignedToId: z.string().optional(),
  // Quick-add cosmetic name for Handled By — see Organization.carsAssigneeLabels.
  assignedToLabel: z.string().max(60).optional(),
  notes: z.string().optional(),
  isDoNotCall: z.boolean().optional(),

  // Is this customer new to the dealership or have they dealt with us
  // before (and if so, as a buyer or seller)? Required together — see the
  // controller check right after parsing.
  customerType: z.enum(["NEW", "PRE_EXISTING"]).default("NEW"),
  preExistingType: z.enum(["BUYER", "SELLER"]).optional(),

  // Post-sale handoff checklist ("becomes a customer" — see CarLead flow)
  docSentToRto: z.boolean().optional(),
  docSentToRtoAt: z.string().optional(),
  docDelayChecklistNote: z.string().optional(),
  addedToInsuranceGateway: z.boolean().optional(),
  addedToInsuranceGatewayAt: z.string().optional(),
});

const insuranceSchema = z.object({
  provider: z.string().min(1),
  policyNumber: z.string().optional(),
  type: z.enum(["THIRD_PARTY", "COMPREHENSIVE", "ZERO_DEP"]).default("THIRD_PARTY"),
  startDate: z.string(),
  endDate: z.string(),
  premium: z.number().optional(),
  idv: z.number().optional(),
  odAmount: z.number().optional(),
  ncb: z.number().optional(),
  paymentMode: z.string().optional(),
  sharing: z.string().optional(),
  source: z.string().optional(),
  renewedBy: z.string().optional(),
  notes: z.string().optional(),
  nextFollowUpDate: z.string().optional(),
});

// Deal-terms captured once a buyer or seller lead reaches IN_NEGOTIATION/BOOKED.
const carBookingSchema = z.object({
  carPrice: z.number().optional(),
  commission: z.number().optional(),
  paymentType: z.enum(["CASH", "FINANCE"]).optional(),
  rtoCharge: z.number().optional(),
  warranty: z.string().optional(),
  extraWork: z.string().optional(),
  rsaIncluded: z.boolean().optional(),
  rsaAmount: z.number().optional(),
  finalPrice: z.number().optional(),
  deliveryDate: z.string().optional(),
  termsAndConditions: z.string().optional(),
  insuranceIncluded: z.boolean().optional(),
  notes: z.string().optional(),
});

// Post-booking delivery checklist for a buyer or seller lead. The Delivery Note file
// itself is attached via the generic Document endpoint (entityType:
// "CAR_DELIVERY", entityId: the CarDelivery row's id) — deliveryNoteAdded
// here is just the checklist tick, not the file.
const carDeliverySchema = z.object({
  checkedOut: z.boolean().optional(),
  documentsAdded: z.boolean().optional(),
  deliveryNoteAdded: z.boolean().optional(),
  deliveryDone: z.boolean().optional(),
  notes: z.string().optional(),
});

// Follow-up history entry — one logged call/note per row (see
// CarLeadActivity / VehicleInsuranceActivity schema comments). Logging one
// also sets the lead/policy's nextFollowUpDate when a date is given, same
// combined action as the CRM Leads module's addLeadActivity.
const activityLogSchema = z.object({
  note: z.string().min(1, "Note is required"),
  followUpDate: z.string().optional(),
});

// ═══════════════════════════════════════════════════════════════
// Leads
// ═══════════════════════════════════════════════════════════════

export function listCarLeads(req: OrgRequest, res: Response): Promise<void> {
  return queryCarLeads(req, res, "list");
}

// "Download Leads" (GET /cars/leads/export): runs the exact same filter and
// access logic as the list (status/stage/salesperson/date/search, section
// access, Shreya Cars own-leads scope), so the file always matches what the
// user is looking at — just every matching row instead of one 50-row page.
export async function exportCarLeads(req: OrgRequest, res: Response): Promise<void> {
  if (!(await assertCarsAdminTools(req, res))) return;
  return queryCarLeads(req, res, "export");
}

// List endpoints take ?limit= from the client; without a ceiling one request
// (or a crafted one) could ask for every row of a 30,000-row table at once.
// 500 is above anything the UI asks for (pages of 50, worklists of 200).
const LIST_LIMIT_MAX = 500;
function clampListLimit(raw: unknown, fallback = 50): number {
  const n = parseInt(String(raw ?? ""));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, LIST_LIMIT_MAX);
}

async function queryCarLeads(req: OrgRequest, res: Response, mode: "list" | "export"): Promise<void> {
  try {
    const { status, leadStage, search, assignedToId, dnc, followUp, leadType, contacted, notContacted, notContactedSince, createdFrom, createdTo, page = "1", limit = "50" } = req.query as Record<string, string>;
    const dateRange = createdAtRange(createdFrom, createdTo);
    if (dateRange === null) { badRequest(res, "Invalid date range"); return; }
    const pageNum = Math.max(parseInt(page) || 1, 1);
    const take = clampListLimit(limit);
    const skip = (pageNum - 1) * take;
    const orgId = req.organizationId!;
    // The lookups the filter needs don't depend on each other — fetch them
    // together. Awaited one by one they were up to four sequential DB round
    // trips before the list query could even start (~170 ms each on prod).
    const [contactFilter, dueNotContacted, ownLeads] = await Promise.all([
      contacted === "true" ? contactedWhere(orgId)
        : notContacted === "true" ? notContactedWhere(orgId, resolveNotContactedSince(notContactedSince))
        : Promise.resolve(null),
      followUp === "due" ? notContactedWhere(orgId, resolveNotContactedSince(undefined)) : Promise.resolve(null),
      shreyaCarsOwnLeadsScope(req),
    ]);
    const where: any = { organizationId: orgId, isDoNotCall: dnc === "true" };
    // status=ALL: every rating, Lost / Not Interested included.
    if (status && status !== "ALL") where.status = status;
    if (leadStage) where.leadStage = leadStage;
    if (assignedToId) where.assignedToId = assignedToId;
    // "Not Contacted" worklist — see notContactedWhere() above. Bounded to a
    // recency window by default (override with notContactedSince=<date> or
    // "all") since the unbounded set can be the org's entire buyer-lead
    // history, most of which predates this field and was never meant to
    // count as "needs a first call."
    if (contactFilter) Object.assign(where, contactFilter);
    // An explicit enquiry-date range replaces Not Contacted's default
    // recency window rather than intersecting with it — "This year" should
    // mean the whole year, not silently just the last 60 days of it.
    if (dateRange) where.createdAt = dateRange;
    where.isDoNotCall = dnc === "true";
    // "Due today or overdue" worklist — same shape as the CRM Leads module's
    // equivalent filter, used by the dashboard's Today's Follow-ups panel.
    // Also surfaces recent never-contacted buyer leads (no nextFollowUpDate
    // at all yet) — a brand-new enquiry needs calling today just as much as
    // one with an explicit overdue follow-up date, but was previously
    // invisible to this worklist since it has no date to be "due" on.
    if (followUp === "due") {
      const endOfToday = new Date();
      endOfToday.setHours(23, 59, 59, 999);
      where.status = { notIn: ["CONVERTED", "LOST", "NOT_INTERESTED"] };
      where.isDoNotCall = false;
      where.OR = [
        { nextFollowUpDate: { lte: endOfToday } },
        dueNotContacted,
      ];
    }
    // Follow-ups tab: every open lead with any follow-up date at all — past,
    // today, or scheduled far in the future — buyer and seller leads both.
    if (followUp === "all") {
      where.status = { notIn: ["CONVERTED", "LOST", "NOT_INTERESTED"] };
      where.nextFollowUpDate = { not: null };
      where.isDoNotCall = false;
    }
    // Buyer Leads tab defaults to BUYER for backward compatibility; Seller
    // Leads passes leadType=SELLER; the Follow-ups tab (followUp=all) shows
    // both unless a specific leadType is also requested. Each branch is also
    // where section-level access is enforced — a Buyer-only user asking for
    // SELLER (or the all-sections Follow-ups view) only ever gets back what
    // they're allowed to see, not just a blocked request.
    if (leadType) {
      if (!(await assertCarsSection(req, res, leadType as CarsSection))) return;
      where.leadType = leadType;
    } else if (followUp === "all") {
      // Generic over however many lead-bearing sections exist (Buyer,
      // Seller, Pre-order — anything added later too) rather than a
      // hardcoded two-way check, so a new section can never leak into this
      // view for someone who doesn't actually have it, and someone with
      // only the new section isn't wrongly shut out of their own follow-ups.
      const leadSections: CarsSection[] = ["BUYER", "SELLER", "PRE_ORDER"];
      const accessFlags = await Promise.all(leadSections.map(s => hasCarsSectionAccess(req, s)));
      const allowedTypes = leadSections.filter((_, i) => accessFlags[i]);
      if (allowedTypes.length === 0) { forbidden(res, "You do not have access to any Cars lead section."); return; }
      if (allowedTypes.length < leadSections.length) where.leadType = { in: allowedTypes };
      // else every section allowed — leave leadType unfiltered.
    } else {
      if (!(await assertCarsSection(req, res, "BUYER"))) return;
      where.leadType = "BUYER";
    }
    // Shreya Cars: several logins are shared section accounts (Buyer
    // Section, Seller Section, Buyer & Seller Section, ...), not personal
    // ones — so "assigned to me" has to be enforced server-side rather than
    // left as an optional filter. Only the Owner sees the full pool;
    // everyone else (including Manager-role logins) only ever sees leads
    // already assigned to their own account. Overrides any assignedToId the
    // request tried to set, so it can't be bypassed.
    if (ownLeads) where.assignedToId = ownLeads.assignedToId;
    if (search) {
      const searchOr = [
        { name: { contains: search, mode: "insensitive" } },
        { phone: { contains: search } },
        { email: { contains: search, mode: "insensitive" } },
        { interestedMake: { contains: search, mode: "insensitive" } },
        { interestedModel: { contains: search, mode: "insensitive" } },
      ];
      // Combine with the follow-up worklist's own OR instead of replacing it
      // (searching inside "Due" used to drop the due-date condition).
      if (where.OR) { where.AND = [...(where.AND ?? []), { OR: where.OR }, { OR: searchOr }]; delete where.OR; }
      else where.OR = searchOr;
    }
    // Closed-as-lost leads (Lost / Not Interested) leave the everyday lists;
    // pick them in the Status filter, or find them by searching.
    if (!status && !search && !followUp) where.status = { notIn: ["LOST", "NOT_INTERESTED"] };
    // Explicit follow-up dates first (most overdue first); never-contacted
    // leads have no date to sort by, so Postgres puts them last by default —
    // a secondary sort by newest-first keeps the freshest enquiries at the
    // top of that trailing group instead of an arbitrary one.
    const orderBy: any = (followUp === "due" || followUp === "all")
      ? [{ nextFollowUpDate: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }]
      : { createdAt: "desc" };
    if (mode === "export") { await sendCarLeadsExport(req, res, where, orderBy); return; }
    const [leads, total] = await Promise.all([
      db().carLead.findMany({ where, skip, take, orderBy, include: { booking: true, delivery: true } }),
      db().carLead.count({ where }),
    ]);

    // assignedToId has no Prisma relation — attach display names manually
    // for the cross-assignee follow-up worklists. Both lookups only need the
    // page of leads, so they run together.
    const needNames = followUp === "due" || followUp === "all";
    const [nameById, withLinks] = await Promise.all([
      needNames ? assigneeNamesById(orgId, leads.map((l: any) => l.assignedToId)) : Promise.resolve(null),
      attachLinkedLeads(req, leads as any[]),
    ]);
    const leadsOut = nameById
      ? withLinks.map((l: any) => ({ ...l, assignedTo: l.assignedToId ? { name: nameById.get(l.assignedToId) ?? "Unknown" } : null }))
      : withLinks;

    ok(res, { leads: leadsOut, total, page: pageNum, limit: take });
  } catch (e) { serverError(res, e); }
}

// One download is capped so a very large org can't exhaust the server's
// memory; far above any current org's lead count. The response says when
// it was hit, and the page tells the user to narrow the filters.
const LEADS_EXPORT_MAX_ROWS = 20000;

// Export half of queryCarLeads: `where`/`orderBy` are already fully built
// (filters + access scope), this only fetches every matching row and adds
// what a spreadsheet needs that the list view doesn't send — salesperson
// names and custom-field values (imported sheet columns like "Lead Status").
async function sendCarLeadsExport(req: OrgRequest, res: Response, where: any, orderBy: any): Promise<void> {
  const orgId = req.organizationId!;
  const rows: any[] = await db().carLead.findMany({ where, orderBy, take: LEADS_EXPORT_MAX_ROWS + 1 });
  const truncated = rows.length > LEADS_EXPORT_MAX_ROWS;
  const leads = truncated ? rows.slice(0, LEADS_EXPORT_MAX_ROWS) : rows;

  const nameById = await assigneeNamesById(orgId, leads.map(l => l.assignedToId));

  const entities = [...new Set(leads.map(l => (l.leadType === "SELLER" ? "CAR_SELLER_LEAD" : "CAR_BUYER_LEAD")))];
  const fields: { id: string; label: string }[] = entities.length
    ? await db().customField.findMany({ where: { organizationId: orgId, entity: { in: entities }, isActive: true }, select: { id: true, label: true }, orderBy: { sortOrder: "asc" } })
    : [];
  const valuesByLead = new Map<string, Record<string, string>>();
  if (fields.length) {
    const fieldIds = fields.map(f => f.id);
    const leadIds = leads.map(l => l.id);
    for (let i = 0; i < leadIds.length; i += 5000) {
      const values: { customFieldId: string; entityId: string; value: string | null }[] = await db().customFieldValue.findMany({
        where: { customFieldId: { in: fieldIds }, entityId: { in: leadIds.slice(i, i + 5000) }, value: { not: "" } },
        select: { customFieldId: true, entityId: true, value: true },
      });
      for (const v of values) {
        if (!v.value?.trim()) continue;
        const forLead = valuesByLead.get(v.entityId) ?? {};
        forLead[v.customFieldId] = v.value;
        valuesByLead.set(v.entityId, forLead);
      }
    }
  }
  // Only the custom fields that actually hold a value for one of these
  // leads become columns — many orgs carry dozens of empty imported ones.
  const usedFieldIds = new Set<string>();
  for (const forLead of valuesByLead.values()) for (const id of Object.keys(forLead)) usedFieldIds.add(id);
  const customFields = fields.filter(f => usedFieldIds.has(f.id));

  const out = leads.map(l => ({
    ...l,
    assignedToName: l.assignedToId ? (nameById.get(l.assignedToId) ?? null) : null,
    customValues: valuesByLead.get(l.id) ?? {},
  }));

  // Customer phone numbers leave the system here, so every download is
  // recorded: who, which filters, how many rows.
  const typeLabel = typeof where.leadType === "string" ? where.leadType.toLowerCase() + " " : "";
  writeAuditLog({ organizationId: orgId, userId: req.userId, userEmail: req.userEmail, action: "CAR_LEADS_EXPORTED", resource: "CarLead", description: `Downloaded ${out.length} ${typeLabel}lead${out.length === 1 ? "" : "s"}`, metadata: { filters: req.query, count: out.length, truncated }, ipAddress: getIp(req as any) });

  ok(res, { leads: out, customFields, total: out.length, truncated, maxRows: LEADS_EXPORT_MAX_ROWS });
}

// Shreya Cars: the listCarLeads restriction (only Owner sees everyone's
// leads) would otherwise be bypassable by reaching a lead directly by id —
// every per-lead endpoint (get/update/delete/booking/delivery/activities/
// convert) has to deny a non-Owner login the same way for a lead that isn't
// assigned to them, not just the list view. Returns true if the caller is
// allowed to proceed; on false it has already written the response.
async function assertShreyaCarsLeadAccess(req: OrgRequest, res: Response, lead: { assignedToId: string | null }): Promise<boolean> {
  const ownLeads = await shreyaCarsOwnLeadsScope(req);
  if (!ownLeads || lead.assignedToId === ownLeads.assignedToId) return true;
  notFound(res, "Lead not found");
  return false;
}

// Shreya Cars: the CarLead filter every non-Owner login is held to (list,
// per-lead endpoints, stat tiles, monthly report), or null when the caller
// sees the whole pool (the Owner, or any other org). assignedToId stores the
// caller's Employee.id (set via the Assign To dropdown), not their User.id —
// resolve it first or this never matches a real assignment. No linked
// Employee record = matches nothing.
async function shreyaCarsOwnLeadsScope(req: OrgRequest): Promise<{ assignedToId: string } | null> {
  if (req.memberRole === MemberRole.OWNER) return null;
  if (!(await isShreyaCarsOrgId(req.organizationId!))) return null;
  return { assignedToId: (await getEmployeeIdForUser(req.userId, req.organizationId!)) ?? NO_EMPLOYEE_RECORD };
}
const NO_EMPLOYEE_RECORD = "__NO_EMPLOYEE_RECORD__";
const NO_EMPLOYEE_RECORD_MESSAGE = "Your login isn't linked to a salesperson record yet — ask an Admin to set it up";

// assignedToId holds an Employee.id (see employeeLookup.ts); leads assigned
// under the older User.id convention still resolve through the fallback.
async function assigneeNamesById(organizationId: string, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))] as string[];
  if (unique.length === 0) return new Map();
  const employees = await prisma.employee.findMany({ where: { organizationId, id: { in: unique } }, select: { id: true, name: true } });
  const names = new Map(employees.map((e) => [e.id, e.name]));
  const unresolved = unique.filter((id) => !names.has(id));
  if (unresolved.length) {
    const users = await prisma.user.findMany({ where: { id: { in: unresolved } }, select: { id: true, name: true } });
    for (const u of users) names.set(u.id, u.name);
  }
  return names;
}

// Buyer ↔ Seller: a customer selling their car and buying another is two
// leads, one per section, linked by phone number. Worked out on read —
// nothing is stored, so existing leads link up without being touched. Only
// leads the caller could open themselves count (section access + the Shreya
// Cars own-leads scope).
async function visibleLeadsByPhone(req: OrgRequest, phones: string[]) {
  if (phones.length === 0) return [];
  const [buyerOk, sellerOk, ownLeads] = await Promise.all([
    hasCarsSectionAccess(req, "BUYER"), hasCarsSectionAccess(req, "SELLER"), shreyaCarsOwnLeadsScope(req),
  ]);
  const sections: CarsSection[] = [...(buyerOk ? ["BUYER" as const] : []), ...(sellerOk ? ["SELLER" as const] : [])];
  if (sections.length === 0) return [];
  return db().carLead.findMany({
    where: { organizationId: req.organizationId!, phone: { in: phones }, leadType: { in: sections }, ...(ownLeads ?? {}) },
    select: { id: true, phone: true, leadType: true, name: true, interestedMake: true, interestedModel: true, assignedToId: true, assignedToLabel: true },
    orderBy: { createdAt: "asc" },
  }) as Promise<{ id: string; phone: string; leadType: string; name: string; interestedMake: string | null; interestedModel: string | null; assignedToId: string | null; assignedToLabel: string | null }[]>;
}
const carText = (l: { interestedMake: string | null; interestedModel: string | null }) => [l.interestedMake, l.interestedModel].filter(Boolean).join(" ");

async function attachLinkedLeads<T extends { phone: string | null; leadType: string }>(req: OrgRequest, leads: T[]) {
  const isBuySell = (t: string) => t === "BUYER" || t === "SELLER";
  const phones = [...new Set(leads.filter((l) => l.phone && isBuySell(l.leadType)).map((l) => l.phone as string))];
  const matches = await visibleLeadsByPhone(req, phones);
  return leads.map((l) => ({
    ...l,
    linkedLeads: isBuySell(l.leadType)
      ? matches.filter((m) => m.phone === l.phone && m.leadType !== l.leadType).map((m) => ({ id: m.id, leadType: m.leadType, name: m.name, car: carText(m) }))
      : [],
  }));
}

// Add/Edit Lead form: leads that already have this phone number — a
// duplicate in the same section, or this customer's lead in the other one
// (which a new lead is linked to automatically). Read-only.
export async function listCarLeadPhoneMatches(req: OrgRequest, res: Response): Promise<void> {
  try {
    const phone = String(req.query.phone ?? "").trim();
    if (!/^\d{10}$/.test(phone)) { ok(res, []); return; }
    const matches = await visibleLeadsByPhone(req, [phone]);
    const names = await assigneeNamesById(req.organizationId!, matches.map((m) => m.assignedToId));
    ok(res, matches.map((m) => ({
      id: m.id, leadType: m.leadType, name: m.name, car: carText(m),
      assignedTo: m.assignedToLabel || (m.assignedToId ? names.get(m.assignedToId) : null) || null,
    })));
  } catch (e) { serverError(res, e); }
}

export async function getCarLead(req: OrgRequest, res: Response): Promise<void> {
  try {
    const lead = await db().carLead.findFirst({
      where: { id: req.params.id, organizationId: req.organizationId! },
      include: { booking: true, delivery: true },
    });
    if (!lead) { notFound(res, "Lead not found"); return; }
    if (!(await assertCarsSection(req, res, lead.leadType as CarsSection))) return;
    if (!(await assertShreyaCarsLeadAccess(req, res, lead))) return;
    const [withLinks] = await attachLinkedLeads(req, [lead]);
    ok(res, withLinks);
  } catch (e) { serverError(res, e); }
}

// "YYYY-MM-DD" from the form → the lead's createdAt. Today keeps the current
// time (so same-day enquiries still sort newest-first); an earlier date is
// stored at midday IST so it can't slip to the neighbouring day in any
// timezone. null = not given, "invalid" = bad or in the future.
function istYmd(d: Date): string {
  return new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
}
function istTodayYmd(): string {
  return istYmd(new Date());
}
function enquiryDateToCreatedAt(v: string | undefined): Date | null | "invalid" {
  if (!v) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return "invalid";
  const today = istTodayYmd();
  if (v > today || v < "2000-01-01") return "invalid";
  if (v === today) return new Date();
  const d = new Date(`${v}T12:00:00+05:30`);
  return Number.isNaN(d.getTime()) ? "invalid" : d;
}

export async function createCarLead(req: OrgRequest, res: Response): Promise<void> {
  try {
    const parsed = carLeadSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const data = parsed.data;
    if (!(await assertCarsSection(req, res, data.leadType as CarsSection))) return;
    // Shreya Cars: a lead a salesperson adds is theirs — assigned to them
    // automatically whatever the form sent, so it lands in their own-leads
    // list instead of being rejected for a missing Assign To (which they
    // can't set) or saved unassigned and vanishing from their view.
    const ownLeads = await shreyaCarsOwnLeadsScope(req);
    if (ownLeads) {
      if (ownLeads.assignedToId === NO_EMPLOYEE_RECORD) { forbidden(res, NO_EMPLOYEE_RECORD_MESSAGE); return; }
      data.assignedToId = ownLeads.assignedToId;
      data.assignedToLabel = undefined;
    }
    // Buyer and Seller leads have their own pipeline — default each to its
    // own first stage rather than one shared default.
    const leadStage = data.leadStage ?? (data.leadType === "SELLER" ? "ENQUIRY" : "SEARCHING_CAR");
    if (CAR_LEAD_FOLLOWUP_REQUIRED_STAGES.has(leadStage) && !data.nextFollowUpDate) {
      badRequest(res, "A next follow-up date is required for this call outcome", { nextFollowUpDate: ["Required when Lead Status is CNR, Busy, or Product Not Found"] });
      return;
    }
    // Every new Buyer / Seller enquiry gets a follow-up date, so none is
    // forgotten (bulk import and pre-orders are separate paths).
    if ((data.leadType === "BUYER" || data.leadType === "SELLER") && !data.nextFollowUpDate) {
      badRequest(res, "Next follow-up date is required when adding a lead", { nextFollowUpDate: ["Required"] });
      return;
    }
    const enquiryAt = enquiryDateToCreatedAt(data.enquiryDate);
    if (enquiryAt === "invalid") { badRequest(res, "Enquiry date can't be in the future", { enquiryDate: ["Invalid date"] }); return; }
    if (data.source === "OTHER" && !data.sourceOther?.trim()) {
      badRequest(res, "Please specify the lead source", { sourceOther: ["Required when Lead Source is Other"] });
      return;
    }
    if (data.leadType === "BUYER" && !data.assignedToId && !data.assignedToLabel?.trim()) {
      badRequest(res, "Assign To is required for buyer leads", { assignedToId: ["Required for buyer leads"] });
      return;
    }
    const lead = await db().carLead.create({
      data: {
        organizationId: req.organizationId!,
        leadType: data.leadType,
        name: up(data.name)!,
        phone: data.phone || undefined,
        email: data.email || undefined,
        interestedMake: up(data.interestedMake),
        interestedModel: up(data.interestedModel),
        additionalInterestedVehicles: data.additionalInterestedVehicles,
        budgetMin: data.budgetMin,
        budgetMax: data.budgetMax,
        hasExchangeVehicle: data.hasExchangeVehicle,
        tradeInVehicle: up(data.tradeInVehicle),
        source: data.source,
        sourceOther: data.source === "OTHER" ? up(data.sourceOther) : undefined,
        // Mutually exclusive with assignedToId — a quick-add cosmetic name
        // means this lead isn't assigned to a real Employee.
        assignedToId: data.assignedToLabel?.trim() ? undefined : (data.assignedToId || undefined),
        assignedToLabel: data.assignedToLabel?.trim() ? up(data.assignedToLabel) : undefined,
        status: data.status,
        leadStage,
        notes: data.notes || undefined,
        isDoNotCall: data.isDoNotCall ?? false,
        testDriveDone: data.testDriveDone ?? false,
        bookingDone: data.bookingDone ?? false,
        lastContactedAt: data.lastContactedAt ? new Date(data.lastContactedAt) : undefined,
        nextFollowUpDate: data.nextFollowUpDate ? new Date(data.nextFollowUpDate) : undefined,
        location: data.location || undefined,
        preferredYearFrom: data.preferredYearFrom,
        preferredYearTo: data.preferredYearTo,
        fuelPreferences: data.fuelPreferences?.map(f => up(f)!),
        transmissionPreferences: data.transmissionPreferences?.map(t => up(t)!),
        colorPreference: up(data.colorPreference),
        registrationPref: data.registrationPref,
        purchasePlan: data.purchasePlan,
        paymentPreference: data.paymentPreference,
        budgetRangeText: data.budgetRangeText || undefined,
        variant: up(data.variant),
        fuelType: up(data.fuelType),
        transmission: up(data.transmission),
        mfgYear: data.mfgYear,
        mfgMonth: data.mfgMonth,
        regYear: data.regYear,
        regMonth: data.regMonth,
        sellerInsuranceType: data.sellerInsuranceType,
        insuranceValidTill: data.insuranceValidTill ? new Date(data.insuranceValidTill) : undefined,
        kms: data.kms,
        showroomHistory: data.showroomHistory,
        hypothecationStatus: data.hypothecationStatus,
        refurbNotes: data.refurbNotes || undefined,
        ...(enquiryAt ? { createdAt: enquiryAt } : {}),
      },
    });
    bustCache(req.organizationId!, "/api/cars");
    writeAuditLog({ organizationId: req.organizationId!, userId: req.userId, userEmail: req.userEmail, action: "CAR_LEAD_CREATED", resource: "CarLead", resourceId: lead.id, description: `Lead added: ${lead.name}`, ipAddress: getIp(req as any) });
    created(res, lead, "Lead added");
  } catch (e) { serverError(res, e); }
}

export async function updateCarLead(req: OrgRequest, res: Response): Promise<void> {
  try {
    const existing = await db().carLead.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!existing) { notFound(res, "Lead not found"); return; }
    if (!(await assertCarsSection(req, res, existing.leadType as CarsSection))) return;
    if (!(await assertShreyaCarsLeadAccess(req, res, existing))) return;
    const parsed = carLeadSchema.partial().safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    // Only keys actually sent — see onlyProvided(). Without it, every partial
    // update (the DND toggle, "Converted", an edit of one field) also got
    // leadType/status schema defaults: a Seller lead became a Buyer lead and
    // its status reset to NEW.
    const data = onlyProvided(req.body, parsed.data);
    // Enquiry date is stored as createdAt, not a column of its own. The edit
    // form sends it back on every save: only an actual change of the date
    // moves createdAt, so an unrelated edit keeps the original time.
    const enquiryAt = data.enquiryDate && data.enquiryDate === istYmd(new Date(existing.createdAt))
      ? null
      : enquiryDateToCreatedAt(data.enquiryDate);
    delete data.enquiryDate;
    if (enquiryAt === "invalid") { badRequest(res, "Enquiry date can't be in the future", { enquiryDate: ["Invalid date"] }); return; }
    // Shreya Cars: reassigning a lead to a different salesperson is Owner-
    // only — a staff login can update their own lead's status/notes/follow-
    // up freely, but not who it's assigned to. The Edit form sends the
    // current assignee back on every save, so only an actual change counts.
    if (await shreyaCarsOwnLeadsScope(req)) {
      const changesAssignee =
        (data.assignedToId !== undefined && (data.assignedToId || null) !== existing.assignedToId) ||
        (data.assignedToLabel !== undefined && (data.assignedToLabel.trim() || null) !== existing.assignedToLabel);
      if (changesAssignee) { forbidden(res, "Only an Admin can reassign a lead to a different salesperson"); return; }
      delete data.assignedToId;
      delete data.assignedToLabel;
    }
    // Changing leadType itself isn't a normal edit path, but guard it anyway
    // so a Buyer-only user can't flip a lead to SELLER (or vice versa) as a
    // way around not having that section.
    if (data.leadType && data.leadType !== existing.leadType && !(await assertCarsSection(req, res, data.leadType as CarsSection))) return;
    const effectiveStage = data.leadStage ?? existing.leadStage;
    const effectiveFollowUpDate = data.nextFollowUpDate !== undefined ? data.nextFollowUpDate : existing.nextFollowUpDate;
    if (CAR_LEAD_FOLLOWUP_REQUIRED_STAGES.has(effectiveStage) && !effectiveFollowUpDate) {
      badRequest(res, "A next follow-up date is required for this call outcome", { nextFollowUpDate: ["Required when Lead Status is CNR, Busy, or Product Not Found"] });
      return;
    }
    const effectiveSource = data.source ?? existing.source;
    const effectiveSourceOther = data.sourceOther !== undefined ? data.sourceOther : existing.sourceOther;
    if (effectiveSource === "OTHER" && !effectiveSourceOther?.trim()) {
      badRequest(res, "Please specify the lead source", { sourceOther: ["Required when Lead Source is Other"] });
      return;
    }
    const effectiveLeadType = data.leadType ?? existing.leadType;
    const effectiveAssignedToId = data.assignedToLabel?.trim() ? null : (data.assignedToId !== undefined ? (data.assignedToId || null) : existing.assignedToId);
    const effectiveAssignedToLabel = data.assignedToLabel !== undefined ? (data.assignedToLabel?.trim() || null) : (data.assignedToId?.trim() ? null : existing.assignedToLabel);
    if (effectiveLeadType === "BUYER" && !effectiveAssignedToId && !effectiveAssignedToLabel?.trim()) {
      badRequest(res, "Assign To is required for buyer leads", { assignedToId: ["Required for buyer leads"] });
      return;
    }
    const lead = await db().carLead.update({
      where: { id: existing.id },
      data: {
        ...data,
        ...(enquiryAt ? { createdAt: enquiryAt } : {}),
        name: data.name !== undefined ? up(data.name) : undefined,
        interestedMake: data.interestedMake !== undefined ? up(data.interestedMake) : undefined,
        interestedModel: data.interestedModel !== undefined ? up(data.interestedModel) : undefined,
        tradeInVehicle: data.tradeInVehicle !== undefined ? up(data.tradeInVehicle) : undefined,
        email: data.email === "" ? null : data.email,
        nextFollowUpDate: data.nextFollowUpDate !== undefined ? (data.nextFollowUpDate ? new Date(data.nextFollowUpDate) : null) : undefined,
        lastContactedAt: data.lastContactedAt !== undefined ? (data.lastContactedAt ? new Date(data.lastContactedAt) : null) : undefined,
        colorPreference: data.colorPreference !== undefined ? up(data.colorPreference) : undefined,
        sourceOther: data.source !== undefined ? (data.source === "OTHER" ? up(data.sourceOther) : null) : (data.sourceOther !== undefined ? up(data.sourceOther) : undefined),
        variant: data.variant !== undefined ? up(data.variant) : undefined,
        fuelType: data.fuelType !== undefined ? up(data.fuelType) : undefined,
        transmission: data.transmission !== undefined ? up(data.transmission) : undefined,
        fuelPreferences: data.fuelPreferences !== undefined ? data.fuelPreferences.map(f => up(f)!) : undefined,
        transmissionPreferences: data.transmissionPreferences !== undefined ? data.transmissionPreferences.map(t => up(t)!) : undefined,
        insuranceValidTill: data.insuranceValidTill !== undefined ? (data.insuranceValidTill ? new Date(data.insuranceValidTill) : null) : undefined,
        // Mutually exclusive with assignedToId — picking a quick-add cosmetic
        // name clears any real Employee assignment, and vice versa.
        assignedToId: data.assignedToLabel?.trim() ? null : (data.assignedToId !== undefined ? (data.assignedToId || null) : undefined),
        assignedToLabel: data.assignedToLabel !== undefined ? (data.assignedToLabel?.trim() ? up(data.assignedToLabel) : null) : (data.assignedToId?.trim() ? null : undefined),
      },
    });
    bustCache(req.organizationId!, "/api/cars");
    ok(res, lead, "Lead updated");
  } catch (e) { serverError(res, e); }
}

export async function deleteCarLead(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (req.memberRole === MemberRole.VIEWER || req.memberRole === MemberRole.STAFF) {
      forbidden(res, "Insufficient permissions to delete"); return;
    }
    const existing = await db().carLead.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!existing) { notFound(res, "Lead not found"); return; }
    if (!(await assertCarsSection(req, res, existing.leadType as CarsSection))) return;
    if (!(await assertShreyaCarsLeadAccess(req, res, existing))) return;
    await db().carLead.delete({ where: { id: existing.id } });
    bustCache(req.organizationId!, "/api/cars");
    ok(res, null, "Lead deleted");
  } catch (e) { serverError(res, e); }
}

// ── Booking & Delivery (buyer and seller leads) ───────────────────────

export async function upsertCarBooking(req: OrgRequest, res: Response): Promise<void> {
  try {
    const lead = await db().carLead.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!lead) { notFound(res, "Lead not found"); return; }
    if (!(await assertCarsSection(req, res, lead.leadType as CarsSection))) return;
    if (!(await assertShreyaCarsLeadAccess(req, res, lead))) return;

    const parsed = carBookingSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const data = onlyProvided(req.body, parsed.data);
    const deliveryDate = data.deliveryDate !== undefined ? (data.deliveryDate ? new Date(data.deliveryDate) : null) : undefined;

    const booking = await db().carBooking.upsert({
      where: { carLeadId: lead.id },
      create: { organizationId: req.organizationId!, carLeadId: lead.id, ...data, deliveryDate },
      update: { ...data, deliveryDate },
    });
    bustCache(req.organizationId!, "/api/cars");
    writeAuditLog({ organizationId: req.organizationId!, userId: req.userId, userEmail: req.userEmail, action: "CAR_LEAD_BOOKING_SAVED", resource: "CarBooking", resourceId: booking.id, description: `Booking details saved for lead: ${lead.name}`, ipAddress: getIp(req as any) });
    ok(res, booking, "Booking details saved");
  } catch (e) { serverError(res, e); }
}

export async function upsertCarDelivery(req: OrgRequest, res: Response): Promise<void> {
  try {
    const lead = await db().carLead.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!lead) { notFound(res, "Lead not found"); return; }
    if (!(await assertCarsSection(req, res, lead.leadType as CarsSection))) return;
    if (!(await assertShreyaCarsLeadAccess(req, res, lead))) return;

    const parsed = carDeliverySchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const data = onlyProvided(req.body, parsed.data);

    const existing = await db().carDelivery.findUnique({ where: { carLeadId: lead.id } });
    const now = new Date();
    const stamps: Record<string, Date> = {};
    // Stamp the "done at" timestamp the first time each checklist item flips
    // to true — never overwritten on a later save of the same item.
    if (data.checkedOut && !existing?.checkedOutAt) stamps.checkedOutAt = now;
    if (data.documentsAdded && !existing?.documentsAddedAt) stamps.documentsAddedAt = now;
    if (data.deliveryDone && !existing?.deliveryDoneAt) stamps.deliveryDoneAt = now;

    const delivery = await db().carDelivery.upsert({
      where: { carLeadId: lead.id },
      create: { organizationId: req.organizationId!, carLeadId: lead.id, ...data, ...stamps },
      update: { ...data, ...stamps },
    });
    bustCache(req.organizationId!, "/api/cars");
    writeAuditLog({ organizationId: req.organizationId!, userId: req.userId, userEmail: req.userEmail, action: "CAR_LEAD_DELIVERY_UPDATED", resource: "CarDelivery", resourceId: delivery.id, description: `Delivery checklist updated for lead: ${lead.name}`, ipAddress: getIp(req as any) });
    ok(res, delivery, "Delivery checklist updated");
  } catch (e) { serverError(res, e); }
}

// ── Follow-up history (buyer and seller leads) ──────────────────
// A real log of every call/note, each with who logged it and when — unlike
// CarLead.notes (a single field the next edit silently overwrites), nothing
// here is ever lost across 10, 20, however many follow-up rounds a lead has.

export async function listCarLeadActivities(req: OrgRequest, res: Response): Promise<void> {
  try {
    const lead = await db().carLead.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!lead) { notFound(res, "Lead not found"); return; }
    if (!(await assertCarsSection(req, res, lead.leadType as CarsSection))) return;
    if (!(await assertShreyaCarsLeadAccess(req, res, lead))) return;
    const activities = await db().carLeadActivity.findMany({
      where: { carLeadId: lead.id },
      orderBy: { createdAt: "desc" },
      include: { createdBy: { select: { id: true, name: true } } },
    });
    ok(res, { activities });
  } catch (e) { serverError(res, e); }
}

export async function addCarLeadActivity(req: OrgRequest, res: Response): Promise<void> {
  try {
    const lead = await db().carLead.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!lead) { notFound(res, "Lead not found"); return; }
    if (!(await assertCarsSection(req, res, lead.leadType as CarsSection))) return;
    if (!(await assertShreyaCarsLeadAccess(req, res, lead))) return;

    const parsed = activityLogSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const { note, followUpDate } = parsed.data;
    const followUpDateParsed = followUpDate ? new Date(followUpDate) : undefined;

    const [activity] = await db().$transaction([
      db().carLeadActivity.create({
        data: { organizationId: req.organizationId!, carLeadId: lead.id, note, followUpDate: followUpDateParsed, createdById: req.userId! },
        include: { createdBy: { select: { id: true, name: true } } },
      }),
      db().carLead.update({
        where: { id: lead.id },
        data: { lastContactedAt: new Date(), ...(followUpDateParsed ? { nextFollowUpDate: followUpDateParsed } : {}) },
      }),
    ]);
    bustCache(req.organizationId!, "/api/cars");
    writeAuditLog({ organizationId: req.organizationId!, userId: req.userId, userEmail: req.userEmail, action: "CAR_LEAD_FOLLOWUP_LOGGED", resource: "CarLeadActivity", resourceId: activity.id, description: `Follow-up logged for lead: ${lead.name}`, ipAddress: getIp(req as any) });
    created(res, activity, "Follow-up logged");
  } catch (e) { serverError(res, e); }
}

// Manual paste / CSV import — mirrors leads.controller.ts's bulkImportLeads.
// Header aliases a real client's own tracking sheet is likely to use, mapped
// to the CarLead field they mean — deliberately generous, since the whole
// point is not silently dropping columns just because they're not exactly
// "phone" or "model". Every recognized field is checked with `pick()`, and
// anything left over goes into `notes` labeled by its own header, so a
// completely unrecognized column still shows up somewhere rather than
// vanishing.
const FIELD_ALIASES: Record<string, string[]> = {
  name: ["name", "full name", "customer name", "customer"],
  phone: ["phone", "contact", "mobile", "contact no", "contact no.", "contact number", "mobile number", "phone number", "whatsapp number", "whatsapp"],
  alternatePhone: ["alternate number", "alternate phone", "alt number", "alt phone", "alternate contact"],
  email: ["email", "email address", "e-mail"],
  model: ["requirement", "model", "car", "vehicle", "interested model", "interested_model"],
  variant: ["variant"],
  make: ["make", "brand", "interested make", "interested_make"],
  budget: ["budget", "budget range"],
  budgetMin: ["budget minimum", "min budget", "budget min", "minimum acceptable price"],
  budgetMax: ["budget maximum", "max budget", "budget max", "expected selling price"],
  hotStatus: ["hot", "h", "status"],
  city: ["city", "location"],
  area: ["area"],
  leadSource: ["lead source", "source"],
  campaignName: ["campaign name", "campaign"],
  assignedSalesperson: ["assigned salesperson", "salesperson", "sales person", "assigned to"],
  condition: ["new / used", "new/used", "condition"],
  purchaseType: ["purchase type"],
  expectedPurchaseDate: ["expected purchase date", "purchase plan"],
  fuelType: ["fuel type"],
  transmission: ["transmission"],
  bodyType: ["body type"],
  downPayment: ["down payment"],
  exchange: ["exchange"],
  specificChoice: ["specific choice"],
  decisionMaker: ["decision maker"],
  enquiryDate: ["enquiry date"],
  notes: ["notes", "note", "remark", "remarks"],
  leadId: ["lead id"],
  registrationNumber: ["registration number"],
  colour: ["colour", "color"],
  manufacturingYear: ["manufacturing year"],
  registrationYear: ["registration year"],
  registrationMonth: ["registration month"],
  kilometres: ["kilometres", "kilometers", "km", "km driven"],
  owners: ["owners", "no of owners", "number of owners"],
  rto: ["rto"],
  insuranceValidTill: ["insurance valid till"],
  insuranceType: ["insurance type"],
  insuranceCompany: ["insurance company"],
  loanHypothecation: ["loan / hypothecation", "loan/hypothecation", "hypothecation"],
  financeCompany: ["finance company"],
  loanOutstanding: ["loan outstanding"],
  serviceHistory: ["service history"],
  repairEstimate: ["repair estimate"],
  expectedRetailPrice: ["expected retail selling price"],
};

// A dealership's own sheet names its lead source however it likes ("CD" for
// CarDekho, "OLX", etc.) — map the ones we can recognize onto the enum,
// anything else falls back to OTHER with the original value kept in notes
// (same convention as STATUS_CODE_MAP below).
const LEAD_SOURCE_MAP: Record<string, string> = {
  "WALK IN": "WALK_IN", "WALK-IN": "WALK_IN", WALKIN: "WALK_IN",
  PHONE: "PHONE", CALL: "PHONE",
  WEBSITE: "WEBSITE", SITE: "WEBSITE",
  INSTAGRAM: "INSTAGRAM", INSTA: "INSTAGRAM",
  "META ADS": "META_ADS", FACEBOOK: "META_ADS", FB: "META_ADS", META: "META_ADS",
  SEO: "SEO", GOOGLE: "SEO",
  REFERRAL: "REFERRAL", REFERENCE: "REFERRAL",
};

function pick(row: Record<string, any>, keys: string[]): string {
  for (const k of keys) {
    const v = row[k];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
}

function parseBudgetRange(raw: string): { min?: number; max?: number } {
  if (!raw) return {};
  const s = raw.toLowerCase().replace(/,/g, "");
  const isLac = /lac|lakh|\bl\b/.test(s);
  const mult = isLac ? 100000 : 1;
  const range = s.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)/);
  if (range) return { min: parseFloat(range[1]) * mult, max: parseFloat(range[2]) * mult };
  const single = s.match(/(\d+(?:\.\d+)?)/);
  if (single) { const v = parseFloat(single[1]) * mult; return { min: v, max: v }; }
  return {};
}

const STATUS_CODE_MAP: Record<string, string> = {
  H: "HOT", HOT: "HOT", W: "WARM", WARM: "WARM", C: "COLD", COLD: "COLD",
  U: "URGENT", URGENT: "URGENT", NEW: "NEW", LOST: "LOST", CONTACTED: "CONTACTED",
  "NOT INT": "NOT_INTERESTED", "NOT INTERESTED": "NOT_INTERESTED",
};

// "insurance valid till" -> "Insurance Valid Till" — used to label an
// unrecognized sheet column when we don't have a nicer name for it.
function titleCaseHeader(s: string): string {
  return s.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim()
    .split(" ").map(w => (w ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(" ");
}

// A sheet import used to flatten every column that doesn't map onto a real
// schema field (city, down payment, insurance type, ...) into one giant
// `notes` string — technically nothing was lost, but a user looking at the
// imported record only sees the handful of structured form fields plus one
// hard-to-read paragraph, so most of an import's data was effectively
// invisible. This auto-creates one CustomField definition per such column
// (org+entity scoped, reusing the exact same label -> fieldKey derivation
// createField() uses so admin-created and auto-created fields never
// duplicate each other) and returns a key -> fieldId map so the per-row loop
// can write a proper, individually-labeled CustomFieldValue for each cell
// instead of a notes line. Field defs are looked up/created once per import,
// not per row.
async function upsertImportCustomFieldDefs(
  orgId: string,
  entity: string,
  defs: { key: string; label: string }[]
): Promise<Map<string, string>> {
  const fieldIdByKey = new Map<string, string>();
  for (const { key, label } of defs) {
    const fieldKey = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
    if (!fieldKey) continue;
    let field = await db().customField.findUnique({
      where: { organizationId_entity_fieldKey: { organizationId: orgId, entity, fieldKey } },
    });
    if (!field) {
      try {
        field = await db().customField.create({
          data: { organizationId: orgId, entity, label, fieldKey, fieldType: "TEXT" },
        });
      } catch {
        // Raced with a concurrent import creating the same field — re-fetch
        // rather than fail the whole import over a definition that now exists.
        field = await db().customField.findUnique({
          where: { organizationId_entity_fieldKey: { organizationId: orgId, entity, fieldKey } },
        });
      }
    }
    if (field) fieldIdByKey.set(key, field.id);
  }
  return fieldIdByKey;
}

// Columns that are recognized but don't map onto a real CarLead column, split
// by lead type (a buyer's purchase-intent columns are never relevant on a
// seller lead, and vice versa — matches what the real Buyer/Seller sheets
// actually contain). Shared between bulkImportCarLeads (which only creates a
// field the first time a sheet column needing it shows up) and
// ensureStandardCarCustomFields (which pre-creates the full set below so the
// Edit Lead modal shows every field from the start, not just after an
// import has happened to run for this org).
const BUYER_LEAD_EXTRA_FIELDS: [string, string[]][] = [
  ["Alternate Number", FIELD_ALIASES.alternatePhone],
  ["City", FIELD_ALIASES.city],
  ["New/Used", FIELD_ALIASES.condition],
  ["Purchase Type", FIELD_ALIASES.purchaseType],
  ["Expected Purchase Date", FIELD_ALIASES.expectedPurchaseDate],
  ["Fuel Type", FIELD_ALIASES.fuelType],
  ["Transmission", FIELD_ALIASES.transmission],
  ["Body Type", FIELD_ALIASES.bodyType],
  ["Down Payment", FIELD_ALIASES.downPayment],
  ["Exchange", FIELD_ALIASES.exchange],
  ["Specific Choice", FIELD_ALIASES.specificChoice],
  ["Decision Maker", FIELD_ALIASES.decisionMaker],
];
const SELLER_LEAD_EXTRA_FIELDS: [string, string[]][] = [
  ["Lead ID (from sheet)", FIELD_ALIASES.leadId],
  ["Alternate Number", FIELD_ALIASES.alternatePhone],
  ["City", FIELD_ALIASES.city],
  ["Area", FIELD_ALIASES.area],
  ["Campaign Name", FIELD_ALIASES.campaignName],
  ["Registration Number", FIELD_ALIASES.registrationNumber],
  ["Fuel Type", FIELD_ALIASES.fuelType],
  ["Transmission", FIELD_ALIASES.transmission],
  ["Manufacturing Year", FIELD_ALIASES.manufacturingYear],
  ["Registration Year", FIELD_ALIASES.registrationYear],
  ["Registration Month", FIELD_ALIASES.registrationMonth],
  ["Colour", FIELD_ALIASES.colour],
  ["Kilometres", FIELD_ALIASES.kilometres],
  ["Owners", FIELD_ALIASES.owners],
  ["RTO", FIELD_ALIASES.rto],
  ["Insurance Valid Till", FIELD_ALIASES.insuranceValidTill],
  ["Insurance Type", FIELD_ALIASES.insuranceType],
  ["Insurance Company", FIELD_ALIASES.insuranceCompany],
  ["Loan / Hypothecation", FIELD_ALIASES.loanHypothecation],
  ["Finance Company", FIELD_ALIASES.financeCompany],
  ["Loan Outstanding", FIELD_ALIASES.loanOutstanding],
  ["Service History", FIELD_ALIASES.serviceHistory],
  ["Repair Estimate", FIELD_ALIASES.repairEstimate],
  ["Expected Retail Selling Price", FIELD_ALIASES.expectedRetailPrice],
];
const CAR_LEAD_SHEET_ANNOTATIONS: { key: string; label: string }[] = [
  { key: "__source_from_sheet", label: "Lead Source (from sheet)" },
  { key: "__salesperson_from_sheet", label: "Assigned Salesperson (from sheet)" },
];

// Makes sure every org sees the full Buyer/Seller custom-field catalog from
// the moment they open the Cars module — not only after a bulk import has
// actually run once for this org. Without this, a brand-new org (or a lead
// added by hand before any import) would show no "Custom Fields" section at
// all in the Edit Lead modal, even though the Buyer/Seller template promises
// ~14 / ~26 extra fields. A single COUNT query short-circuits every call
// after the first, so this stays cheap on repeat page loads.
// Once an org's catalog is known to be complete, skip even the COUNT queries
// for a while — this used to cost two sequential round trips on every stats
// call (i.e. every Cars tab open). Per process; re-checked every 10 minutes.
const STANDARD_FIELDS_RECHECK_MS = 10 * 60_000;
const standardFieldsCheckedAt = new Map<string, number>();
async function ensureStandardCarCustomFields(orgId: string): Promise<void> {
  const checkedAt = standardFieldsCheckedAt.get(orgId);
  if (checkedAt && Date.now() - checkedAt < STANDARD_FIELDS_RECHECK_MS) return;
  const specs: [string, [string, string[]][]][] = [
    ["CAR_BUYER_LEAD", BUYER_LEAD_EXTRA_FIELDS],
    ["CAR_SELLER_LEAD", SELLER_LEAD_EXTRA_FIELDS],
  ];
  const counts = await Promise.all(specs.map(([entity]) => db().customField.count({ where: { organizationId: orgId, entity } })));
  for (const [i, [entity, list]] of specs.entries()) {
    const wantCount = list.length + CAR_LEAD_SHEET_ANNOTATIONS.length;
    if (counts[i] >= wantCount) continue;
    const defs = list.map(([label, keys]) => ({ key: keys[0], label })).concat(CAR_LEAD_SHEET_ANNOTATIONS);
    await upsertImportCustomFieldDefs(orgId, entity, defs);
  }
  standardFieldsCheckedAt.set(orgId, Date.now());
}

export async function bulkImportCarLeads(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await assertCarsAdminTools(req, res))) return;
    const { leads: rawLeads, assignedToId, leadType: rawLeadType } = req.body;
    const leadType = rawLeadType === "SELLER" ? "SELLER" : "BUYER";
    if (!(await assertCarsSection(req, res, leadType as CarsSection))) return;
    if (!Array.isArray(rawLeads) || rawLeads.length === 0) { badRequest(res, "leads array is required"); return; }
    if (rawLeads.length > 5000) { badRequest(res, "Max 5000 leads per import — split larger files into multiple batches"); return; }
    // Shreya Cars: everything a salesperson imports is theirs, same as
    // adding a lead by hand (see createCarLead) — any salesperson column in
    // the sheet is ignored for them.
    const ownLeads = await shreyaCarsOwnLeadsScope(req);
    if (ownLeads?.assignedToId === NO_EMPLOYEE_RECORD) { forbidden(res, NO_EMPLOYEE_RECORD_MESSAGE); return; }

    const orgId = req.organizationId!;
    const results = { created: 0, skipped: 0, errors: [] as string[] };
    const batchSize = 50;
    const recognizedKeys = new Set(Object.values(FIELD_ALIASES).flat());
    const customFieldEntity = leadType === "SELLER" ? "CAR_SELLER_LEAD" : "CAR_BUYER_LEAD";

    // Columns that are recognized but don't map onto a real CarLead column
    // (city, down payment, insurance type, ...) — each becomes its own
    // auto-created custom field (see upsertImportCustomFieldDefs) instead of
    // one flattened notes line, so every column the sheet has shows up as
    // its own labeled, visible field on the lead afterward. Buyer vs. seller
    // get their own field list (see the module-level constants above) since
    // a buyer's purchase-intent columns and a seller's car-condition columns
    // don't overlap.
    const notesFieldMap = leadType === "SELLER" ? SELLER_LEAD_EXTRA_FIELDS : BUYER_LEAD_EXTRA_FIELDS;
    const notesFieldLabelByKey = new Map<string, string>();
    for (const [label, keys] of notesFieldMap) notesFieldLabelByKey.set(keys[0], label);

    // Header scan across the whole sheet (cheap, no DB calls) — decides which
    // custom-field definitions this import needs, and keeps each genuinely
    // unknown column's original header text to use as its label.
    const seenKeys = new Map<string, string>();
    for (const rawRow of rawLeads) {
      for (const k of Object.keys(rawRow)) {
        const norm = k.trim().toLowerCase();
        if (norm && !seenKeys.has(norm)) seenKeys.set(norm, k.trim());
      }
    }
    const extraFieldDefs: { key: string; label: string }[] = [];
    for (const [norm, original] of seenKeys) {
      const covered = notesFieldLabelByKey.has(norm);
      const unknown = !recognizedKeys.has(norm);
      if (!covered && !unknown) continue; // maps onto a real CarLead column already
      extraFieldDefs.push({ key: norm, label: notesFieldLabelByKey.get(norm) || titleCaseHeader(original) });
    }
    // "(from sheet)" annotations for values that didn't match a known enum —
    // only defined when the sheet actually has that column.
    if (FIELD_ALIASES.hotStatus.some(k => seenKeys.has(k))) extraFieldDefs.push({ key: "__status_from_sheet", label: "Status (from sheet)" });
    if (FIELD_ALIASES.leadSource.some(k => seenKeys.has(k))) extraFieldDefs.push({ key: "__source_from_sheet", label: "Lead Source (from sheet)" });
    if (FIELD_ALIASES.assignedSalesperson.some(k => seenKeys.has(k))) extraFieldDefs.push({ key: "__salesperson_from_sheet", label: "Assigned Salesperson (from sheet)" });

    const fieldIdByKey = await upsertImportCustomFieldDefs(orgId, customFieldEntity, extraFieldDefs);
    const customValuesToCreate: { customFieldId: string; entityId: string; value: string }[] = [];

    // "Assigned Salesperson" in a dealership's own sheet is a name, not an
    // id — resolve it against the org's active employee directory (the same
    // Employee.id convention the "Assign To" dropdown already uses for this
    // field), matched case-insensitively. Fetched once, not per row.
    const employees = await db().employee.findMany({
      where: { organizationId: orgId, status: "ACTIVE" },
      select: { id: true, name: true },
    });
    const employeeByName = new Map(employees.map((e: { id: string; name: string }) => [e.name.trim().toLowerCase(), e.id]));

    // One query for every phone number this org already has for this
    // leadType, instead of a findFirst per row — the real bottleneck once a
    // sheet runs into the thousands of rows.
    // Compared by the last 10 digits, so "+91 98765 43210", "098765-43210"
    // and "9876543210" are the same customer — re-importing a sheet whose
    // numbers are formatted differently no longer adds them all again.
    const phoneKey = (p: string | null | undefined): string | null => {
      const d = String(p ?? "").replace(/\D/g, "");
      return d.length >= 10 ? d.slice(-10) : (d || null);
    };
    const existingPhones = new Set(
      (await db().carLead.findMany({ where: { organizationId: orgId, leadType, phone: { not: null } }, select: { phone: true } }))
        .map((l: { phone: string }) => phoneKey(l.phone))
        .filter(Boolean)
    );

    for (let i = 0; i < rawLeads.length; i += batchSize) {
      const batch = rawLeads.slice(i, i + batchSize);
      const toCreate: any[] = [];

      for (const rawRow of batch) {
        // Defensive lowercase — the frontend already normalises keys, but
        // don't assume every caller does. Object.create(null) means a
        // sheet column literally named "__proto__" just becomes an own
        // property here instead of polluting Object.prototype.
        const row: Record<string, any> = Object.create(null);
        for (const [k, v] of Object.entries(rawRow)) row[k.trim().toLowerCase()] = v;

        const name = up(pick(row, FIELD_ALIASES.name))!;
        if (!name) { results.skipped++; continue; }
        const phone = pick(row, FIELD_ALIASES.phone);

        if (phone) {
          // Scoped to the same leadType — the same phone number is a real,
          // separate lead if they're a buyer in one sheet and a seller in
          // another, not a duplicate of each other.
          const key = phoneKey(phone);
          if (key && existingPhones.has(key)) { results.skipped++; continue; }
          if (key) existingPhones.add(key); // guards duplicate phones within the same sheet too
        }

        // Explicit Budget Minimum/Maximum columns win over a single free-text
        // "budget" column when both are somehow present.
        const budgetMinCol = pick(row, FIELD_ALIASES.budgetMin);
        const budgetMaxCol = pick(row, FIELD_ALIASES.budgetMax);
        const budget = (budgetMinCol || budgetMaxCol)
          ? { min: budgetMinCol ? parseFloat(budgetMinCol) : undefined, max: budgetMaxCol ? parseFloat(budgetMaxCol) : undefined }
          : parseBudgetRange(pick(row, FIELD_ALIASES.budget));

        const rawStatus = pick(row, FIELD_ALIASES.hotStatus).toUpperCase();
        const status = STATUS_CODE_MAP[rawStatus] || "NEW";

        const rawSource = pick(row, FIELD_ALIASES.leadSource).toUpperCase();
        const source = LEAD_SOURCE_MAP[rawSource] || "OTHER";

        const salesperson = pick(row, FIELD_ALIASES.assignedSalesperson);
        const matchedEmployeeId = ownLeads ? ownLeads.assignedToId : (salesperson ? employeeByName.get(salesperson.toLowerCase()) : undefined);

        if (leadType === "BUYER" && !matchedEmployeeId && !assignedToId) {
          results.skipped++;
          results.errors.push(`${name}: missing Assign To (no recognized salesperson column and no default assignee selected for this import)`);
          continue;
        }

        const interestedModel = up([pick(row, FIELD_ALIASES.model), pick(row, FIELD_ALIASES.variant)].filter(Boolean).join(" ") || undefined);

        const enquiryDate = parseSheetDate(pick(row, FIELD_ALIASES.enquiryDate) || undefined);

        // Pre-generate the id so custom-field values can reference this lead
        // even though createMany() (used below, batched) doesn't return the
        // rows it inserts — same pattern already used for HubSpot lead import.
        const id: string = require("crypto").randomUUID().replace(/-/g, "").substring(0, 25);

        // Every recognized-but-schema-less column (city, down payment, ...)
        // and every genuinely unrecognized column becomes its own custom-
        // field value on this lead — individually labeled and visible in the
        // Edit Lead modal — instead of one flattened notes line.
        for (const [, keys] of notesFieldMap) {
          const v = pick(row, keys);
          const fieldId = fieldIdByKey.get(keys[0]);
          if (!v || !fieldId) continue;
          // Insurance Valid Till often arrives as an Excel serial-date number
          // — store a real formatted date rather than the raw serial.
          const display = keys[0] === FIELD_ALIASES.insuranceValidTill[0]
            ? (parseSheetDate(v)?.toISOString().slice(0, 10) ?? v)
            : v;
          customValuesToCreate.push({ customFieldId: fieldId, entityId: id, value: display });
        }
        if (rawStatus && !STATUS_CODE_MAP[rawStatus]) {
          const fieldId = fieldIdByKey.get("__status_from_sheet");
          if (fieldId) customValuesToCreate.push({ customFieldId: fieldId, entityId: id, value: rawStatus });
        }
        if (rawSource && !LEAD_SOURCE_MAP[rawSource]) {
          const fieldId = fieldIdByKey.get("__source_from_sheet");
          if (fieldId) customValuesToCreate.push({ customFieldId: fieldId, entityId: id, value: rawSource });
        }
        if (salesperson && !matchedEmployeeId) {
          const fieldId = fieldIdByKey.get("__salesperson_from_sheet");
          if (fieldId) customValuesToCreate.push({ customFieldId: fieldId, entityId: id, value: salesperson });
        }
        for (const [key, value] of Object.entries(row)) {
          if (recognizedKeys.has(key)) continue;
          const v = (value ?? "").toString().trim();
          const fieldId = fieldIdByKey.get(key);
          if (v && fieldId) customValuesToCreate.push({ customFieldId: fieldId, entityId: id, value: v });
        }
        const sheetNotes = pick(row, FIELD_ALIASES.notes);

        toCreate.push({
          id,
          organizationId: orgId,
          leadType,
          name,
          phone: phone || undefined,
          email: pick(row, FIELD_ALIASES.email) || undefined,
          interestedMake: up(pick(row, FIELD_ALIASES.make)) || undefined,
          interestedModel,
          budgetMin: budget.min,
          budgetMax: budget.max,
          source,
          status,
          notes: sheetNotes || undefined,
          assignedToId: matchedEmployeeId || assignedToId || undefined,
          createdAt: enquiryDate ?? undefined,
        });
      }

      if (toCreate.length > 0) {
        await db().carLead.createMany({ data: toCreate, skipDuplicates: true });
        results.created += toCreate.length;
      }
    }

    if (customValuesToCreate.length > 0) {
      await db().customFieldValue.createMany({ data: customValuesToCreate, skipDuplicates: true });
    }

    bustCache(req.organizationId!, "/api/cars");
    ok(res, results);
  } catch (e) { serverError(res, e); }
}

// Convert a lead directly into a sold Vehicle (+ its first insurance policy).
export async function convertCarLead(req: OrgRequest, res: Response): Promise<void> {
  try {
    const lead = await db().carLead.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!lead) { notFound(res, "Lead not found"); return; }
    // Converting touches both the lead's own section (closing it out) and
    // Vehicles & Insurance (creating the Vehicle + first policy) — needs both.
    if (!(await assertCarsSection(req, res, lead.leadType as CarsSection))) return;
    if (!(await assertCarsSection(req, res, "VEHICLES_INSURANCE"))) return;
    if (!(await assertShreyaCarsLeadAccess(req, res, lead))) return;
    if (lead.convertedVehicleId) { conflict(res, "This lead was already converted"); return; }

    const vParsed = vehicleSchema.safeParse(req.body.vehicle);
    if (!vParsed.success) { badRequest(res, "Vehicle details are required", vParsed.error.flatten().fieldErrors); return; }
    const v = vParsed.data;

    let insuranceInput: z.infer<typeof insuranceSchema> | null = null;
    if (req.body.insurance) {
      const iParsed = insuranceSchema.safeParse(req.body.insurance);
      if (!iParsed.success) { badRequest(res, "Insurance details invalid", iParsed.error.flatten().fieldErrors); return; }
      insuranceInput = iParsed.data;
    }

    // The car may already be in Vehicles & Insurance (bought in earlier, or
    // entered for its insurance) — then this sale is that same vehicle, not a
    // new one: mark it sold to this customer and attach the policy and the
    // lead to it, instead of creating a second record for one reg no.
    const existingVehicle = await findVehicleByRegNo(req.organizationId!, v.registrationNo);
    if (existingVehicle) {
      const linkedLead = await db().carLead.findFirst({ where: { convertedVehicleId: existingVehicle.id }, select: { name: true } });
      if (linkedLead) {
        conflict(res, `Registration number ${up(v.registrationNo)} is already recorded as sold through ${linkedLead.name}'s lead — open that vehicle instead.`);
        return;
      }
    }
    const sale = {
      status: "SOLD" as const,
      ownerName: up(v.ownerName) || lead.name,
      ownerPhone: v.ownerPhone || lead.phone,
      ownerEmail: v.ownerEmail || lead.email,
      soldAt: v.soldAt ? new Date(v.soldAt) : new Date(),
    };

    const result = await prisma.$transaction(async (tx) => {
      const vehicle = existingVehicle
        ? await (tx as any).vehicle.update({
            where: { id: existingVehicle.id },
            data: { ...sale, ...(v.salePrice !== undefined ? { salePrice: v.salePrice } : {}) },
          })
        : await (tx as any).vehicle.create({
            data: {
              organizationId: req.organizationId!,
              make: up(v.make), model: up(v.model), variant: up(v.variant), year: v.year,
              registrationNo: up(v.registrationNo), chassisNo: up(v.chassisNo), engineNo: up(v.engineNo),
              color: up(v.color), odometer: v.odometer, fuelType: v.fuelType, transmission: v.transmission,
              purchasePrice: v.purchasePrice, salePrice: v.salePrice,
              ...sale,
              notes: v.notes,
            },
          });

      if (insuranceInput) {
        await (tx as any).vehicleInsurance.create({
          data: {
            organizationId: req.organizationId!,
            vehicleId: vehicle.id,
            provider: insuranceInput.provider,
            policyNumber: insuranceInput.policyNumber,
            type: insuranceInput.type,
            startDate: new Date(insuranceInput.startDate),
            endDate: new Date(insuranceInput.endDate),
            premium: insuranceInput.premium,
            idv: insuranceInput.idv, odAmount: insuranceInput.odAmount, ncb: insuranceInput.ncb,
            paymentMode: insuranceInput.paymentMode, sharing: insuranceInput.sharing,
            source: insuranceInput.source, renewedBy: insuranceInput.renewedBy,
            notes: insuranceInput.notes,
            nextFollowUpDate: insuranceInput.nextFollowUpDate ? new Date(insuranceInput.nextFollowUpDate) : undefined,
            // Identification mark so this policy can be told apart from a
            // standalone insurance-only sale in the Insurance list/reports —
            // see the field comment on VehicleInsurance in schema.prisma.
            convertedFromCarLead: true,
          },
        });
      }

      await (tx as any).carLead.update({
        where: { id: lead.id },
        data: { status: "CONVERTED", convertedVehicleId: vehicle.id },
      });

      return vehicle;
      // Longer timeout than Prisma's 5s default: this does 2-3 sequential
      // writes, and a cold/slow DB connection (e.g. Neon free-tier waking
      // from idle) can otherwise blow the default budget mid-transaction,
      // which throws AFTER the writes already started rolling back — the
      // sale looks like it failed with a generic error even though nothing
      // was actually saved.
    }, { timeout: 15000, maxWait: 10000 });

    // The sale is already committed at this point — nothing below this line
    // may turn that success into a client-visible failure, so audit/cache
    // side effects are best-effort only.
    try {
      bustCache(req.organizationId!, "/api/cars");
      writeAuditLog({ organizationId: req.organizationId!, userId: req.userId, userEmail: req.userEmail, action: "CAR_LEAD_CONVERTED", resource: "Vehicle", resourceId: result.id, description: `Lead ${lead.name} converted to a sale: ${v.make} ${v.model}`, ipAddress: getIp(req as any) });
    } catch (e) {
      console.error("[convertCarLead] post-conversion side effect failed (sale still succeeded):", e);
    }
    created(res, result, existingVehicle
      ? "Lead converted — recorded on the vehicle already in Vehicles & Insurance with this registration number"
      : "Lead converted to a sale");
  } catch (e) { serverError(res, e); }
}

// ═══════════════════════════════════════════════════════════════
// Vehicles
// ═══════════════════════════════════════════════════════════════

export async function listVehicles(req: OrgRequest, res: Response): Promise<void> {
  try {
    const { status, search, dnc, leadOrigin, page = "1", limit = "50" } = req.query as Record<string, string>;
    const pageNum = Math.max(parseInt(page) || 1, 1);
    const take = clampListLimit(limit);
    const skip = (pageNum - 1) * take;
    const where: any = { organizationId: req.organizationId!, isDoNotCall: dnc === "true" };
    if (status) where.status = status;
    // Lets the Vehicles & Insurance list be filtered by where each row
    // actually came from. Driven by customerType/preExistingType (settable
    // via Edit Vehicle or the row menu's "Mark as Buyer/Seller/New"), not
    // sourceLead — almost nothing in real org data is an actual lead
    // conversion, so filtering on that relation always returned nothing.
    if (leadOrigin === "BUYER" || leadOrigin === "SELLER") { where.customerType = "PRE_EXISTING"; where.preExistingType = leadOrigin; }
    else if (leadOrigin === "NEW") where.customerType = "NEW";
    if (search) {
      where.OR = [
        { make: { contains: search, mode: "insensitive" } },
        { model: { contains: search, mode: "insensitive" } },
        { registrationNo: { contains: search, mode: "insensitive" } },
        { ownerName: { contains: search, mode: "insensitive" } },
        { ownerPhone: { contains: search } },
        { sellerName: { contains: search, mode: "insensitive" } },
        { sellerPhone: { contains: search } },
      ];
    }
    const [vehicles, total] = await Promise.all([
      db().vehicle.findMany({
        where, skip, take,
        // sourceLead.leadType lets the UI badge a vehicle as "from a buyer
        // lead" vs "from a seller lead" vs a direct Add Vehicle entry (no
        // sourceLead at all) — the client's ask: a visible way to tell which
        // conversion path a Vehicle/Insurance record came from.
        include: { insurances: { orderBy: { endDate: "desc" }, take: 1 }, sourceLead: { select: { leadType: true } } },
        orderBy: { createdAt: "desc" },
      }),
      db().vehicle.count({ where }),
    ]);
    ok(res, { vehicles, total, page: pageNum, limit: take });
  } catch (e) { serverError(res, e); }
}

export async function getVehicle(req: OrgRequest, res: Response): Promise<void> {
  try {
    const vehicle = await db().vehicle.findFirst({
      where: { id: req.params.id, organizationId: req.organizationId! },
      include: { insurances: { orderBy: { endDate: "desc" } }, sourceLead: true },
    });
    if (!vehicle) { notFound(res, "Vehicle not found"); return; }
    ok(res, vehicle);
  } catch (e) { serverError(res, e); }
}

export async function createVehicle(req: OrgRequest, res: Response): Promise<void> {
  try {
    const parsed = vehicleSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const v = parsed.data;
    if (v.customerType === "PRE_EXISTING" && !v.preExistingType) {
      badRequest(res, "Select whether this pre-existing customer is a Buyer or Seller", { preExistingType: ["Required when Customer Type is Pre-existing"] });
      return;
    }

    // A registration number identifies one physical vehicle — never allow
    // two Vehicle records for the same reg no in the same org. (Multiple
    // vehicles under the same owner name/phone is completely normal and
    // must NOT be blocked — only the reg no itself is the dedup key.)
    const registrationNo = up(v.registrationNo);
    const dupe = await findVehicleByRegNo(req.organizationId!, registrationNo);
    if (dupe) { conflict(res, regNoTakenMessage(registrationNo!, dupe)); return; }

    const soldAt = v.soldAt ? new Date(v.soldAt) : undefined;
    const vehicle = await db().vehicle.create({
      data: {
        organizationId: req.organizationId!,
        // Make/Model aren't mandatory — a vehicle can be entered before
        // they're known and filled in later via Edit.
        make: up(v.make) || "Unknown", model: up(v.model) || "Unknown", variant: up(v.variant), year: v.year,
        registrationNo, chassisNo: up(v.chassisNo), engineNo: up(v.engineNo),
        color: up(v.color), odometer: v.odometer, fuelType: v.fuelType, transmission: v.transmission,
        purchasePrice: v.purchasePrice, salePrice: v.salePrice, status: v.status,
        sellerName: up(v.sellerName), sellerPhone: v.sellerPhone, sellerEmail: v.sellerEmail || undefined,
        purchasedAt: v.purchasedAt ? new Date(v.purchasedAt) : undefined,
        registrationDate: v.registrationDate ? new Date(v.registrationDate) : undefined,
        ownerName: up(v.ownerName), ownerPhone: v.ownerPhone, ownerEmail: v.ownerEmail || undefined,
        ownerAddress: v.ownerAddress,
        soldAt,
        warrantyMonths: v.warrantyMonths,
        warrantyEndDate: computeWarrantyEndDate(soldAt, v.warrantyMonths),
        assignedToId: v.assignedToLabel?.trim() ? undefined : (v.assignedToId || undefined),
        assignedToLabel: v.assignedToLabel?.trim() ? up(v.assignedToLabel) : undefined,
        notes: v.notes,
        customerType: v.customerType,
        preExistingType: v.customerType === "PRE_EXISTING" ? v.preExistingType : undefined,
      },
    });
    bustCache(req.organizationId!, "/api/cars");
    created(res, vehicle, "Vehicle added");
  } catch (e) { serverError(res, e); }
}

export async function updateVehicle(req: OrgRequest, res: Response): Promise<void> {
  try {
    const existing = await db().vehicle.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!existing) { notFound(res, "Vehicle not found"); return; }
    const parsed = vehicleSchema.partial().safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const data = onlyProvided(req.body, parsed.data);
    for (const k of ["make", "model", "variant", "registrationNo", "chassisNo", "engineNo", "color", "sellerName", "ownerName"] as const) {
      if (data[k] !== undefined) data[k] = up(data[k]);
    }

    // Same vehicle (by registration number), not the same owner — one
    // registration number is one physical vehicle, but the same person can
    // legitimately own several. Only check when the reg no is actually
    // changing, and only against OTHER vehicles.
    if (data.registrationNo && regNoKey(data.registrationNo) !== regNoKey(existing.registrationNo)) {
      const dupe = await findVehicleByRegNo(req.organizationId!, data.registrationNo, existing.id);
      if (dupe) { conflict(res, regNoTakenMessage(data.registrationNo, dupe)); return; }
    }

    const effectiveCustomerType = data.customerType ?? existing.customerType;
    const effectivePreExistingType = data.preExistingType !== undefined ? data.preExistingType : existing.preExistingType;
    if (effectiveCustomerType === "PRE_EXISTING" && !effectivePreExistingType) {
      badRequest(res, "Select whether this pre-existing customer is a Buyer or Seller", { preExistingType: ["Required when Customer Type is Pre-existing"] });
      return;
    }

    const soldAt = data.soldAt !== undefined ? (data.soldAt ? new Date(data.soldAt) : null) : undefined;
    // Recompute warranty end date if either warrantyMonths or soldAt changed
    // in this update, using whichever soldAt is now in effect.
    const effectiveSoldAt = soldAt !== undefined ? soldAt : existing.soldAt;
    const warrantyEndDate = (data.warrantyMonths !== undefined || soldAt !== undefined)
      ? (computeWarrantyEndDate(effectiveSoldAt, data.warrantyMonths ?? existing.warrantyMonths) ?? null)
      : undefined;
    const vehicle = await db().vehicle.update({
      where: { id: existing.id },
      data: {
        ...data,
        ownerEmail: data.ownerEmail === "" ? null : data.ownerEmail,
        sellerEmail: data.sellerEmail === "" ? null : data.sellerEmail,
        soldAt,
        purchasedAt: data.purchasedAt !== undefined ? (data.purchasedAt ? new Date(data.purchasedAt) : null) : undefined,
        registrationDate: data.registrationDate !== undefined ? (data.registrationDate ? new Date(data.registrationDate) : null) : undefined,
        warrantyEndDate,
        docSentToRtoAt: data.docSentToRtoAt !== undefined ? (data.docSentToRtoAt ? new Date(data.docSentToRtoAt) : null) : undefined,
        addedToInsuranceGatewayAt: data.addedToInsuranceGatewayAt !== undefined ? (data.addedToInsuranceGatewayAt ? new Date(data.addedToInsuranceGatewayAt) : null) : undefined,
        // Switching back to NEW clears any stale Buyer/Seller sub-choice.
        preExistingType: data.customerType === "NEW" ? null : (data.preExistingType !== undefined ? data.preExistingType : undefined),
        assignedToId: data.assignedToLabel?.trim() ? null : (data.assignedToId !== undefined ? (data.assignedToId || null) : undefined),
        assignedToLabel: data.assignedToLabel !== undefined ? (data.assignedToLabel?.trim() ? up(data.assignedToLabel) : null) : (data.assignedToId?.trim() ? null : undefined),
      },
    });
    bustCache(req.organizationId!, "/api/cars");
    ok(res, vehicle, "Vehicle updated");
  } catch (e) { serverError(res, e); }
}

// ── "Assign To" quick-add labels ────────────────────────────────
// Cosmetic names any Cars-section staff can add on the fly to the Assign
// To / Handled By dropdowns — deliberately NOT real Employee records (that
// needs Manager+ and a password), just a short shared list of names kept
// on the org itself. See CarLead.assignedToLabel / Vehicle.assignedToLabel.
export async function listCarsAssigneeLabels(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await hasAnyCarsSectionAccess(req))) { forbidden(res, "You do not have access to the Cars module."); return; }
    const org = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { carsAssigneeLabels: true } });
    ok(res, org?.carsAssigneeLabels ?? []);
  } catch (e) { serverError(res, e); }
}

const assigneeLabelSchema = z.object({ name: z.string().trim().min(1).max(60).regex(/^[A-Za-z ]+$/, "Letters only") });

export async function addCarsAssigneeLabel(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await hasAnyCarsSectionAccess(req))) { forbidden(res, "You do not have access to the Cars module."); return; }
    const parsed = assigneeLabelSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const name = up(parsed.data.name)!;
    const org = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { carsAssigneeLabels: true } });
    const existing = org?.carsAssigneeLabels ?? [];
    const next = existing.includes(name) ? existing : [...existing, name];
    if (next !== existing) {
      await prisma.organization.update({ where: { id: req.organizationId! }, data: { carsAssigneeLabels: next } });
    }
    created(res, next);
  } catch (e) { serverError(res, e); }
}

// ── "Lead Source" quick-add labels ──────────────────────────────
// Same idea as the Assign To labels above — any Cars-section staff can add
// a new named source on the fly instead of being stuck with the fixed
// CarLeadSource enum. Selecting one stores source="OTHER" +
// sourceOther=<this label>, so no enum migration is ever needed as the
// list grows. See Organization.carsSourceLabels.
// ── Custom makes / models / variants / fuel / transmission / insurer ──
// The dropdown catalog lives in the frontend (vehicleCatalog.ts). Anything
// someone types under "Other" / "Add" is remembered here per org, so it's
// offered in the dropdowns next time — for everyone in the org — instead of
// having to be typed again.
interface CarsCustomCatalog {
  makes: string[]; models: Record<string, string[]>; variants: Record<string, string[]>;
  fuels: string[]; transmissions: string[]; insurers: string[];
}
const ANY_PARENT = "*";
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
function readCustomCatalog(raw: unknown): CarsCustomCatalog {
  const c = (raw && typeof raw === "object" ? raw : {}) as Partial<CarsCustomCatalog>;
  return {
    makes: strList(c.makes),
    models: c.models && typeof c.models === "object" ? c.models : {},
    variants: c.variants && typeof c.variants === "object" ? c.variants : {},
    fuels: strList(c.fuels),
    transmissions: strList(c.transmissions),
    insurers: strList(c.insurers),
  };
}
const customCatalogSchema = z.object({
  kind: z.enum(["make", "model", "variant", "fuel", "transmission", "insurer"]),
  // Insurer names are long ("… General Insurance Company Limited").
  value: z.string().trim().min(1).max(200),
  // make (for a model) or model (for a variant); omitted → offered under any.
  parent: z.string().trim().max(60).optional(),
});

export async function getCarsCustomCatalog(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await hasAnyCarsSectionAccess(req))) { forbidden(res, "You do not have access to the Cars module."); return; }
    const org = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { carsCustomCatalog: true } });
    ok(res, readCustomCatalog(org?.carsCustomCatalog));
  } catch (e) { serverError(res, e); }
}

export async function addCarsCustomCatalogEntry(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await hasAnyCarsSectionAccess(req))) { forbidden(res, "You do not have access to the Cars module."); return; }
    const parsed = customCatalogSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    // These fields hold comma-separated lists, so "Dezire, Vento" typed in one
    // go is two names (it used to be saved as one entry "DEZIRE,VENTO").
    const values = parsed.data.value.split(",").map((v) => up(v.trim())).filter((v): v is string => !!v && v.length <= 120).slice(0, 10);
    if (!values.length) { badRequest(res, "Validation failed"); return; }
    const parent = parsed.data.parent ? up(parsed.data.parent)! : ANY_PARENT;
    const orgId = req.organizationId!;
    const addTo = (list: string[] | undefined): string[] => {
      let l = Array.isArray(list) ? list : [];
      for (const value of values) if (!l.some((x) => x.toUpperCase() === value.toUpperCase())) l = [...l, value];
      return l.slice(-500);
    };
    // Row lock: two people adding names at the same moment both get saved
    // (before, the second save could overwrite the first one's name).
    const cat = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${orgId} FOR UPDATE`;
      const org = await tx.organization.findUnique({ where: { id: orgId }, select: { carsCustomCatalog: true } });
      const c = readCustomCatalog(org?.carsCustomCatalog);
      switch (parsed.data.kind) {
        case "make": c.makes = addTo(c.makes); break;
        case "model": c.models[parent] = addTo(c.models[parent]); break;
        case "variant": c.variants[parent] = addTo(c.variants[parent]); break;
        case "fuel": c.fuels = addTo(c.fuels); break;
        case "transmission": c.transmissions = addTo(c.transmissions); break;
        case "insurer": c.insurers = addTo(c.insurers); break;
      }
      await tx.organization.update({ where: { id: orgId }, data: { carsCustomCatalog: c as any } });
      return c;
    });
    ok(res, cat);
  } catch (e) { serverError(res, e); }
}

export async function listCarsSourceLabels(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await hasAnyCarsSectionAccess(req))) { forbidden(res, "You do not have access to the Cars module."); return; }
    const org = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { carsSourceLabels: true } });
    ok(res, org?.carsSourceLabels ?? []);
  } catch (e) { serverError(res, e); }
}

export async function addCarsSourceLabel(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await hasAnyCarsSectionAccess(req))) { forbidden(res, "You do not have access to the Cars module."); return; }
    const parsed = assigneeLabelSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const name = up(parsed.data.name)!;
    const org = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { carsSourceLabels: true } });
    const existing = org?.carsSourceLabels ?? [];
    const next = existing.includes(name) ? existing : [...existing, name];
    if (next !== existing) {
      await prisma.organization.update({ where: { id: req.organizationId! }, data: { carsSourceLabels: next } });
    }
    created(res, next);
  } catch (e) { serverError(res, e); }
}

// Header aliases for a real client's vehicle+insurance tracking sheet
// (NAME/MOB NUMBER/REG NO/DATE OF REG/ADDRESS/ENG NO/CHASSIS NO/MAKE/
// MODEL-VAR/FUEL/INS TYPE/INS CO NAME/IDV/OD/NCB/PREM/EXPIRY-RENEWAL/
// PAYMENT MODE/SHARING), plus the source workbook's Registration Date,
// Current Address, Vehicle Maker, Vehicle Model, and Fuel Type headers.
// Unrecognized columns use the same custom-field fallback as bulkImportCarLeads.
const VEHICLE_FIELD_ALIASES: Record<string, string[]> = {
  ownerName: ["name", "owner name", "customer name"],
  ownerPhone: ["mob numb", "mobile", "mob number", "mobile number", "contact", "phone"],
  registrationNo: ["reg no", "registration no", "registration number", "reg. no"],
  registrationDate: ["date of reg", "date of registration", "registration date", "reg date"],
  ownerAddress: ["address", "current address"],
  engineNo: ["eng no", "engine no", "engine number"],
  chassisNo: ["chassis no", "chassis number"],
  make: ["make", "vehicle maker"],
  model: ["model/var", "model", "vehicle model", "model / variant", "model/varient", "variant"],
  fuelType: ["fuel", "fuel type"],
  insType: ["ins type", "insurance type"],
  insProvider: ["ins co nam", "ins co name", "insurance company", "insurer"],
  idv: ["idv"],
  odAmount: ["od"],
  ncb: ["ncb"],
  premium: ["prem", "premium"],
  expiry: ["expiry/reni", "expiry", "renewal", "expiry/renewal", "expiry/renewal date"],
  paymentMode: ["payment m", "payment mode"],
  sharing: ["sharing"],
};

function vpick(row: Record<string, any>, keys: string[]): string {
  for (const k of keys) {
    const v = row[k];
    if (v !== undefined && v !== null) {
      const s = String(v).trim();
      if (s && s.toUpperCase() !== "NA") return s;
    }
  }
  return "";
}

function parseSheetDate(raw: string | number | undefined | null): Date | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  // A cell Excel itself renders as a date often reaches us as its raw serial
  // day-count (days since 1899-12-30) instead of a date string — happens
  // whenever the reader doesn't request cellDates, or a value got typed as
  // plain text along the way. Detect that shape before falling back to a
  // normal Date parse, or a real date like "1/1/2026" silently becomes
  // whatever `new Date(46280)` (46280 *milliseconds* past epoch) means.
  const numeric = typeof raw === "number" ? raw : (/^\d+(\.\d+)?$/.test(String(raw).trim()) ? parseFloat(String(raw)) : NaN);
  if (!isNaN(numeric) && numeric > 20000 && numeric < 60000) {
    return new Date((numeric - 25569) * 86400 * 1000);
  }
  // Plain-text dates on these sheets are consistently DD-MM-YYYY / DD/MM/YYYY
  // / DD.MM.YYYY (the Indian convention every dealership sheet this feature
  // targets uses) — JS's native Date parser assumes US MM/DD/YYYY instead,
  // which either silently swaps day and month (e.g. "01-07-2027" — meant
  // 1 July 2027 — reads as 7 January) or returns Invalid Date outright
  // whenever the day is > 12. Confirmed this actually happened: the real
  // Insurance CSV's "01-07-2027" / "01-12-2026" / "01-03-2027" expiry dates
  // were all silently misread as January instead of July/December/March.
  // Parse this shape explicitly before falling back to the native parser.
  const dmy = String(raw).trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (dmy) {
    const day = parseInt(dmy[1], 10);
    const month = parseInt(dmy[2], 10);
    let year = parseInt(dmy[3], 10);
    if (year < 100) year += year < 70 ? 2000 : 1900;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const d = new Date(Date.UTC(year, month - 1, day));
      if (!isNaN(d.getTime())) return d;
    }
  }
  const d = new Date(raw);
  return isNaN(d.getTime()) ? undefined : d;
}

const INS_TYPE_MAP: Record<string, string> = {
  "THIRD PARTY": "THIRD_PARTY", "TP": "THIRD_PARTY", "COMPREHENSIVE": "COMPREHENSIVE",
  "COMP": "COMPREHENSIVE", "ZERO DEP": "ZERO_DEP", "ZERO DEPRECIATION": "ZERO_DEP", "BUMPER TO BUMPER": "ZERO_DEP",
};

// Bulk-import vehicles (+ their insurance, if present) from a client's own
// tracking sheet. Each row creates one SOLD Vehicle (since it names an
// owner) and, when insurance columns are present, one VehicleInsurance too.
export async function bulkImportVehicles(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await assertCarsAdminTools(req, res))) return;
    const { vehicles: rawRows, assignedToId } = req.body;
    if (!Array.isArray(rawRows) || rawRows.length === 0) { badRequest(res, "vehicles array is required"); return; }
    if (rawRows.length > 5000) { badRequest(res, "Max 5000 rows per import — split larger files into multiple batches"); return; }

    const orgId = req.organizationId!;
    const results = { created: 0, skipped: 0, errors: [] as string[] };
    const recognizedKeys = new Set(Object.values(VEHICLE_FIELD_ALIASES).flat());

    // Header scan across the whole sheet — every column that doesn't map
    // onto a real Vehicle field gets its own auto-created custom field
    // (same "every column stays visible" approach used for car leads)
    // instead of being flattened into one notes blob.
    const seenKeys = new Map<string, string>();
    for (const rawRow of rawRows) {
      for (const k of Object.keys(rawRow)) {
        const norm = k.trim().toLowerCase();
        if (norm && !seenKeys.has(norm)) seenKeys.set(norm, k.trim());
      }
    }
    const extraFieldDefs: { key: string; label: string }[] = [];
    for (const [norm, original] of seenKeys) {
      if (recognizedKeys.has(norm)) continue;
      extraFieldDefs.push({ key: norm, label: titleCaseHeader(original) });
    }
    const fieldIdByKey = await upsertImportCustomFieldDefs(orgId, "VEHICLE", extraFieldDefs);
    const customValuesToCreate: { customFieldId: string; entityId: string; value: string }[] = [];

    // One query for every registration number this org already has, instead
    // of a findFirst per row — at a few thousand rows that was thousands of
    // sequential round-trips and the real reason large imports timed out.
    // Compared as regNoKey()s, so spacing differences still match and "NEW"
    // placeholders never block each other.
    const existingVehicles: { registrationNo: string | null; chassisNo: string | null; engineNo: string | null }[] =
      await db().vehicle.findMany({ where: { organizationId: orgId }, select: { registrationNo: true, chassisNo: true, engineNo: true } });
    const existingRegNos = new Set(existingVehicles.map((v) => regNoKey(v.registrationNo)).filter(Boolean));
    // A new car's reg number is often blank or "NEW" — then the chassis /
    // engine number is what identifies it, so re-importing the same sheet
    // doesn't add those cars a second time.
    const idKey = (v?: string | null): string | null => {
      const k = String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      return k.length >= 5 ? k : null;
    };
    const existingChassis = new Set(existingVehicles.map((v) => idKey(v.chassisNo)).filter(Boolean));
    const existingEngines = new Set(existingVehicles.map((v) => idKey(v.engineNo)).filter(Boolean));

    async function importRow(rawRow: Record<string, any>) {
      // Object.create(null): a sheet column literally named "__proto__"
      // must not be able to pollute Object.prototype via row[k] = v below.
      const row: Record<string, any> = Object.create(null);
      for (const [k, v] of Object.entries(rawRow)) row[k.trim().toLowerCase()] = v;

      const ownerName = up(vpick(row, VEHICLE_FIELD_ALIASES.ownerName));
      const make = up(vpick(row, VEHICLE_FIELD_ALIASES.make));
      const regNo = up(vpick(row, VEHICLE_FIELD_ALIASES.registrationNo));
      if (!ownerName && !regNo) { results.skipped++; return; }

      const regKey = regNoKey(regNo);
      if (regKey) {
        if (existingRegNos.has(regKey)) { results.skipped++; return; }
        existingRegNos.add(regKey); // guards duplicate reg numbers within the same sheet too
      } else {
        const chassisKey = idKey(vpick(row, VEHICLE_FIELD_ALIASES.chassisNo));
        const engineKey = idKey(vpick(row, VEHICLE_FIELD_ALIASES.engineNo));
        if ((chassisKey && existingChassis.has(chassisKey)) || (engineKey && existingEngines.has(engineKey))) { results.skipped++; return; }
        if (chassisKey) existingChassis.add(chassisKey);
        if (engineKey) existingEngines.add(engineKey);
      }

      const vehicle = await db().vehicle.create({
        data: {
          organizationId: orgId,
          make: make || "Unknown",
          model: up(vpick(row, VEHICLE_FIELD_ALIASES.model)) || "Unknown",
          registrationNo: regNo || undefined,
          registrationDate: parseSheetDate(vpick(row, VEHICLE_FIELD_ALIASES.registrationDate)),
          engineNo: up(vpick(row, VEHICLE_FIELD_ALIASES.engineNo)) || undefined,
          chassisNo: up(vpick(row, VEHICLE_FIELD_ALIASES.chassisNo)) || undefined,
          fuelType: vpick(row, VEHICLE_FIELD_ALIASES.fuelType) || undefined,
          status: "SOLD",
          ownerName: ownerName || undefined,
          ownerPhone: vpick(row, VEHICLE_FIELD_ALIASES.ownerPhone) || undefined,
          ownerAddress: vpick(row, VEHICLE_FIELD_ALIASES.ownerAddress) || undefined,
          assignedToId: assignedToId || undefined,
        },
      });

      for (const [key, value] of Object.entries(row)) {
        if (recognizedKeys.has(key)) continue;
        const v = (value ?? "").toString().trim();
        if (!v || v.toUpperCase() === "NA") continue;
        const fieldId = fieldIdByKey.get(key);
        if (fieldId) customValuesToCreate.push({ customFieldId: fieldId, entityId: vehicle.id, value: v });
      }

      const insProvider = vpick(row, VEHICLE_FIELD_ALIASES.insProvider);
      const expiryRaw = vpick(row, VEHICLE_FIELD_ALIASES.expiry);
      const expiryDate = parseSheetDate(expiryRaw);
      if (insProvider && expiryDate) {
        const insTypeRaw = vpick(row, VEHICLE_FIELD_ALIASES.insType).toUpperCase();
        await db().vehicleInsurance.create({
          data: {
            organizationId: orgId,
            vehicleId: vehicle.id,
            provider: insProvider,
            type: INS_TYPE_MAP[insTypeRaw] || "THIRD_PARTY",
            startDate: expiryDate > new Date() ? new Date(new Date(expiryDate).setFullYear(expiryDate.getFullYear() - 1)) : new Date(),
            endDate: expiryDate,
            premium: parseFloat(vpick(row, VEHICLE_FIELD_ALIASES.premium)) || undefined,
            idv: parseFloat(vpick(row, VEHICLE_FIELD_ALIASES.idv)) || undefined,
            odAmount: parseFloat(vpick(row, VEHICLE_FIELD_ALIASES.odAmount)) || undefined,
            ncb: parseFloat(vpick(row, VEHICLE_FIELD_ALIASES.ncb)) || undefined,
            paymentMode: vpick(row, VEHICLE_FIELD_ALIASES.paymentMode) || undefined,
            sharing: vpick(row, VEHICLE_FIELD_ALIASES.sharing) || undefined,
          },
        });
      }

      results.created++;
    }

    // Rows within a chunk run concurrently (each is its own vehicle, no
    // shared state besides the in-memory dedupe set above) — sequential
    // awaits were the other big reason large imports were slow enough to
    // hit a request timeout.
    const CONCURRENCY = 25;
    for (let i = 0; i < rawRows.length; i += CONCURRENCY) {
      const chunk = rawRows.slice(i, i + CONCURRENCY);
      const settled = await Promise.allSettled(chunk.map(importRow));
      for (const s of settled) {
        if (s.status === "rejected") results.errors.push(String(s.reason?.message || s.reason));
      }
    }

    if (customValuesToCreate.length > 0) {
      await db().customFieldValue.createMany({ data: customValuesToCreate, skipDuplicates: true });
    }

    bustCache(req.organizationId!, "/api/cars");
    ok(res, results);
  } catch (e) { serverError(res, e); }
}

// Warranty tab: every sold vehicle that has warranty info, soonest-expiring first.
export async function listWarranties(req: OrgRequest, res: Response): Promise<void> {
  try {
    const where = { organizationId: req.organizationId!, status: "SOLD" as const, warrantyEndDate: { not: null }, isDoNotCall: false };
    // Capped the same way as listExpiringInsurance (see its comment) — an
    // org with tens of thousands of sold vehicles can have thousands of
    // warranty-tracked ones too; this was pulling every full Vehicle row
    // with no limit at all.
    const [vehicles, total] = await Promise.all([
      db().vehicle.findMany({ where, orderBy: { warrantyEndDate: "asc" }, take: 200 }),
      db().vehicle.count({ where }),
    ]);
    ok(res, { vehicles, total, truncated: total > vehicles.length });
  } catch (e) { serverError(res, e); }
}

// ═══════════════════════════════════════════════════════════════
// Insurance
// ═══════════════════════════════════════════════════════════════

export async function addInsurance(req: OrgRequest, res: Response): Promise<void> {
  try {
    const vehicle = await db().vehicle.findFirst({ where: { id: req.params.vehicleId, organizationId: req.organizationId! } });
    if (!vehicle) { notFound(res, "Vehicle not found"); return; }
    const parsed = insuranceSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const data = parsed.data;
    if (new Date(data.endDate) <= new Date(data.startDate)) { badRequest(res, "End date must be after start date"); return; }
    const insurance = await db().vehicleInsurance.create({
      data: {
        organizationId: req.organizationId!,
        vehicleId: vehicle.id,
        provider: data.provider,
        policyNumber: data.policyNumber,
        type: data.type,
        startDate: new Date(data.startDate),
        endDate: new Date(data.endDate),
        premium: data.premium,
        idv: data.idv, odAmount: data.odAmount, ncb: data.ncb,
        paymentMode: data.paymentMode, sharing: data.sharing,
        source: data.source, renewedBy: data.renewedBy,
        notes: data.notes,
        nextFollowUpDate: data.nextFollowUpDate ? new Date(data.nextFollowUpDate) : undefined,
      },
    });
    bustCache(req.organizationId!, "/api/cars");
    created(res, insurance, "Insurance policy added");
  } catch (e) { serverError(res, e); }
}

export async function updateInsurance(req: OrgRequest, res: Response): Promise<void> {
  try {
    const existing = await db().vehicleInsurance.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!existing) { notFound(res, "Insurance policy not found"); return; }
    const parsed = insuranceSchema.partial().safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const data = onlyProvided(req.body, parsed.data);
    const insurance = await db().vehicleInsurance.update({
      where: { id: existing.id },
      data: {
        ...data,
        startDate: data.startDate ? new Date(data.startDate) : undefined,
        endDate: data.endDate ? new Date(data.endDate) : undefined,
        nextFollowUpDate: data.nextFollowUpDate !== undefined ? (data.nextFollowUpDate ? new Date(data.nextFollowUpDate) : null) : undefined,
      },
    });
    bustCache(req.organizationId!, "/api/cars");
    ok(res, insurance, "Insurance policy updated");
  } catch (e) { serverError(res, e); }
}

// ── Follow-up history (insurance policy reminders) ──────────────
// Same convention as CarLeadActivity, scoped to a VehicleInsurance policy's
// own "call them about the renewal" reminder instead of a lead.

export async function listInsuranceActivities(req: OrgRequest, res: Response): Promise<void> {
  try {
    const insurance = await db().vehicleInsurance.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!insurance) { notFound(res, "Insurance policy not found"); return; }
    const activities = await db().vehicleInsuranceActivity.findMany({
      where: { insuranceId: insurance.id },
      orderBy: { createdAt: "desc" },
      include: { createdBy: { select: { id: true, name: true } } },
    });
    ok(res, { activities });
  } catch (e) { serverError(res, e); }
}

export async function addInsuranceActivity(req: OrgRequest, res: Response): Promise<void> {
  try {
    const insurance = await db().vehicleInsurance.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!insurance) { notFound(res, "Insurance policy not found"); return; }

    const parsed = activityLogSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const { note, followUpDate } = parsed.data;
    const followUpDateParsed = followUpDate ? new Date(followUpDate) : undefined;

    const [activity] = await db().$transaction([
      db().vehicleInsuranceActivity.create({
        data: { organizationId: req.organizationId!, insuranceId: insurance.id, note, followUpDate: followUpDateParsed, createdById: req.userId! },
        include: { createdBy: { select: { id: true, name: true } } },
      }),
      ...(followUpDateParsed ? [db().vehicleInsurance.update({ where: { id: insurance.id }, data: { nextFollowUpDate: followUpDateParsed } })] : []),
    ]);
    bustCache(req.organizationId!, "/api/cars");
    writeAuditLog({ organizationId: req.organizationId!, userId: req.userId, userEmail: req.userEmail, action: "INSURANCE_FOLLOWUP_LOGGED", resource: "VehicleInsuranceActivity", resourceId: activity.id, description: `Follow-up logged for insurance policy ${insurance.id}`, ipAddress: getIp(req as any) });
    created(res, activity, "Follow-up logged");
  } catch (e) { serverError(res, e); }
}

// Vehicles whose most current insurance policy is expiring within `days`
// (default 30) or has already lapsed — drives the red-alert panel.
export async function listExpiringInsurance(req: OrgRequest, res: Response): Promise<void> {
  try {
    const { from, to } = req.query as Record<string, string>;
    // `to` (an explicit date) wins over `days` when both could apply — `days`
    // stays as the original relative-cutoff default so existing callers
    // (the "Insurance Due (30d)" stat tile) keep working unchanged.
    let cutoff: Date;
    if (to) { cutoff = new Date(to); cutoff.setHours(23, 59, 59, 999); }
    else {
      const days = parseInt((req.query.days as string) || "30");
      cutoff = new Date();
      cutoff.setDate(cutoff.getDate() + days);
      cutoff.setHours(23, 59, 59, 999);
    }
    // No `from` = no lower bound, i.e. the original behavior where "overdue"
    // includes everything ever expired, no matter how long ago.
    let lowerBound: Date | undefined;
    if (from) { lowerBound = new Date(from); lowerBound.setHours(0, 0, 0, 0); }

    const orgId = req.organizationId!;
    const lowerClause = lowerBound ? Prisma.sql`AND "endDate" >= ${lowerBound}` : Prisma.empty;

    // Same fix as getCarsStats' expiringSoon count (see the comment above
    // that query): an org can have tens of thousands of vehicles, and on an
    // unbounded range (no `from`) essentially all of them can match "expired
    // at some point" — pulling every one as a full Vehicle row (every column,
    // for every match) into Node is what was already overrunning Render's
    // memory limit on the stats endpoint before that fix, and this endpoint
    // had the exact same pattern, just never fixed. Find the matching ids +
    // latest endDate in Postgres first (cheap, bounded to 200), THEN fetch
    // full Vehicle rows only for that bounded set — the UI needs full rows
    // (clicking a card opens the full edit form), just not 16,000 of them.
    // One query returns both the first 200 matches and the full counts:
    // COUNT(*) OVER () is computed over every matching row before LIMIT.
    // Overdue/upcoming are real counts, not `vehicles.length` after the cap —
    // otherwise the "Overdue (N)" / "Upcoming (N)" tab labels silently
    // undercount once a range has more than 200 matches. (Was two separate
    // queries that each scanned the whole Vehicle table.)
    // "Latest policy per vehicle" is MAX(endDate) — endDate is NOT NULL, so
    // this is the same row DISTINCT ON … ORDER BY endDate DESC picked — and
    // Do-Not-Call vehicles are excluded with an anti-join against the few DNC
    // rows (index on organizationId, isDoNotCall) instead of joining all
    // ~34,000 vehicles just to read that flag. Policies always belong to a
    // vehicle of the same org (FK + addInsurance), and the row fetch below is
    // org-scoped regardless.
    const now = new Date();
    const matches = await prisma.$queryRaw<{ id: string; endDate: Date; total: bigint; overdue: bigint }[]>`
      SELECT latest."vehicleId" AS id, latest."endDate",
             COUNT(*) OVER () AS total,
             COUNT(*) FILTER (WHERE latest."endDate" < ${now}) OVER () AS overdue
      FROM (
        SELECT "vehicleId", MAX("endDate") AS "endDate"
        FROM "VehicleInsurance"
        WHERE "organizationId" = ${orgId}
        GROUP BY "vehicleId"
      ) latest
      WHERE latest."endDate" <= ${cutoff} ${lowerClause}
        AND NOT EXISTS (
          SELECT 1 FROM "Vehicle" d
          WHERE d."organizationId" = ${orgId} AND d."isDoNotCall" = true AND d.id = latest."vehicleId"
        )
      ORDER BY latest."endDate" ASC, latest."vehicleId" ASC -- stable order for equal expiry dates
      LIMIT 200
    `;
    const total = Number(matches[0]?.total ?? 0);
    const overdueTotal = Number(matches[0]?.overdue ?? 0);
    const upcomingTotal = total - overdueTotal;

    const orderById = new Map(matches.map((m, i) => [m.id, i]));
    const vehicles = matches.length
      ? await db().vehicle.findMany({
          where: { id: { in: matches.map(m => m.id) }, organizationId: orgId },
          include: { insurances: { orderBy: { endDate: "desc" }, take: 1 }, sourceLead: { select: { leadType: true } } },
        })
      : [];
    vehicles.sort((a: any, b: any) => (orderById.get(a.id) ?? 0) - (orderById.get(b.id) ?? 0));

    ok(res, { vehicles, total, overdueTotal, upcomingTotal, truncated: total > vehicles.length });
  } catch (e) { serverError(res, e); }
}

// Insurance policies with a manually-set "next follow-up" — same convention
// as CarLead.nextFollowUpDate, but on the policy itself (e.g. "call them
// about the renewal quote"), independent of the policy's own endDate/expiry.
// Default (no params): due today or overdue, capped at 50 — powers the
// banner at the top of the Vehicles & Insurance tab and the dashboard's
// Today's Follow-ups panel. followUp=all: every policy with any follow-up
// date at all (past, today, or future), capped at 200 — same "all" shape as
// CarLead's followUp=all, for the unified cross-section Follow-ups tab.
export async function listInsuranceFollowUps(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const { followUp } = req.query as Record<string, string>;
    const where: any = { organizationId: orgId, nextFollowUpDate: { not: null }, vehicle: { isDoNotCall: false } };
    if (followUp !== "all") {
      const endOfToday = new Date();
      endOfToday.setHours(23, 59, 59, 999);
      where.nextFollowUpDate.lte = endOfToday;
    }
    const policies = await db().vehicleInsurance.findMany({
      where,
      orderBy: { nextFollowUpDate: "asc" },
      take: followUp === "all" ? 200 : 50,
      include: {
        vehicle: { select: { id: true, make: true, model: true, registrationNo: true, ownerName: true, ownerPhone: true, sellerName: true, sellerPhone: true, assignedToId: true, assignedToLabel: true } },
      },
    });
    ok(res, { policies });
  } catch (e) { serverError(res, e); }
}

// ═══════════════════════════════════════════════════════════════
// Stats
// ═══════════════════════════════════════════════════════════════

// Sales performance for a given period — powers the "how much sold last
// month" filter. `period` is one of this_month | last_month | this_year | all,
// or pass explicit `from`/`to` (ISO dates) for a custom range.
export async function getSalesReport(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const { period = "this_month", from, to } = req.query as Record<string, string>;

    let start: Date | undefined;
    let end: Date | undefined;
    const now = new Date();
    if (from || to) {
      start = from ? new Date(from) : undefined;
      end = to ? new Date(to) : undefined;
    } else if (period === "this_month") {
      start = new Date(now.getFullYear(), now.getMonth(), 1);
      end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    } else if (period === "last_month") {
      start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      end = new Date(now.getFullYear(), now.getMonth(), 1);
    } else if (period === "this_year") {
      start = new Date(now.getFullYear(), 0, 1);
      end = new Date(now.getFullYear() + 1, 0, 1);
    } // period === "all" leaves start/end undefined — no date filter

    const where: any = { organizationId: orgId, status: "SOLD" };
    if (start || end) {
      where.soldAt = {};
      if (start) where.soldAt.gte = start;
      if (end) where.soldAt.lt = end;
    }

    const [count, agg, vehicles] = await Promise.all([
      db().vehicle.count({ where }),
      db().vehicle.aggregate({ where, _sum: { salePrice: true } }),
      db().vehicle.findMany({ where, orderBy: { soldAt: "desc" }, take: 50, select: { id: true, make: true, model: true, registrationNo: true, ownerName: true, salePrice: true, soldAt: true } }),
    ]);

    ok(res, { period, from: start ?? null, to: end ?? null, count, totalRevenue: agg._sum.salePrice ?? 0, vehicles });
  } catch (e) { serverError(res, e); }
}

// Reports tab (admin-only for Shreya Cars) — month-by-month lead funnel
// (enquiries by source and status, test drives, conversions), mirroring the
// client's own tracking sheet. Optional filters: leadType=BUYER|SELLER,
// assignedToId, and a period createdFrom/createdTo (ISO instants from the
// browser, same as the lead lists' enquiry-date filter). Months are bucketed
// in the viewer's time zone (tz, an IANA name, default Asia/Kolkata), so a
// lead enquired just after midnight on the 1st lands in that month and the
// counts match the Buyer/Seller tabs. DND leads are left out, as in the lead
// tiles. Without a period it covers the last `months` months (default 12).
const REPORT_TZ_RE = /^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){0,2}$/;
const REPORT_MAX_MONTHS = 60;

function reportTimeZone(raw: unknown): string {
  const tz = typeof raw === "string" && raw.length <= 64 && REPORT_TZ_RE.test(raw) ? raw : "Asia/Kolkata";
  try { new Intl.DateTimeFormat("en-CA", { timeZone: tz }); return tz; } catch { return "Asia/Kolkata"; }
}

// "YYYY-MM" of an instant as seen in `tz`.
function monthKeyIn(date: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" }).formatToParts(date);
  return `${parts.find(p => p.type === "year")?.value}-${parts.find(p => p.type === "month")?.value}`;
}

export async function getMonthlyLeadReport(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await assertCarsAdminTools(req, res))) return;
    const orgId = req.organizationId!;
    const q = req.query as Record<string, string | undefined>;
    const tz = reportTimeZone(q.tz);
    const leadType = q.leadType === "BUYER" || q.leadType === "SELLER" ? q.leadType : undefined;
    if (leadType && !(await assertCarsSection(req, res, leadType as CarsSection))) return;
    const dateRange = createdAtRange(q.createdFrom, q.createdTo);
    if (dateRange === null) { badRequest(res, "Invalid date range"); return; }

    // A login held to its own leads (other orgs' non-owner logins can still
    // open Reports) only ever gets its own numbers, whatever it asks for.
    const ownLeads = await shreyaCarsOwnLeadsScope(req);
    const assignedToId = ownLeads?.assignedToId ?? (q.assignedToId || undefined);

    let rangeStart: Date;
    if (dateRange?.gte) {
      rangeStart = dateRange.gte;
    } else {
      const months = Math.min(parseInt(q.months || "12") || 12, 24);
      rangeStart = new Date();
      rangeStart.setMonth(rangeStart.getMonth() - (months - 1));
      rangeStart.setDate(1);
      rangeStart.setHours(0, 0, 0, 0);
    }
    const rangeEnd = dateRange?.lt;

    // Historical rows are org-wide pre-software buyer-enquiry totals: only
    // meaningful in the unfiltered, rolling view.
    const useHistorical = !assignedToId && leadType !== "SELLER" && !dateRange;
    const historical = useHistorical ? await db().carHistoricalStat.findMany({ where: { organizationId: orgId }, orderBy: { month: "asc" } }) : [];
    if (historical.length > 0) {
      const [ey, em] = historical[0].month.split("-").map(Number);
      const earliestDate = new Date(ey, em - 1, 1);
      if (earliestDate < rangeStart) rangeStart = earliestDate;
    }

    const conds = [
      Prisma.sql`"organizationId" = ${orgId}`,
      Prisma.sql`"isDoNotCall" = false`,
      Prisma.sql`"createdAt" >= ${rangeStart}`,
      ...(rangeEnd ? [Prisma.sql`"createdAt" < ${rangeEnd}`] : []),
      ...(leadType ? [Prisma.sql`"leadType"::text = ${leadType}`] : []),
      ...(assignedToId ? [Prisma.sql`"assignedToId" = ${assignedToId}`] : []),
    ];
    const leadsInRange = Prisma.sql`
      SELECT TO_CHAR(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz}, 'YYYY-MM') AS month_key,
        "source"::text AS source, "status"::text AS status, "testDriveDone", "leadStage"::text AS lead_stage
      FROM "CarLead" WHERE ${Prisma.join(conds, " AND ")}`;

    // Test drives: the "Test Drive Done" tick-box, or a lead moved to the
    // "TD Done" stage (staff mostly record it through the stage).
    const [totalsRows, bySourceRows, byStatusRows] = await Promise.all([
      prisma.$queryRaw<{ month_key: string; total: bigint; test_drives: bigint }[]>`
        SELECT month_key, COUNT(*) AS total,
          COUNT(*) FILTER (WHERE "testDriveDone" OR lead_stage = 'TEST_DRIVE_DONE') AS test_drives
        FROM (${leadsInRange}) t GROUP BY month_key`,
      prisma.$queryRaw<{ month_key: string; source: string; count: bigint }[]>`
        SELECT month_key, source, COUNT(*) AS count FROM (${leadsInRange}) t GROUP BY month_key, source`,
      prisma.$queryRaw<{ month_key: string; status: string; count: bigint }[]>`
        SELECT month_key, status, COUNT(*) AS count FROM (${leadsInRange}) t GROUP BY month_key, status`,
    ]);
    const totalsByMonth = new Map(totalsRows.map((r) => [r.month_key, r]));
    const bySourceByMonth = new Map<string, Record<string, number>>();
    for (const r of bySourceRows) {
      const m = bySourceByMonth.get(r.month_key) ?? {};
      m[r.source] = Number(r.count);
      bySourceByMonth.set(r.month_key, m);
    }
    const byStatusByMonth = new Map<string, Record<string, number>>();
    for (const r of byStatusRows) {
      const m = byStatusByMonth.get(r.month_key) ?? {};
      m[r.status] = Number(r.count);
      byStatusByMonth.set(r.month_key, m);
    }

    // One bucket per month between the range's first and last month (in tz),
    // oldest first, even if empty.
    const lastKey = monthKeyIn(rangeEnd ? new Date(rangeEnd.getTime() - 1) : new Date(), tz);
    let [y, m] = monthKeyIn(rangeStart, tz).split("-").map(Number);
    const keys: string[] = [];
    for (let i = 0; i < 600; i++) {
      const key = `${y}-${String(m).padStart(2, "0")}`;
      if (key > lastKey) break;
      keys.push(key);
      m += 1; if (m > 12) { m = 1; y += 1; }
    }
    const monthKeys = keys.slice(-REPORT_MAX_MONTHS);

    const buckets: Record<string, { month: string; totalEnquiries: number; bySource: Record<string, number>; byStatus: Record<string, number>; testDrivesDone: number; converted: number; salesBySource?: Record<string, number>; isHistorical?: boolean }> = {};
    for (const key of monthKeys) {
      const t = totalsByMonth.get(key);
      const byStatus = byStatusByMonth.get(key) ?? {};
      buckets[key] = {
        month: key,
        totalEnquiries: Number(t?.total ?? 0),
        bySource: bySourceByMonth.get(key) ?? {},
        byStatus,
        testDrivesDone: Number(t?.test_drives ?? 0),
        converted: byStatus["CONVERTED"] ?? 0,
      };
    }

    // A historical row, where present, is the authoritative source of truth
    // for that month (it represents real pre-software business, not a
    // fallback) — it replaces whatever the live computation produced.
    for (const h of historical) {
      buckets[h.month] = {
        month: h.month,
        totalEnquiries: h.totalEnquiries,
        bySource: h.bySource as Record<string, number>,
        byStatus: { HOT: h.hot, WARM: h.warm, COLD: h.cold, NOT_INTERESTED: h.notInterested, LOST: h.lost, CONVERTED: h.converted },
        testDrivesDone: h.testDrivesDone,
        converted: h.converted,
        salesBySource: h.salesBySource as Record<string, number>,
        isHistorical: true,
      };
    }

    const rows = Object.values(buckets)
      .sort((a, b) => a.month.localeCompare(b.month))
      .map((b) => ({
        ...b,
        conversionRate: b.totalEnquiries > 0 ? Math.round((b.converted / b.totalEnquiries) * 100) : 0,
      }));

    ok(res, { months: rows, timeZone: tz });
  } catch (e) { serverError(res, e); }
}

// Reports tab — insurance and sales for a period (from/to: ISO instants from
// the browser; both optional, missing = open-ended).
//
// Renewals: there's no explicit "renewed" marker (Renewed By / Source are
// never filled in), and staff renew two ways — adding a new policy, or
// editing an imported one (a 29-Sep import record, a Dec-23 placeholder) to
// the new insurer and expiry. A renewal is a policy with an insurer that runs
// at least 6 months past the moment it was renewed, where that moment is:
//   - a policy staff added: when it was added (counted once, even if it's
//     edited later for a reminder);
//   - an imported record (created with its vehicle — an import or a new
//     sale — or in a burst of 20+ in one minute): when staff edited it,
//     unless it still has the import's own dates (start = expiry − 1 year,
//     starting well before the edit), i.e. only a reminder was added.
// The 6-month rule also leaves out reminder edits on policies about to expire.
// Checked against production (Oct/Nov/Dec 2026): staff-added policies plus
// imported records renewed by editing, each renewal counted once.
// Expiring: vehicles whose latest policy ends in the period (so not renewed
// yet). Sold: vehicles with a sale date in the period. DND vehicles are
// left out, as everywhere else in Vehicles & Insurance. Lists are capped.
const REPORT_LIST_CAP = 5000;

export async function getCarsReportSummary(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await assertCarsAdminTools(req, res))) return;
    if (!(await assertCarsSection(req, res, "VEHICLES_INSURANCE"))) return;
    const orgId = req.organizationId!;
    const range = createdAtRange(req.query.from, req.query.to);
    if (range === null) { badRequest(res, "Invalid date range"); return; }
    const from = range?.gte ?? new Date("1970-01-01T00:00:00Z");
    const to = range?.lt ?? new Date("9999-12-31T00:00:00Z");

    const renewalsCte = Prisma.sql`
      WITH bursts AS (
        SELECT date_trunc('minute', "createdAt") AS minute FROM "VehicleInsurance"
        WHERE "organizationId" = ${orgId} GROUP BY 1 HAVING COUNT(*) >= 20
      ), q AS (
        SELECT i.id, i.provider, i."policyNumber", i.type::text AS type, i."startDate", i."endDate", i.premium, i."createdAt", i."updatedAt",
          v.make, v.model, v."registrationNo", v."ownerName", v."ownerPhone",
          (i."updatedAt" > i."createdAt" + interval '1 minute') AS edited,
          ((i."createdAt" - v."createdAt" < interval '5 minutes') OR date_trunc('minute', i."createdAt") IN (SELECT minute FROM bursts)) AS import_born,
          (i."startDate" = i."endDate" - interval '1 year') AS import_dates
        FROM "VehicleInsurance" i JOIN "Vehicle" v ON v.id = i."vehicleId"
        WHERE i."organizationId" = ${orgId} AND v."isDoNotCall" = false
      ), p AS (
        SELECT *, CASE WHEN import_born THEN "updatedAt" ELSE "createdAt" END AS saved_at FROM q
      )`;
    const renewalWhere = Prisma.sql`
      provider <> '' AND saved_at >= ${from} AND saved_at < ${to}
      AND "endDate" >= saved_at + interval '6 months'
      AND (NOT import_born OR (edited AND NOT (import_dates AND "startDate" < "updatedAt" - interval '45 days')))`;

    const expiringCte = Prisma.sql`
      WITH latest AS (
        SELECT DISTINCT ON ("vehicleId") "vehicleId", id, provider, type::text AS type, "startDate", "endDate", premium
        FROM "VehicleInsurance" WHERE "organizationId" = ${orgId}
        ORDER BY "vehicleId", "endDate" DESC
      )`;

    // Each list carries its own totals (window aggregates are computed over
    // every matching row before LIMIT), so the renewals and expiring CTEs —
    // each a pass over every policy joined to its vehicle — run once instead
    // of twice (separate COUNT and row queries before).
    const [renewRowsRaw, expiringRowsRaw, soldTotals] = await Promise.all([
      prisma.$queryRaw<any[]>`
        ${renewalsCte} SELECT id, provider, "policyNumber", type, "startDate", "endDate", premium, make, model, "registrationNo", "ownerName", "ownerPhone", saved_at AS "savedAt",
          COUNT(*) OVER () AS "_total", SUM(premium) OVER () AS "_premium"
        FROM p WHERE ${renewalWhere} ORDER BY saved_at DESC LIMIT ${REPORT_LIST_CAP}`,
      prisma.$queryRaw<any[]>`
        ${expiringCte} SELECT l.id, l.provider, l.type, l."startDate", l."endDate", l.premium, v.make, v.model, v."registrationNo", v."ownerName", v."ownerPhone",
          COUNT(*) OVER () AS "_total"
        FROM latest l JOIN "Vehicle" v ON v.id = l."vehicleId" AND v."isDoNotCall" = false
        WHERE l."endDate" >= ${from} AND l."endDate" < ${to} ORDER BY l."endDate" ASC LIMIT ${REPORT_LIST_CAP}`,
      prisma.$queryRaw<{ count: bigint; revenue: number | null }[]>`
        SELECT COUNT(*) AS count, SUM("salePrice") AS revenue FROM "Vehicle"
        WHERE "organizationId" = ${orgId} AND "isDoNotCall" = false AND "soldAt" >= ${from} AND "soldAt" < ${to}`,
    ]);
    const stripTotals = (rows: any[]) => rows.map(({ _total, _premium, ...row }) => row);
    const renewRows = stripTotals(renewRowsRaw);
    const expiringRows = stripTotals(expiringRowsRaw);

    const renewedCount = Number(renewRowsRaw[0]?._total ?? 0);
    const expiringCount = Number(expiringRowsRaw[0]?._total ?? 0);
    ok(res, {
      renewals: { count: renewedCount, premium: Number(renewRowsRaw[0]?._premium ?? 0), rows: renewRows, truncated: renewedCount > renewRows.length },
      expiring: { count: expiringCount, rows: expiringRows, truncated: expiringCount > expiringRows.length },
      sold: { count: Number(soldTotals[0]?.count ?? 0), revenue: Number(soldTotals[0]?.revenue ?? 0) },
    });
  } catch (e) { serverError(res, e); }
}

// ═══════════════════════════════════════════════════════════════
// Historical stats (pre-software monthly totals, bulk-imported)
// ═══════════════════════════════════════════════════════════════

const SOURCE_KEYS = ["INSTAGRAM", "RS", "DS", "CTE", "META_ADS", "SEO", "REFERRAL"];

export async function listHistoricalStats(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await assertCarsAdminTools(req, res))) return;
    const rows = await db().carHistoricalStat.findMany({ where: { organizationId: req.organizationId! }, orderBy: { month: "asc" } });
    ok(res, rows);
  } catch (e) { serverError(res, e); }
}

export async function bulkImportHistoricalStats(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await assertCarsAdminTools(req, res))) return;
    const { rows } = req.body as { rows: any[] };
    if (!Array.isArray(rows) || rows.length === 0) { badRequest(res, "rows array is required"); return; }
    const orgId = req.organizationId!;
    let created = 0, skipped = 0;
    const errors: string[] = [];

    for (const r of rows) {
      const month = (r.month || "").toString().trim();
      if (!/^\d{4}-\d{2}$/.test(month)) { skipped++; errors.push(`Skipped row with invalid month: "${r.month}"`); continue; }

      const bySource: Record<string, number> = {};
      const salesBySource: Record<string, number> = {};
      for (const key of SOURCE_KEYS) {
        bySource[key] = Number(r.bySource?.[key]) || 0;
        salesBySource[key] = Number(r.salesBySource?.[key]) || 0;
      }
      const converted = Object.values(salesBySource).reduce((s, n) => s + n, 0);

      await db().carHistoricalStat.upsert({
        where: { organizationId_month: { organizationId: orgId, month } },
        create: {
          organizationId: orgId, month, bySource, salesBySource,
          hot: Number(r.hot) || 0, warm: Number(r.warm) || 0, cold: Number(r.cold) || 0,
          notInterested: Number(r.notInterested) || 0, testDrivesDone: Number(r.testDrivesDone) || 0,
          totalEnquiries: Number(r.totalEnquiries) || 0, lost: Number(r.lost) || 0, converted,
          notes: r.notes || undefined,
        },
        update: {
          bySource, salesBySource,
          hot: Number(r.hot) || 0, warm: Number(r.warm) || 0, cold: Number(r.cold) || 0,
          notInterested: Number(r.notInterested) || 0, testDrivesDone: Number(r.testDrivesDone) || 0,
          totalEnquiries: Number(r.totalEnquiries) || 0, lost: Number(r.lost) || 0, converted,
          notes: r.notes || undefined,
        },
      });
      created++;
    }

    bustCache(req.organizationId!, "/api/cars");
    ok(res, { created, skipped, errors });
  } catch (e) { serverError(res, e); }
}

export async function deleteHistoricalStat(req: OrgRequest, res: Response): Promise<void> {
  try {
    if (!(await assertCarsAdminTools(req, res))) return;
    const existing = await db().carHistoricalStat.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
    if (!existing) { notFound(res, "Historical stat not found"); return; }
    await db().carHistoricalStat.delete({ where: { id: existing.id } });
    bustCache(req.organizationId!, "/api/cars");
    ok(res, null, "Deleted");
  } catch (e) { serverError(res, e); }
}

export async function getCarsStats(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const cutoff30 = new Date(); cutoff30.setDate(cutoff30.getDate() + 30); cutoff30.setHours(23, 59, 59, 999);
    // Same enquiry-date filter as listCarLeads, so the tiles count exactly
    // the period the Buyer/Seller list is showing. Lead tiles only; the
    // vehicle counts below ignore it.
    const dateRange = createdAtRange(req.query.createdFrom, req.query.createdTo);
    if (dateRange === null) { badRequest(res, "Invalid date range"); return; }
    // "Not Contacted" buyer count — same windowed definition as listCarLeads'
    // notContacted filter (notContactedSince=<date>|"all" query param), so the
    // stat tile and the list it links to always agree on the exact same count.
    // An enquiry-date range replaces the default window, same as the list.
    const notContactedSinceResolved = dateRange ? undefined : resolveNotContactedSince(req.query.notContactedSince as string | undefined);
    // Both lookups the counts below need, fetched together (they used to be
    // awaited one after the other, each a separate DB round trip).
    // Lead tiles count the same leads the caller's list shows — a login held
    // to its own leads must not see org-wide totals.
    const [ownLeadsScope, notContactedBase] = await Promise.all([
      shreyaCarsOwnLeadsScope(req),
      notContactedWhere(orgId, notContactedSinceResolved),
    ]);
    const ownLeads = ownLeadsScope ?? {};
    // "All salespeople" filter (assignedToId), same as listCarLeads, so an
    // Owner picking one salesperson sees that person's tile counts. Spread
    // before ownLeads so a login held to its own leads can't widen it.
    const assignedToId = typeof req.query.assignedToId === "string" && req.query.assignedToId ? req.query.assignedToId : undefined;
    const leadScope = { ...(assignedToId ? { assignedToId } : {}), ...ownLeads, ...(dateRange ? { createdAt: dateRange } : {}) };

    // One grouped count each for leads and vehicles; every tile total is
    // summed from them. Was ten separate queries per page load — on a busy
    // org that alone tied up the connection pool (Shreya Cars #7 "slow").
    const [leadGroups, vehicleGroups, expiringSoonRows, notContactedBuyer] = await Promise.all([
      db().carLead.groupBy({ by: ["leadType", "status"], where: { organizationId: orgId, isDoNotCall: false, ...leadScope }, _count: true }),
      db().vehicle.groupBy({ by: ["status"], where: { organizationId: orgId, isDoNotCall: false }, _count: true }),
      // Counted directly in Postgres instead of pulling every vehicle (+ its
      // insurance history) into Node just to filter in JS — at real data
      // volumes (tens of thousands of vehicles) that findMany was the
      // single biggest memory allocation on this endpoint, and the reason
      // the service was hitting Render's memory limit and auto-restarting.
      // Same "latest policy per vehicle, not Do-Not-Call" shape as
      // listExpiringInsurance (see the comment there).
      prisma.$queryRaw<{ count: bigint }[]>`
        SELECT COUNT(*) as count FROM (
          SELECT "vehicleId", MAX("endDate") AS "endDate"
          FROM "VehicleInsurance"
          WHERE "organizationId" = ${orgId}
          GROUP BY "vehicleId"
        ) latest
        WHERE latest."endDate" <= ${cutoff30}
          AND NOT EXISTS (
            SELECT 1 FROM "Vehicle" d
            WHERE d."organizationId" = ${orgId} AND d."isDoNotCall" = true AND d.id = latest."vehicleId"
          )
      `,
      db().carLead.count({ where: { ...notContactedBase, ...leadScope } }),
      // Runs once per org (a COUNT query short-circuits every call after) —
      // this is what puts the full Custom Fields section on every Edit Lead
      // modal from the start, not only after a bulk import has ever run.
      ensureStandardCarCustomFields(orgId),
    ]);
    type Row = { leadType?: string; status: string; _count: number };
    const statusCounts = (rows: Row[]) => {
      const m = new Map<string, number>();
      for (const r of rows) m.set(r.status, (m.get(r.status) ?? 0) + r._count);
      return [...m].map(([status, _count]) => ({ status, _count }));
    };
    const sum = (rows: Row[]) => rows.reduce((n, r) => n + r._count, 0);
    const leadRows = leadGroups as unknown as Row[];
    const buyerRows = leadRows.filter(r => r.leadType === "BUYER");
    const sellerRows = leadRows.filter(r => r.leadType === "SELLER");
    const totalLeads = sum(leadRows), byStatus = statusCounts(leadRows);
    const buyerLeads = sum(buyerRows), byStatusBuyer = statusCounts(buyerRows);
    const sellerLeads = sum(sellerRows), byStatusSeller = statusCounts(sellerRows);
    const vRows = vehicleGroups as unknown as Row[];
    const totalVehicles = sum(vRows);
    const inStock = vRows.find(r => r.status === "IN_STOCK")?._count ?? 0;
    const sold = vRows.find(r => r.status === "SOLD")?._count ?? 0;

    const expiringSoon = Number(expiringSoonRows[0]?.count ?? 0);

    ok(res, {
      totalLeads, byStatus, totalVehicles, inStock, sold, expiringSoon,
      buyer: { total: buyerLeads, byStatus: byStatusBuyer, notContacted: notContactedBuyer, notContactedSince: notContactedSinceResolved?.toISOString() ?? null },
      seller: { total: sellerLeads, byStatus: byStatusSeller },
    });
  } catch (e) { serverError(res, e); }
}
