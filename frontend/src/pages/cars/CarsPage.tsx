import { useState, useEffect, useLayoutEffect, useCallback, useRef, useSyncExternalStore } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Plus, Search, X, Upload, Download, Phone, Mail, Car, ShieldAlert,
  AlertTriangle, CheckCircle, ArrowRight, Pencil, MoreVertical, FileText, Trash2, Clock, Tag, MessageCircle, ArrowLeftRight, FileSpreadsheet,
} from "lucide-react";
import api from "@/lib/api";
import { getApiError } from "@/lib/utils";
import DocumentsPanel from "@/components/DocumentsPanel";
import ConfirmDialog from "@/components/ConfirmDialog";
import { useAuthStore } from "@/stores/authStore";
import { isShreyaCarsOrg } from "@/lib/org";
import {
  VEHICLE_MAKES, modelsForMake, variantsForModel,
  FUEL_TYPES, TRANSMISSION_TYPES, INSURANCE_PROVIDERS, yearOptions,
} from "@/lib/vehicleCatalog";

const S = {
  inp: { background: "var(--bg-hover)", border: "1px solid var(--border-input)", borderRadius: 8, padding: "8px 12px", color: "var(--text-primary)", fontSize: 12, outline: "none" } as React.CSSProperties,
  btn: { background: "linear-gradient(135deg,#0ea5e9,#38bdf8)", border: "none", color: "#fff", padding: "8px 16px", borderRadius: 8, cursor: "pointer", fontWeight: 600, fontSize: 12, display: "flex", alignItems: "center", gap: 6 } as React.CSSProperties,
  ghost: { background: "var(--bg-hover)", border: "1px solid var(--border)", color: "var(--text-secondary)", padding: "7px 12px", borderRadius: 8, cursor: "pointer", fontSize: 12, display: "flex", alignItems: "center", gap: 5 } as React.CSSProperties,
  card: { background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, padding: 16 } as React.CSSProperties,
  label: { display: "block", fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase" as const, letterSpacing: "0.05em", marginBottom: 5 },
};

// Cars popups (Shreya Cars change list #11): a light backdrop so the page
// behind stays readable, and the window can be dragged aside by its title
// row (or any blank part of its frame) to see what's underneath. Plain DOM
// transform on the panel — React never sets `transform` on these panels, so
// a re-render doesn't snap it back. Mouse only; phones keep the fixed layout.
const MODAL_BACKDROP = "rgba(0,0,0,0.25)";
const DRAG_IGNORE = "button, a, input, select, textarea, label, [role=button], [contenteditable], [data-no-drag]";
function startModalDrag(e: React.MouseEvent<HTMLDivElement>) {
  if (e.button !== 0) return;
  const panel = e.currentTarget.firstElementChild as HTMLElement | null;
  const target = e.target as HTMLElement;
  if (!panel || !panel.contains(target) || target.closest(DRAG_IGNORE)) return;
  // A press on the panel's own scrollbar is a scroll, not a drag.
  if (target === panel && (e.nativeEvent.offsetX >= panel.clientWidth || e.nativeEvent.offsetY >= panel.clientHeight)) return;
  // The panel's own frame, or the direct child row that holds its title.
  let row: HTMLElement | null = target;
  while (row && row.parentElement !== panel) row = row.parentElement;
  if (target !== panel && !row?.querySelector("h3")) return;
  e.preventDefault();
  const [baseX, baseY] = [Number(panel.dataset.dx ?? 0), Number(panel.dataset.dy ?? 0)];
  const start = { x: e.clientX, y: e.clientY };
  const rect = panel.getBoundingClientRect();
  const move = (ev: MouseEvent) => {
    // Keep at least 80px of the panel (and its title row) on screen.
    const minX = baseX - (rect.right - 80), maxX = baseX + (window.innerWidth - rect.left - 80);
    const minY = baseY - rect.top, maxY = baseY + (window.innerHeight - rect.top - 60);
    const dx = Math.min(maxX, Math.max(minX, baseX + ev.clientX - start.x));
    const dy = Math.min(maxY, Math.max(minY, baseY + ev.clientY - start.y));
    panel.dataset.dx = String(dx);
    panel.dataset.dy = String(dy);
    panel.style.transform = `translate(${dx}px, ${dy}px)`;
  };
  const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); document.body.style.userSelect = ""; };
  document.body.style.userSelect = "none";
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
}
// A popup's error message, scrolled into view when it appears. Long forms
// (Add Lead) are scrolled to the Save button when it's pressed, so an error
// printed at the top used to go unseen — it looked like Save did nothing
// and the window "wouldn't close" (Shreya Cars #3).
function ErrBox({ msg }: { msg: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [msg]);
  return <div ref={ref} style={{ marginBottom: 12, padding: "8px 12px", background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.25)", borderRadius: 8, fontSize: 12, color: "#f87171", whiteSpace: "pre-line" }}>{msg}</div>;
}
// Move cursor on the title rows, so it's discoverable.
const MODAL_DRAG_CSS = `@media (pointer: fine) { .car-modal > div > div:has(> h3) { cursor: move; } }`;

const LEAD_STATUS: Record<string, { label: string; color: string; bg: string }> = {
  NEW:            { label: "New",            color: "#818cf8", bg: "#1e1b4b" },
  HOT:            { label: "Hot",            color: "#f87171", bg: "#450a0a" },
  WARM:           { label: "Warm",           color: "#fbbf24", bg: "#451a03" },
  URGENT:         { label: "Urgent",         color: "#fb923c", bg: "#431407" },
  COLD:           { label: "Cold",           color: "#60a5fa", bg: "#1e3a5f" },
  CONTACTED:      { label: "Contacted",      color: "#a78bfa", bg: "#2e1065" },
  NOT_INTERESTED: { label: "Not Interested", color: "#9ca3af", bg: "#374151" },
  CONVERTED:      { label: "Converted",      color: "#4ade80", bg: "#14532d" },
  LOST:           { label: "Lost",           color: "#6b7280", bg: "#1f2937" },
};
const LEAD_STATUSES = Object.keys(LEAD_STATUS);

// "Lead Stage" — the pipeline/funnel filter, separate from "Lead Rating"
// (LEAD_STATUS/status above) AND from the pre-existing "Lead Status" custom
// field (the free-text call-outcome field behind the Contacted/Not Contacted
// filter below) — named "Stage" specifically to avoid colliding with that
// unrelated, already-shipped feature. CNR sits apart from the forward funnel
// since it's a call-outcome flag that can be set at any stage, not a step in it.
const LEAD_STAGE: Record<string, { label: string; color: string; bg: string }> = {
  SEARCHING_CAR:       { label: "Search a Car",   color: "#818cf8", bg: "#1e1b4b" },
  DETAILS_SENT:        { label: "Details Sent",   color: "#60a5fa", bg: "#1e3a5f" },
  TEST_DRIVE_PLANNED:  { label: "TD Planned",     color: "#fbbf24", bg: "#451a03" },
  TEST_DRIVE_DONE:     { label: "TD Done",        color: "#fb923c", bg: "#431407" },
  IN_NEGOTIATION:      { label: "In Nego",        color: "#a78bfa", bg: "#2e1065" },
  BOOKED:               { label: "Booked",         color: "#4ade80", bg: "#14532d" },
  CNR:                  { label: "CNR",            color: "#f87171", bg: "#450a0a" },
  BUSY:                 { label: "Busy",           color: "#f472b6", bg: "#500724" },
  PRODUCT_NOT_FOUND:    { label: "Product Not Found", color: "#9ca3af", bg: "#374151" },
  // Seller-only pipeline (CNR above is shared with Buyer as the common
  // "couldn't reach them" call outcome).
  ENQUIRY:              { label: "Enquiry",       color: "#818cf8", bg: "#1e1b4b" },
  VALUATION:            { label: "Valuation",     color: "#60a5fa", bg: "#1e3a5f" },
  INSPECTION:           { label: "Inspection",    color: "#fbbf24", bg: "#451a03" },
  OFFER_MADE:           { label: "Offer Made",    color: "#fb923c", bg: "#431407" },
  DOCUMENTATION:        { label: "Documentation", color: "#a78bfa", bg: "#2e1065" },
  ACQUIRED:             { label: "Acquired",      color: "#4ade80", bg: "#14532d" },
};
// Pickable (non-legacy) stage lists per lead type — BUSY/PRODUCT_NOT_FOUND
// stay in LEAD_STAGE only so an existing lead on one of those still renders
// its badge correctly, same as before; CNR is offered on both.
const BUYER_LEAD_STAGES = ["SEARCHING_CAR", "DETAILS_SENT", "TEST_DRIVE_PLANNED", "TEST_DRIVE_DONE", "IN_NEGOTIATION", "BOOKED", "CNR"];
const SELLER_LEAD_STAGES = ["ENQUIRY", "VALUATION", "INSPECTION", "OFFER_MADE", "DOCUMENTATION", "ACQUIRED", "CNR"];

// Matches the client's own tracking sheet — RS, DS and CTE are their exact
// shorthand (not spelled out further since even they use them as-is).
const SOURCES: Record<string, string> = {
  WALK_IN: "Walk-in", PHONE: "Phone", WEBSITE: "Website",
  INSTAGRAM: "Instagram", META_ADS: "Meta Ads", SEO: "SEO (Organic)",
  REFERRAL: "Referral", RS: "RS", DS: "DS", CTE: "CTE (CarTrade)", OLX: "OLX", CAR_DEKHO: "Car Dekho", OTHER: "Other",
};
// Specify Source and the Assign To quick-add box are both free-typed names
// (a source label, a person's name) — letters and spaces only, sanitized as
// the user types rather than rejected after the fact.
const sanitizeAlpha = (s: string) => s.replace(/[^A-Za-z ]/g, "");
// Phone fields across the Cars module — digits only, capped at 10 as the
// user types rather than rejected after the fact.
const sanitizeDigits10 = (s: string) => s.replace(/\D/g, "").slice(0, 10);

// Buyer/seller intake-form dropdown catalogs added for the two-filter +
// expanded-fields request.
const REGISTRATION_PREFS: Record<string, string> = { LOCAL: "Local Registration", ANY: "Any Registration" };
const PURCHASE_PLANS: Record<string, string> = { IMMEDIATE: "Immediate", WITHIN_A_WEEK: "In a Week", WITHIN_A_MONTH: "In a Month", ASAP: "ASAP" };
const PAYMENT_PREFS: Record<string, string> = { CASH: "Cash", LOAN: "Finance" };
const SELLER_INSURANCE_TYPES: Record<string, string> = { THIRD_PARTY: "Third Party", COMPREHENSIVE: "Comprehensive", ZERO_DEP: "0 Dep" };
const SHOWROOM_HISTORY_OPTS: Record<string, string> = { YES: "Yes", NO: "No", PARTIAL: "Partial" };
const HYPOTHECATION_OPTS: Record<string, string> = { YES: "Yes", CLOSED: "Closed", NO: "No" };

// Restricted dropdowns for the Lead edit form's "Car Details" block — a
// short, fixed list per the client's ask, deliberately narrower than the
// full VEHICLE_CATALOG fuel/transmission lists used by the actual Vehicle
// inventory forms (AddVehicleModal etc.), which still need the broader set.
const LEAD_FUEL_TYPES = ["Petrol", "Diesel", "EV", "Hybrid", "CNG"] as const;
// "ANY" = customer has no preference. Uppercase like the rest because the
// backend stores this field via up(), so a saved lead reopens on the same option.
const LEAD_TRANSMISSION_TYPES = ["AT", "MT", "IMT", "ANY"] as const;

// Plain fixed-list select that still shows a legacy value saved before this
// list existed (e.g. "Manual" from the old broader catalog) instead of
// silently blanking it — but never offers it going forward.
function FixedSelect({ value, onChange, options, placeholder = "Select…" }: {
  value: string; onChange: (v: string) => void; options: readonly string[]; placeholder?: string;
}) {
  const shownOptions = value && !options.includes(value as any) ? [value, ...options] : options;
  return (
    <select style={{ ...S.inp, width: "100%" }} value={value} onChange={e => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {shownOptions.map(o => <option key={o} value={o}>{o}</option>)}
    </select>
  );
}

const VEHICLE_STATUS: Record<string, { label: string; color: string; bg: string }> = {
  IN_STOCK: { label: "In Stock", color: "#818cf8", bg: "#1e1b4b" },
  RESERVED: { label: "Reserved", color: "#fbbf24", bg: "#451a03" },
  SOLD:     { label: "Sold",     color: "#4ade80", bg: "#14532d" },
};
const INSURANCE_TYPES = ["THIRD_PARTY", "COMPREHENSIVE", "ZERO_DEP"];

interface CarLead {
  id: string; leadType?: string; name: string; phone?: string; email?: string;
  interestedMake?: string; interestedModel?: string; budgetMin?: number; budgetMax?: number;
  additionalInterestedVehicles?: { make: string; model: string }[];
  hasExchangeVehicle?: boolean; tradeInVehicle?: string; source: string; sourceOther?: string; status: string; notes?: string;
  leadStage?: string;
  isDoNotCall?: boolean; testDriveDone?: boolean; bookingDone?: boolean; lastContactedAt?: string;
  assignedToId?: string; assignedToLabel?: string; assignedTo?: { name: string } | null;
  nextFollowUpDate?: string; convertedVehicleId?: string; createdAt: string;
  // Shared buyer/seller
  location?: string;
  // Buyer-only intake fields
  preferredYearFrom?: number; preferredYearTo?: number;
  fuelPreferences?: string[]; transmissionPreferences?: string[];
  colorPreference?: string; registrationPref?: string;
  purchasePlan?: string; paymentPreference?: string; budgetRangeText?: string;
  // Seller-only intake fields
  variant?: string; fuelType?: string; transmission?: string;
  mfgYear?: string; mfgMonth?: number; regYear?: number; regMonth?: number;
  sellerInsuranceType?: string; insuranceValidTill?: string; kms?: number;
  showroomHistory?: string; hypothecationStatus?: string; refurbNotes?: string;
  // Buyer-only: deal terms + delivery checklist, present once saved
  booking?: CarBooking | null;
  delivery?: CarDelivery | null;
  // Same customer's lead in the other section (Buyer ↔ Seller), matched by
  // phone number server-side — only the ones this login can open.
  linkedLeads?: { id: string; leadType: string; name: string; car: string }[];
}
// GET /cars/leads/phone-matches — existing leads with the number being typed.
interface PhoneMatch { id: string; leadType: string; name: string; car: string; assignedTo: string | null }
// Contact details carried over when the same customer is added to the other section.
type LeadSeed = {
  name?: string; phone?: string; email?: string; location?: string; source?: string; sourceOther?: string;
  interestedMake?: string; interestedModel?: string; assignedToId?: string; assignedToLabel?: string;
};

// The card badge for a customer who is also in the other section — click to
// open that lead.
function LinkedLeadChips({ lead, onOpen }: { lead: CarLead; onOpen: (id: string) => void }) {
  if (!lead.linkedLeads?.length) return null;
  return (
    <div className="flex flex-wrap gap-1" style={{ marginBottom: 10 }}>
      {lead.linkedLeads.map(o => (
        <button key={o.id} onClick={e => { e.stopPropagation(); onOpen(o.id); }}
          title={`Open ${o.name}'s ${o.leadType === "SELLER" ? "Seller" : "Buyer"} lead`}
          style={{ background: "#2e1065", color: "#c4b5fd", border: "none", padding: "2px 8px", borderRadius: 5, cursor: "pointer", fontSize: 10, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 4 }}>
          <ArrowLeftRight size={10} /> Also {o.leadType === "SELLER" ? "selling" : "buying"}{o.car ? `: ${tidyCase(o.car)}` : " a car"}
        </button>
      ))}
    </div>
  );
}
interface CarBooking {
  id: string; carPrice?: number; commission?: number; paymentType?: string;
  rtoCharge?: number; warranty?: string; extraWork?: string;
  rsaIncluded?: boolean; rsaAmount?: number; finalPrice?: number; deliveryDate?: string;
  termsAndConditions?: string; insuranceIncluded?: boolean; notes?: string;
}
interface CarDelivery {
  id: string; checkedOut?: boolean; checkedOutAt?: string;
  documentsAdded?: boolean; documentsAddedAt?: string;
  deliveryNoteAdded?: boolean; deliveryDone?: boolean; deliveryDoneAt?: string; notes?: string;
}
interface Insurance {
  id: string; provider: string; policyNumber?: string; type: string;
  startDate: string; endDate: string; premium?: number;
  idv?: number; odAmount?: number; ncb?: number; paymentMode?: string; sharing?: string;
  source?: string; renewedBy?: string;
  notes?: string;
  nextFollowUpDate?: string;
  convertedFromCarLead?: boolean;
  vehicle?: { id: string; make?: string; model?: string; registrationNo?: string; ownerName?: string; ownerPhone?: string; sellerName?: string; sellerPhone?: string; assignedToId?: string; assignedToLabel?: string };
}
interface Vehicle {
  id: string; make: string; model: string; variant?: string; year?: number;
  registrationNo?: string; chassisNo?: string; engineNo?: string; color?: string; odometer?: number;
  fuelType?: string; transmission?: string; purchasePrice?: number; salePrice?: number; status: string;
  sellerName?: string; sellerPhone?: string; sellerEmail?: string; purchasedAt?: string;
  registrationDate?: string;
  ownerName?: string; ownerPhone?: string; ownerEmail?: string; ownerAddress?: string; soldAt?: string;
  warrantyMonths?: number; warrantyEndDate?: string;
  assignedToId?: string; assignedToLabel?: string; notes?: string; isDoNotCall?: boolean;
  // Is this customer new to the dealership, or have they bought/sold with
  // us before (and if so, as a Buyer or Seller)?
  customerType?: "NEW" | "PRE_EXISTING"; preExistingType?: "BUYER" | "SELLER";
  // Post-sale handoff checklist ("becomes a customer" — buyer flow)
  docSentToRto?: boolean; docSentToRtoAt?: string; docDelayChecklistNote?: string;
  addedToInsuranceGateway?: boolean; addedToInsuranceGatewayAt?: string;
  insurances: Insurance[];
  // Present only when this Vehicle was created by converting a CarLead —
  // leadType tells the UI whether it came from a Buyer or a Seller lead.
  // Absent (undefined/null) means it was added directly via Add Vehicle.
  sourceLead?: { leadType: string } | null;
}
interface Employee { id: string; name: string; }

// Follow-ups tab: one shared shape for the three sections it merges
// (Buyer leads, Seller leads, Vehicles & Insurance) so the section/date
// filters and the grouping-by-due-date logic don't need to know which
// section a given item came from — only `section` and `nextFollowUpDate`.
type FollowUpSection = "BUYER" | "SELLER" | "VEHICLE_INSURANCE";
type FollowUpItem =
  | { kind: "lead"; id: string; section: "BUYER" | "SELLER"; nextFollowUpDate?: string; lead: CarLead }
  | { kind: "insurance"; id: string; section: "VEHICLE_INSURANCE"; nextFollowUpDate?: string; policy: Insurance };
const FOLLOWUP_SECTION_LABEL: Record<FollowUpSection, string> = {
  BUYER: "Buyer", SELLER: "Seller", VEHICLE_INSURANCE: "Vehicles & Insurance",
};
const FOLLOWUP_SECTION_BADGE: Record<FollowUpSection, { color: string; bg: string }> = {
  BUYER: { color: "#818cf8", bg: "#1e1b4b" },
  SELLER: { color: "#fb923c", bg: "#431407" },
  VEHICLE_INSURANCE: { color: "#2dd4bf", bg: "#042f2e" },
};

// ── Insurance due-date helper (red within 30 days or already expired) ──
function insuranceBadge(insurance?: Insurance): { text: string; color: string; bg: string } | null {
  if (!insurance) return { text: "No policy on file", color: "var(--text-ghost)", bg: "var(--bg-hover)" };
  const end = new Date(insurance.endDate);
  const days = Math.ceil((end.getTime() - Date.now()) / 86400000);
  if (days < 0) return { text: `Expired ${Math.abs(days)}d ago`, color: "#f87171", bg: "#450a0a" };
  if (days <= 30) return { text: `Expires in ${days}d`, color: "#f87171", bg: "#450a0a" };
  if (days <= 60) return { text: `Expires in ${days}d`, color: "#fbbf24", bg: "#451a03" };
  return { text: `Valid till ${end.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`, color: "#4ade80", bg: "#14532d" };
}

// Visible marker for where a Vehicle/Insurance record actually came from —
// driven by customerType/preExistingType (the same fields the Add/Edit
// Vehicle form's New/Pre-existing toggle sets, and the row menu's "Mark as
// Buyer/Seller/New" quick actions update), not sourceLead — almost nothing
// in this org's data is a real lead conversion, so that relation was always
// empty and the badge never showed.
function leadOriginBadge(vehicle?: Vehicle | null): { text: string; color: string; bg: string } | null {
  if (vehicle?.preExistingType === "BUYER") return { text: "BUYER", color: "#818cf8", bg: "#1e1b4b" };
  if (vehicle?.preExistingType === "SELLER") return { text: "SELLER", color: "#fb923c", bg: "#431407" };
  return { text: "NEW", color: "#94a3b8", bg: "#1e293b" };
}

// ── Warranty due-date helper (same red/amber/green convention as insurance) ──
function warrantyBadge(vehicle: Vehicle): { text: string; color: string } | null {
  if (!vehicle.warrantyEndDate) return null;
  const end = new Date(vehicle.warrantyEndDate);
  const days = Math.ceil((end.getTime() - Date.now()) / 86400000);
  if (days < 0) return { text: `Expired ${Math.abs(days)}d ago`, color: "#f87171" };
  if (days <= 30) return { text: `Expires in ${days}d`, color: "#f87171" };
  if (days <= 60) return { text: `Expires in ${days}d`, color: "#fbbf24" };
  return { text: `Valid till ${end.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`, color: "#4ade80" };
}

// ── Follow-up due-date helper (mirrors TodaysFollowUps.tsx's dueLabel) ──
function dueLabel(dateStr?: string): { text: string; color: string; group: "overdue" | "today" | "upcoming" } {
  if (!dateStr) return { text: "", color: "var(--text-ghost)", group: "upcoming" };
  const due = new Date(dateStr);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.floor((startOfToday.getTime() - new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime()) / 86400000);
  if (days > 0) return { text: `${days}d overdue`, color: "#f87171", group: "overdue" };
  if (days === 0) return { text: "Due today", color: "#fbbf24", group: "today" };
  return { text: due.toLocaleDateString("en-IN", { day: "numeric", month: "short" }), color: "var(--text-ghost)", group: "upcoming" };
}

// ═══════════════════════════════════════════════════════════════
// Reusable catalog dropdowns — every list here (makes, insurance providers,
// fuel/transmission types, model/variant per make) is a curated but
// necessarily incomplete reference set, so every one of these always offers
// an "Other (type manually)" escape hatch. Fully controlled: picking Other
// stores the OTHER sentinel until real text is typed, so the parent never
// needs its own "is this custom?" state.
// ═══════════════════════════════════════════════════════════════
const CATALOG_OTHER = "__OTHER__";

// Next Follow-up quick picks (Shreya Cars #9).
const FOLLOW_UP_QUICK: [string, number][] = [["Today", 0], ["Tomorrow", 1], ["In 3 days", 3], ["In a week", 7]];
function ymdInDays(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return localYmd(d);
}

function CatalogSelect({ value, onChange, options, placeholder = "Select…", disabled, onCustomAdded }: {
  value: string; onChange: (v: string) => void; options: readonly string[]; placeholder?: string; disabled?: boolean;
  // A typed (not listed) value, once the box is left — to remember it for next time.
  onCustomAdded?: (v: string) => void;
}) {
  // Saved values are in capitals ("HYUNDAI"): match the list ignoring case.
  const match = value && value !== CATALOG_OTHER ? options.find(o => o.toLowerCase() === value.toLowerCase()) : undefined;
  const isCustom = value === CATALOG_OTHER || (value !== "" && !match);
  if (isCustom) {
    return (
      <div className="flex gap-1">
        <input style={{ ...S.inp, width: "100%" }} placeholder="Type manually…" autoFocus={value === CATALOG_OTHER}
          value={value === CATALOG_OTHER ? "" : value} onChange={e => onChange(e.target.value)}
          onBlur={() => {
            // Never save the "Other" placeholder itself as a make/model.
            if (value === CATALOG_OTHER) onChange("");
            else if (value.trim()) onCustomAdded?.(value.trim());
          }} />
        <button type="button" onClick={() => onChange("")} title="Back to list"
          style={{ ...S.ghost, padding: "0 9px", fontSize: 13 }}>↩</button>
      </div>
    );
  }
  return (
    <select style={{ ...S.inp, width: "100%" }} disabled={disabled} value={match ?? value}
      onChange={e => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {options.map(o => <option key={o} value={o}>{o}</option>)}
      <option value={CATALOG_OTHER}>Other (type manually)</option>
    </select>
  );
}

// Multi-select checkbox dropdown — e.g. a vehicle that runs on Petrol + CNG,
// or a listing that supports both Manual and Automatic. Stored as a plain
// comma-joined string (no schema change needed on either fuelType or
// transmission, both already free-text columns), parsed back into a list of
// checkboxes on render. Always includes a free-text "Other" add so an
// uncatalogued fuel/transmission type isn't blocked either.
function MultiCatalogSelect({ value, onChange, options, placeholder = "Select…", onCustomAdded }: {
  value: string; onChange: (v: string) => void; options: readonly string[]; placeholder?: string;
  // Called with a typed (not listed) entry once it's added — to remember it.
  onCustomAdded?: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [customText, setCustomText] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const selected = value ? value.split(",").map(s => s.trim()).filter(Boolean) : [];
  // Saved values are in capitals ("MARUTI SUZUKI"): compare ignoring case, so
  // a saved make ticks its list entry instead of showing up twice.
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const has = (list: readonly string[], v: string) => list.some(x => same(x, v));

  // Typed text in "Other…" used to be dropped unless Add / Enter was pressed
  // (Shreya Cars #12: "make/model/variant added manually is not saved").
  // Now it's added when the box is left or the list closes, whichever comes
  // first. A ref keeps the outside-click handler on the latest values.
  const latest = useRef({ customText, selected, onChange, onCustomAdded, options });
  useLayoutEffect(() => { latest.current = { customText, selected, onChange, onCustomAdded, options }; });
  // explicit = Add button / Enter. Otherwise (box left, list closed) the text
  // might just be a search ("eti" while looking for ETIOS): it's then only
  // added if nothing in the list contains it.
  function addCustom(explicit = false) {
    const { customText: raw, selected: sel, onChange: change, onCustomAdded: added, options: opts } = latest.current;
    // The field is a comma-separated list, so "Dezire, Vento" is two names.
    let next = sel;
    const searches: string[] = [];
    for (const t of raw.split(",").map(x => x.trim()).filter(Boolean)) {
      if (has(next, t)) continue;
      if (!explicit && !opts.some(o => same(o, t)) && opts.some(o => o.toLowerCase().includes(t.toLowerCase()))) { searches.push(t); continue; }
      // Already in the list (built-in or saved by the team): pick that one,
      // nothing new to remember.
      const listed = opts.find(o => same(o, t));
      next = [...next, listed ?? t];
      if (!listed) added?.(t);
    }
    // A search is left in the box (still there when the list is reopened).
    latest.current.customText = searches.join(", ");
    setCustomText(searches.join(", "));
    if (next !== sel) change(next.join(", "));
  }

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) { addCustom(); setOpen(false); }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- addCustom only reads `latest`
  }, [open]);

  function toggle(opt: string) {
    const next = has(selected, opt) ? selected.filter(s => !same(s, opt)) : [...selected, opt];
    onChange(next.join(", "));
    // Picked from a search: show the whole list again.
    if (customText) { latest.current.customText = ""; setCustomText(""); }
  }

  return (
    <div ref={containerRef} style={{ position: "relative" }}>
      <button type="button" onClick={() => { if (open) addCustom(); setOpen(o => !o); }}
        style={{ ...S.inp, width: "100%", textAlign: "left", display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer", gap: 6 }}>
        <span style={{ color: selected.length ? "var(--text-primary)" : "var(--text-ghost)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {selected.length ? selected.join(", ") : placeholder}
        </span>
        <span style={{ fontSize: 9, color: "var(--text-ghost)", flexShrink: 0 }}>▾</span>
      </button>
      {open && (
        <div style={{
          position: "absolute", top: "100%", left: 0, right: 0, marginTop: 4, zIndex: 30,
          background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 8,
          padding: 6, boxShadow: "0 8px 24px rgba(0,0,0,0.25)", maxHeight: 260, overflowY: "auto",
        }}>
          {/* Search first: typing a name that's already saved shows it right
              away to tick, instead of it being typed (and added) again. A
              name that isn't there is added with Add / Enter and remembered. */}
          <div style={{ display: "flex", gap: 4, position: "sticky", top: -6, background: "var(--bg-card)", padding: "0 0 6px", marginBottom: 2, borderBottom: "1px solid var(--border)", zIndex: 1 }}>
            <input value={customText} onChange={e => setCustomText(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addCustom(true); } }}
              onBlur={() => addCustom()}
              placeholder="Search or add new…" style={{ ...S.inp, flex: 1, fontSize: 11, padding: "5px 8px" }} />
            {/* onMouseDown: keep focus in the box, so its blur doesn't run first. */}
            <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => addCustom(true)} style={{ ...S.ghost, padding: "0 8px", fontSize: 11 }}>Add</button>
          </div>
          {(() => {
            const q = customText.trim().toLowerCase();
            const shown = (list: readonly string[]) => (q ? list.filter(o => o.toLowerCase().includes(q)) : list);
            const listed = shown(options);
            const customs = shown(selected.filter(sv => !has(options, sv)));
            const exact = q && [...options, ...selected].some(o => o.toLowerCase() === q);
            return (
              <>
                {listed.map(o => (
                  <label key={o} style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 6px", fontSize: 12, color: "var(--text-secondary)", cursor: "pointer", borderRadius: 5 }}>
                    <input type="checkbox" checked={has(selected, o)} onChange={() => toggle(o)} />
                    {o}
                  </label>
                ))}
                {customs.map(custom => (
                  <label key={custom} style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 6px", fontSize: 12, color: "var(--text-secondary)", cursor: "pointer", borderRadius: 5 }}>
                    <input type="checkbox" checked onChange={() => toggle(custom)} />
                    {custom} <span style={{ color: "var(--text-ghost)", fontSize: 10 }}>(custom)</span>
                  </label>
                ))}
                {q && !exact && (
                  <div style={{ padding: "6px", fontSize: 11, color: "var(--text-ghost)" }}>
                    {listed.length + customs.length ? "Not the one? " : "Not in the list yet. "}
                    Press <b>Add</b> to save “{customText.trim()}”, it will be in this list next time.
                  </div>
                )}
              </>
            );
          })()}
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// The org's own makes / models / variants / fuel types / transmissions /
// insurers — anything typed in by hand is remembered
// (Organization.carsCustomCatalog) and offered in the lists from then on, for
// everyone in the org (Shreya Cars #12). Shared by every form on the page and
// re-read when a form opens (at most every 30 s), so a name a colleague just
// added shows up without reloading the page.
// ═══════════════════════════════════════════════════════════════
type CustomKind = "make" | "model" | "variant" | "fuel" | "transmission" | "insurer";
type CustomCatalog = {
  makes: string[]; models: Record<string, string[]>; variants: Record<string, string[]>;
  fuels: string[]; transmissions: string[]; insurers: string[];
};
const EMPTY_CATALOG: CustomCatalog = { makes: [], models: {}, variants: {}, fuels: [], transmissions: [], insurers: [] };
const ANY_PARENT = "*";
const CATALOG_REFRESH_MS = 30_000;
const customCatalogStore = {
  orgId: "" as string, data: EMPTY_CATALOG, loading: null as Promise<void> | null, loadedAt: 0,
  listeners: new Set<() => void>(),
  set(c: CustomCatalog) { this.data = c; this.listeners.forEach(l => l()); },
  subscribe(l: () => void) { customCatalogStore.listeners.add(l); return () => { customCatalogStore.listeners.delete(l); }; },
  snapshot() { return customCatalogStore.data; },
};
function useCustomCatalog(): CustomCatalog {
  const orgId = useAuthStore(st => st.activeOrg?.id ?? "");
  const data = useSyncExternalStore(customCatalogStore.subscribe, customCatalogStore.snapshot);
  useEffect(() => {
    const store = customCatalogStore;
    if (store.orgId !== orgId) { store.orgId = orgId; store.loading = null; store.loadedAt = 0; store.set(EMPTY_CATALOG); }
    if (!store.loading || Date.now() - store.loadedAt > CATALOG_REFRESH_MS) {
      store.loadedAt = Date.now();
      store.loading = api.get("/cars/custom-catalog")
        .then(r => { if (store.orgId === orgId) store.set({ ...EMPTY_CATALOG, ...(r.data.data ?? {}) }); })
        .catch(() => { store.loading = null; store.loadedAt = 0; });
    }
  }, [orgId]);
  return customCatalogStore.orgId === orgId ? data : EMPTY_CATALOG;
}
function rememberCustom(kind: CustomKind, value: string, parent?: string) {
  const v = value.trim();
  if (!v || v === CATALOG_OTHER) return;
  api.post("/cars/custom-catalog", { kind, value: v, ...(parent ? { parent } : {}) })
    .then(r => { customCatalogStore.loadedAt = Date.now(); customCatalogStore.set({ ...EMPTY_CATALOG, ...(r.data.data ?? {}) }); })
    .catch(() => {});
}
// One saved entry may hold several names ("DEZIRE,VENTO,RAPID" from before
// names were split on save): offer each one on its own.
const splitNames = (list: readonly string[]) => list.flatMap(e => e.split(",")).map(e => e.trim()).filter(Boolean);
// Built-in list + the org's own entries (A–Z), without case-only duplicates.
function mergeOptions(base: readonly string[], extra: readonly string[]): string[] {
  const out = [...base];
  const added = splitNames(extra).sort((a, b) => a.localeCompare(b));
  for (const e of added) if (!out.some(o => o.toLowerCase() === e.toLowerCase())) out.push(e);
  return out;
}
// Saved models for the chosen make(s), plus ones saved without a make. With
// no make chosen yet, every saved model is offered: the list used to be empty
// then, so salespeople typed the same model again every time.
const customModelsFor = (c: CustomCatalog, makes: string[]) => makes.length
  ? [...makes.flatMap(m => c.models[m.toUpperCase()] ?? []), ...(c.models[ANY_PARENT] ?? [])]
  : Object.values(c.models).flat();
const customVariantsFor = (c: CustomCatalog, models: string[]) => models.length
  ? [...models.flatMap(m => c.variants[m.toUpperCase()] ?? []), ...(c.variants[ANY_PARENT] ?? [])]
  : Object.values(c.variants).flat();
// A typed model is filed under its make when exactly one is picked.
const singleParent = (list: string[]) => (list.length === 1 ? list[0] : undefined);

// Fuel type / transmission multi-selects: the built-in list plus whatever the
// team has added, and anything new typed here is remembered for next time.
function RememberingMultiSelect({ kind, base, value, onChange, placeholder }: {
  kind: "fuel" | "transmission"; base: readonly string[];
  value: string; onChange: (v: string) => void; placeholder?: string;
}) {
  const custom = useCustomCatalog();
  const options = mergeOptions(base, kind === "fuel" ? custom.fuels : custom.transmissions);
  return <MultiCatalogSelect value={value} onChange={onChange} options={options} placeholder={placeholder}
    onCustomAdded={v => rememberCustom(kind, v)} />;
}

// Cascading Make -> Model -> Variant. Changing Make clears Model+Variant;
// changing Model clears Variant — never leaves a stale combination selected.
function MakeModelVariantFields({ make, model, variant, required = true, onChange }: {
  make: string; model: string; variant: string; required?: boolean;
  onChange: (next: { make: string; model: string; variant: string }) => void;
}) {
  const custom = useCustomCatalog();
  const makes = mergeOptions(VEHICLE_MAKES, custom.makes);
  const models = mergeOptions(modelsForMake(make), customModelsFor(custom, make ? [make] : []));
  const variants = mergeOptions(variantsForModel(make, model), customVariantsFor(custom, model ? [model] : []));
  return (
    <>
      <div>
        <label style={S.label}>Make{required && " *"}</label>
        <CatalogSelect value={make} options={makes} placeholder="Select make…"
          onChange={v => onChange({ make: v, model: "", variant: "" })}
          onCustomAdded={v => rememberCustom("make", v)} />
      </div>
      <div>
        <label style={S.label}>Model{required && " *"}</label>
        {models.length > 0 ? (
          <CatalogSelect value={model} options={models} placeholder="Select model…"
            onChange={v => onChange({ make, model: v, variant: "" })}
            onCustomAdded={v => rememberCustom("model", v, make || undefined)} />
        ) : (
          <input style={{ ...S.inp, width: "100%" }} placeholder="Type model…" value={model}
            onChange={e => onChange({ make, model: e.target.value, variant: "" })}
            onBlur={() => rememberCustom("model", model, make || undefined)} />
        )}
      </div>
      <div>
        <label style={S.label}>Variant</label>
        {variants.length > 0 ? (
          <CatalogSelect value={variant} options={variants} placeholder="Select variant…"
            onChange={v => onChange({ make, model, variant: v })}
            onCustomAdded={v => rememberCustom("variant", v, model || undefined)} />
        ) : (
          <input style={{ ...S.inp, width: "100%" }} placeholder="Type variant…" value={variant}
            onChange={e => onChange({ make, model, variant: e.target.value })}
            onBlur={() => rememberCustom("variant", variant, model || undefined)} />
        )}
      </div>
    </>
  );
}

function YearSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <select style={{ ...S.inp, width: "100%" }} value={value} onChange={e => onChange(e.target.value)}>
      <option value="">Select year…</option>
      {yearOptions().map(y => <option key={y} value={y}>{y}</option>)}
    </select>
  );
}

// Shared insurance sub-form — identical field set used by the standalone
// InsuranceModal, the Convert-to-Sale flow, and Mark-as-Sold's inline
// insurance section, so a fix/change to one of them (like the provider
// dropdown) doesn't need to be repeated three times and drift out of sync.
interface InsuranceFormState {
  provider: string; policyNumber: string; type: string;
  startDate: string; endDate: string; premium: string;
  odAmount: string; sharing: string; source: string; renewedBy: string;
  nextFollowUpDate: string;
}
function InsuranceFields({ value, onChange }: { value: InsuranceFormState; onChange: (v: InsuranceFormState) => void }) {
  const custom = useCustomCatalog();
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
      <div className="col-span-2 sm:col-span-1">
        <label style={S.label}>Provider *</label>
        <CatalogSelect value={value.provider} options={mergeOptions(INSURANCE_PROVIDERS, custom.insurers)} placeholder="Select provider…"
          onChange={v => onChange({ ...value, provider: v })} onCustomAdded={v => rememberCustom("insurer", v)} />
      </div>
      <div><label style={S.label}>Policy No.</label><input style={{ ...S.inp, width: "100%" }} value={value.policyNumber} onChange={e => onChange({ ...value, policyNumber: e.target.value })} /></div>
      <div>
        <label style={S.label}>Type</label>
        <select style={{ ...S.inp, width: "100%" }} value={value.type} onChange={e => onChange({ ...value, type: e.target.value })}>
          {INSURANCE_TYPES.map(t => <option key={t} value={t}>{t.replace(/_/g, " ")}</option>)}
        </select>
      </div>
      <div><label style={S.label}>Start Date</label><input type="date" style={{ ...S.inp, width: "100%" }} value={value.startDate} onChange={e => onChange({ ...value, startDate: e.target.value })} /></div>
      <div><label style={S.label}>End Date *</label><input type="date" style={{ ...S.inp, width: "100%" }} value={value.endDate} onChange={e => onChange({ ...value, endDate: e.target.value })} /></div>
      <div><label style={S.label}>Premium (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={value.premium} onChange={e => onChange({ ...value, premium: e.target.value })} /></div>
      <div><label style={S.label}>OD Amount (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={value.odAmount} onChange={e => onChange({ ...value, odAmount: e.target.value })} /></div>
      <div><label style={S.label}>Sharing</label><input style={{ ...S.inp, width: "100%" }} placeholder="e.g. co-owner split" value={value.sharing} onChange={e => onChange({ ...value, sharing: e.target.value })} /></div>
      <div><label style={S.label}>Source</label><input style={{ ...S.inp, width: "100%" }} placeholder="e.g. Agent, Direct, Referral" value={value.source} onChange={e => onChange({ ...value, source: e.target.value })} /></div>
      <div><label style={S.label}>Renewed By</label><input style={{ ...S.inp, width: "100%" }} placeholder="Staff name" value={value.renewedBy} onChange={e => onChange({ ...value, renewedBy: e.target.value })} /></div>
      <div><label style={S.label}>Next Follow-up Date</label><input type="date" style={{ ...S.inp, width: "100%" }} value={value.nextFollowUpDate} onChange={e => onChange({ ...value, nextFollowUpDate: e.target.value })} /></div>
    </div>
  );
}

type AssigneeLoadState = "loading" | "ready" | "error";

// Both lists behind the Assign To dropdown. Failures are reported, not
// swallowed: a failed load used to leave the dropdown showing only
// "Unassigned" with no sign anything had gone wrong. Partial results are
// kept, so one failing list doesn't hide the other.
async function fetchAssigneeOptions(): Promise<{ employees: Employee[] | null; labels: string[] | null; failed: boolean }> {
  const [dir, lab] = await Promise.allSettled([api.get("/organizations/current/directory"), api.get("/cars/assignee-labels")]);
  return {
    employees: dir.status === "fulfilled" ? (dir.value.data.data ?? []) : null,
    labels: lab.status === "fulfilled" ? (lab.value.data.data ?? []) : null,
    failed: dir.status === "rejected" || lab.status === "rejected",
  };
}

// Loads both lists into a form's state (initial load and the Retry link).
// Module-level, so effects can call it without listing it as a dependency.
function loadAssigneeOptions(set: { employees: (e: Employee[]) => void; labels: (l: string[]) => void; state: (s: AssigneeLoadState) => void }): void {
  fetchAssigneeOptions().then((r) => {
    if (r.employees) set.employees(r.employees);
    if (r.labels) set.labels(r.labels);
    set.state(r.failed ? "error" : "ready");
  });
}

// "Assign To" / "Handled By" — a real Employee (assignedToId) or a quick-add
// cosmetic name (assignedToLabel) kept on the org itself, see
// Organization.carsAssigneeLabels. The two are mutually exclusive, so this
// renders as one dropdown with a small "+ Add name" escape hatch below it
// rather than two separate controls.
//
// `loadState` is optional (AddVehicleModal gets its list from the parent):
// when given, a failed load says so with a Retry instead of silently leaving
// only "Unassigned", and a genuinely empty list says where salespeople come from.
function AssignToSelect({ assignedToId, assignedToLabel, employees, labels, onChange, onAddLabel, loadState, onRetry }: {
  assignedToId?: string; assignedToLabel?: string; employees: Employee[]; labels: string[];
  onChange: (next: { assignedToId?: string; assignedToLabel?: string }) => void;
  onAddLabel: (name: string) => Promise<void>;
  loadState?: AssigneeLoadState; onRetry?: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const value = assignedToLabel ? `label:${assignedToLabel}` : assignedToId ? `emp:${assignedToId}` : "";

  function handleSelect(v: string) {
    if (v.startsWith("emp:")) onChange({ assignedToId: v.slice(4), assignedToLabel: undefined });
    else if (v.startsWith("label:")) onChange({ assignedToId: undefined, assignedToLabel: v.slice(6) });
    else onChange({ assignedToId: undefined, assignedToLabel: undefined });
  }

  async function addName() {
    const name = newName.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      await onAddLabel(name);
      onChange({ assignedToId: undefined, assignedToLabel: name.toUpperCase() });
      setNewName(""); setAdding(false);
    } catch { /* onAddLabel's caller surfaces the error */ }
    setBusy(false);
  }

  return (
    <div>
      <select style={{ ...S.inp, width: "100%" }} value={value} onChange={e => handleSelect(e.target.value)}>
        <option value="">Unassigned</option>
        {employees.map(emp => <option key={emp.id} value={`emp:${emp.id}`}>{emp.name}</option>)}
        {labels.map(name => <option key={name} value={`label:${name}`}>{name}</option>)}
      </select>
      {loadState === "error" ? (
        <p style={{ color: "#f87171", fontSize: 11, margin: "4px 0 0" }}>
          Couldn&apos;t load the salesperson list.{" "}
          {onRetry && <button type="button" onClick={onRetry} style={{ background: "none", border: "none", color: "#38bdf8", fontSize: 11, cursor: "pointer", padding: 0, textDecoration: "underline" }}>Retry</button>}
        </p>
      ) : loadState === "ready" && employees.length === 0 && labels.length === 0 ? (
        <p style={{ color: "#94a3b8", fontSize: 11, margin: "4px 0 0" }}>
          No active salespeople found. Add your team as Active employees in HR, or use &quot;+ Add name&quot;.
        </p>
      ) : null}
      {adding ? (
        <div className="flex gap-1" style={{ marginTop: 6 }}>
          <input style={{ ...S.inp, flex: 1, fontSize: 12, padding: "5px 8px" }} placeholder="Type a name…" autoFocus
            value={newName} onChange={e => setNewName(sanitizeAlpha(e.target.value))}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addName(); } }} />
          <button type="button" onClick={addName} disabled={busy || !newName.trim()} style={{ ...S.ghost, padding: "0 8px", fontSize: 11 }}>Add</button>
          <button type="button" onClick={() => { setAdding(false); setNewName(""); }} style={{ ...S.ghost, padding: "0 8px", fontSize: 11 }}>✕</button>
        </div>
      ) : (
        <button type="button" onClick={() => setAdding(true)} style={{ background: "none", border: "none", color: "#38bdf8", fontSize: 11, cursor: "pointer", padding: "4px 0 0", textAlign: "left" }}>+ Add name</button>
      )}
    </div>
  );
}

// "Lead Source" — the fixed SOURCES enum plus a growing, org-managed list of
// quick-add labels (Organization.carsSourceLabels), same idea as Assign To
// above. Picking a label stores source="OTHER" + sourceOther=<label> under
// the hood, so no schema migration is ever needed as the list grows. Picking
// the raw "Other" option still shows a free-text box for a genuine one-off
// that isn't worth saving to the list.
function SourceSelect({ source, sourceOther, labels, onChange, onAddLabel }: {
  source: string; sourceOther: string; labels: string[];
  onChange: (next: { source: string; sourceOther: string }) => void;
  onAddLabel: (name: string) => Promise<void>;
}) {
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  // A saved label and raw "Other" both store source="OTHER" — only treat it
  // as a picked label when sourceOther exactly matches one on the list;
  // anything else under OTHER is a genuine ad-hoc entry needing the free-text box.
  const matchedLabel = source === "OTHER" && labels.includes(sourceOther) ? sourceOther : null;
  const value = matchedLabel ? `label:${matchedLabel}` : source;

  function handleSelect(v: string) {
    if (v.startsWith("label:")) onChange({ source: "OTHER", sourceOther: v.slice(6) });
    else onChange({ source: v, sourceOther: v === "OTHER" ? sourceOther : "" });
  }

  async function addName() {
    const name = newName.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      await onAddLabel(name);
      onChange({ source: "OTHER", sourceOther: name.toUpperCase() });
      setNewName(""); setAdding(false);
    } catch { /* onAddLabel's caller surfaces the error */ }
    setBusy(false);
  }

  return (
    <div>
      <select style={{ ...S.inp, width: "100%" }} value={value} onChange={e => handleSelect(e.target.value)}>
        <option value="" disabled>Select source…</option>
        {Object.entries(SOURCES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        {labels.map(name => <option key={name} value={`label:${name}`}>{name}</option>)}
      </select>
      {adding ? (
        <div className="flex gap-1" style={{ marginTop: 6 }}>
          <input style={{ ...S.inp, flex: 1, fontSize: 12, padding: "5px 8px" }} placeholder="e.g. Google" autoFocus
            value={newName} onChange={e => setNewName(sanitizeAlpha(e.target.value))}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addName(); } }} />
          <button type="button" onClick={addName} disabled={busy || !newName.trim()} style={{ ...S.ghost, padding: "0 8px", fontSize: 11 }}>Add</button>
          <button type="button" onClick={() => { setAdding(false); setNewName(""); }} style={{ ...S.ghost, padding: "0 8px", fontSize: 11 }}>✕</button>
        </div>
      ) : (
        <button type="button" onClick={() => setAdding(true)} style={{ background: "none", border: "none", color: "#38bdf8", fontSize: 11, cursor: "pointer", padding: "4px 0 0", textAlign: "left" }}>+ Add source</button>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Add / Edit Lead modal
// ═══════════════════════════════════════════════════════════════
export function LeadModal({ lead, defaultLeadType, seedValues, onClose, onSaved, onConvert, onAddCounterpart, onOpenLead }: {
  lead: CarLead | null; defaultLeadType?: "BUYER" | "SELLER";
  // Pre-fills a brand-new lead (lead must be null) — used when the same
  // customer is added to the other section (selling their car and buying
  // another), so their contact details don't have to be retyped.
  seedValues?: LeadSeed;
  onClose: () => void; onSaved: () => void; onConvert?: (lead: CarLead) => void;
  // Opens a new lead in the other section for this same customer, after
  // this one has been saved.
  onAddCounterpart?: (seed: { leadType: "BUYER" | "SELLER"; values: LeadSeed }) => void;
  // Jumps to another existing lead (this customer's other-section lead, or
  // a duplicate with the same number).
  onOpenLead?: (id: string) => void;
}) {
  // Default-prefilled fields for a brand-new Seller lead (Make, Model,
  // Transmission, Manufacturing Year) — speeds up data entry for the most
  // common case instead of opening every field blank. Never applied when
  // editing an existing lead (its real values always win) or for Buyer
  // leads, which have no equivalent default anywhere else in the app.
  const isNewSellerLead = !lead && (defaultLeadType ?? "BUYER") === "SELLER";
  const DEFAULT_SELLER_MAKE = "Maruti Suzuki";
  const DEFAULT_SELLER_MODEL = modelsForMake(DEFAULT_SELLER_MAKE)[0] ?? "";

  const [form, setForm] = useState({
    leadType: lead?.leadType ?? defaultLeadType ?? "BUYER",
    name: lead?.name ?? seedValues?.name ?? "", phone: lead?.phone ?? seedValues?.phone ?? "", email: lead?.email ?? seedValues?.email ?? "",
    interestedMake: lead?.interestedMake ?? seedValues?.interestedMake ?? (isNewSellerLead ? DEFAULT_SELLER_MAKE : ""),
    interestedModel: lead?.interestedModel ?? seedValues?.interestedModel ?? (isNewSellerLead ? DEFAULT_SELLER_MODEL : ""),
    budgetMin: lead?.budgetMin?.toString() ?? "", budgetMax: lead?.budgetMax?.toString() ?? "",
    hasExchangeVehicle: lead?.hasExchangeVehicle ?? false,
    tradeInVehicle: lead?.tradeInVehicle ?? "", source: lead?.source ?? seedValues?.source ?? "", sourceOther: lead?.sourceOther ?? seedValues?.sourceOther ?? "",
    status: lead?.status ?? "NEW", notes: lead?.notes ?? "",
    leadStage: lead?.leadStage ?? (isNewSellerLead ? "ENQUIRY" : "SEARCHING_CAR"),
    isDoNotCall: lead?.isDoNotCall ?? false,
    testDriveDone: lead?.testDriveDone ?? false,
    bookingDone: lead?.bookingDone ?? false,
    assignedToId: lead?.assignedToId ?? seedValues?.assignedToId ?? "", assignedToLabel: lead?.assignedToLabel ?? seedValues?.assignedToLabel ?? "",
    nextFollowUpDate: lead?.nextFollowUpDate ? lead.nextFollowUpDate.slice(0, 10) : "",
    // Enquiry date = createdAt. Defaults to today; backdate it for a walk-in
    // or call punched later (Shreya Cars #5/#10).
    enquiryDate: lead?.createdAt ? localYmd(new Date(lead.createdAt)) : localYmd(new Date()),
    location: lead?.location ?? seedValues?.location ?? "",
    // Buyer-only
    preferredYearFrom: lead?.preferredYearFrom?.toString() ?? "", preferredYearTo: lead?.preferredYearTo?.toString() ?? "",
    fuelPreferences: lead?.fuelPreferences?.join(", ") ?? "", transmissionPreferences: lead?.transmissionPreferences?.join(", ") ?? "",
    colorPreference: lead?.colorPreference ?? "", registrationPref: lead?.registrationPref ?? "",
    purchasePlan: lead?.purchasePlan ?? "", paymentPreference: lead?.paymentPreference ?? "",
    budgetRangeText: lead?.budgetRangeText ?? "",
    // Seller-only
    variant: lead?.variant ?? "", fuelType: lead?.fuelType ?? "",
    transmission: lead?.transmission ?? (isNewSellerLead ? "MT" : ""),
    mfgYear: lead?.mfgYear ?? (isNewSellerLead ? String(new Date().getFullYear()) : ""),
    mfgMonth: lead?.mfgMonth?.toString() ?? "",
    regYear: lead?.regYear?.toString() ?? "", regMonth: lead?.regMonth?.toString() ?? "",
    sellerInsuranceType: lead?.sellerInsuranceType ?? "", insuranceValidTill: lead?.insuranceValidTill?.slice(0, 10) ?? "",
    kms: lead?.kms?.toString() ?? "", showroomHistory: lead?.showroomHistory ?? "",
    hypothecationStatus: lead?.hypothecationStatus ?? "", refurbNotes: lead?.refurbNotes ?? "",
  });
  // Extra interested cars beyond the primary Make/Model above — e.g. a buyer
  // open to a Swift, a Nexon, or a Venue. Always at least one empty row so
  // there's somewhere to start typing.
  const [extraVehicles, setExtraVehicles] = useState<{ make: string; model: string }[]>(
    lead?.additionalInterestedVehicles?.length ? lead.additionalInterestedVehicles : []
  );
  // Make / Model / Fuel Type are multi-select (checkbox dropdown, comma-joined
  // string — same no-schema-change pattern already used for Vehicle's
  // fuelType/transmission via MultiCatalogSelect) so one lead can record more
  // than one make/model/fuel combination directly on the primary fields.
  // Buyer form trimmed to what an enquiry needs (Shreya Cars #8): seller-car
  // details (Reg Year, Showroom History) and fields that repeated Car Details
  // are hidden for buyers — unless this lead already has a value in one.
  const showField = (value: string) => form.leadType !== "BUYER" || (!!lead && !!value);
  const selectedCarMakes = form.interestedMake ? form.interestedMake.split(",").map(s => s.trim()).filter(Boolean) : [];
  const customCatalog = useCustomCatalog();
  const carMakeOptions = mergeOptions(VEHICLE_MAKES, customCatalog.makes);
  const carModelOptions = mergeOptions(Array.from(new Set(selectedCarMakes.flatMap(m => modelsForMake(m)))), customModelsFor(customCatalog, selectedCarMakes));
  const selectedCarModels = form.interestedModel ? form.interestedModel.split(",").map(s => s.trim()).filter(Boolean) : [];
  const carVariantOptions = mergeOptions(Array.from(new Set(selectedCarMakes.flatMap(mk => selectedCarModels.flatMap(md => variantsForModel(mk, md))))), customVariantsFor(customCatalog, selectedCarModels));
  // Used only for the "✓ updated" / unchanged hint next to the Status field
  // now — no longer blocks saving. A notes-only edit (or the dedicated
  // Follow Up flow) is a legitimate save on its own; logging a call no
  // longer requires a status decision in the same action.
  const [initialStatus] = useState(lead?.status ?? null);
  const statusUnchanged = !!lead && form.status === initialStatus;
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [assigneeLabels, setAssigneeLabels] = useState<string[]>([]);
  const [assigneeLoad, setAssigneeLoad] = useState<AssigneeLoadState>("loading");
  const [sourceLabels, setSourceLabels] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { activeOrg, user } = useAuthStore();
  const role = activeOrg?.role;
  const canDelete = !!lead && !!role && !["STAFF", "VIEWER"].includes(role);
  // Shreya Cars: reassigning a lead to a different salesperson is Owner-
  // only, and a lead a salesperson adds is assigned to them automatically —
  // both enforced server-side (createCarLead / updateCarLead); this just
  // keeps the form from asking for something it can't set.
  const canReassign = !isShreyaCarsOrg(activeOrg) || role === "OWNER";
  // Booking Details / Delivery Checklist — buyer and seller leads, kept local so
  // saving either doesn't have to close or re-fetch the whole Edit Lead modal.
  const [bookingData, setBookingData] = useState<CarBooking | null>(lead?.booking ?? null);
  const [deliveryData, setDeliveryData] = useState<CarDelivery | null>(lead?.delivery ?? null);
  const [showBooking, setShowBooking] = useState(false);
  const [showDelivery, setShowDelivery] = useState(false);

  useEffect(() => {
    loadAssigneeOptions({ employees: setEmployees, labels: setAssigneeLabels, state: setAssigneeLoad });
    api.get("/cars/source-labels").then(r => setSourceLabels(r.data.data ?? [])).catch(() => {});
  }, []);

  function retryAssignees() {
    setAssigneeLoad("loading");
    loadAssigneeOptions({ employees: setEmployees, labels: setAssigneeLabels, state: setAssigneeLoad });
  }

  async function addAssigneeLabel(name: string) {
    const r = await api.post("/cars/assignee-labels", { name });
    setAssigneeLabels(r.data.data ?? []);
  }

  async function addSourceLabel(name: string) {
    const r = await api.post("/cars/source-labels", { name });
    setSourceLabels(r.data.data ?? []);
  }

  // Who already has this phone number — a duplicate in this section, or this
  // customer's lead in the other one (linked by phone automatically).
  // A read-only lookup: nothing is saved until Save is pressed.
  const [phoneMatches, setPhoneMatches] = useState<PhoneMatch[]>([]);
  useEffect(() => {
    if (form.phone.length !== 10) { setPhoneMatches([]); return; }
    const t = setTimeout(() => {
      api.get(`/cars/leads/phone-matches?phone=${form.phone}`)
        .then(r => setPhoneMatches(((r.data.data ?? []) as PhoneMatch[]).filter(m => m.id !== lead?.id)))
        .catch(() => setPhoneMatches([]));
    }, 400);
    return () => clearTimeout(t);
  }, [form.phone, lead?.id]);
  const otherLeadType = form.leadType === "SELLER" ? "BUYER" : "SELLER";
  const duplicateMatches = phoneMatches.filter(m => m.leadType === form.leadType);
  const counterpartMatches = phoneMatches.filter(m => m.leadType === otherLeadType);

  // What the form held when it opened — an edit only sends fields that differ
  // from this (see persist).
  const initialValues = useRef({ form, extraVehicles });
  const toPayload = (f: typeof form, extras: typeof extraVehicles): Record<string, unknown> => ({
    ...f,
    budgetMin: f.budgetMin ? Number(f.budgetMin) : undefined,
    budgetMax: f.budgetMax ? Number(f.budgetMax) : undefined,
    nextFollowUpDate: f.nextFollowUpDate || undefined,
    additionalInterestedVehicles: extras.filter(v => v.make || v.model),
    preferredYearFrom: f.preferredYearFrom ? Number(f.preferredYearFrom) : undefined,
    preferredYearTo: f.preferredYearTo ? Number(f.preferredYearTo) : undefined,
    fuelPreferences: f.fuelPreferences ? f.fuelPreferences.split(",").map(s => s.trim()).filter(Boolean) : undefined,
    transmissionPreferences: f.transmissionPreferences ? f.transmissionPreferences.split(",").map(s => s.trim()).filter(Boolean) : undefined,
    registrationPref: f.registrationPref || undefined,
    purchasePlan: f.purchasePlan || undefined,
    paymentPreference: f.paymentPreference || undefined,
    mfgYear: f.mfgYear || undefined,
    mfgMonth: f.mfgMonth ? Number(f.mfgMonth) : undefined,
    regYear: f.regYear ? Number(f.regYear) : undefined,
    regMonth: f.regMonth ? Number(f.regMonth) : undefined,
    sellerInsuranceType: f.sellerInsuranceType || undefined,
    insuranceValidTill: f.insuranceValidTill || undefined,
    kms: f.kms ? Number(f.kms) : undefined,
    showroomHistory: f.showroomHistory || undefined,
    hypothecationStatus: f.hypothecationStatus || undefined,
  });

  async function save() {
    if (await persist()) { onSaved(); onClose(); }
  }

  // Same customer, other section: save this lead first so nothing typed here
  // is lost, then open the other section's form with their details filled in
  // (and, for an Admin, the same salesperson).
  async function saveAndAddCounterpart() {
    if (!onAddCounterpart || !(await persist())) return;
    onSaved();
    onAddCounterpart({
      leadType: otherLeadType,
      values: {
        name: form.name, phone: form.phone, email: form.email, location: form.location,
        source: form.source, sourceOther: form.sourceOther,
        assignedToId: form.assignedToId, assignedToLabel: form.assignedToLabel,
        interestedMake: "",
        interestedModel: form.leadType === "BUYER" && form.hasExchangeVehicle ? form.tradeInVehicle : "",
      },
    });
  }

  // Validates and saves the form; false (with the error shown) if it didn't.
  async function persist(): Promise<boolean> {
    if (!form.name.trim()) { setErr("Name is required"); return false; }
    if (form.phone.length !== 10) { setErr("Phone number must be exactly 10 digits"); return false; }
    if (!form.source) { setErr("Lead Source is required"); return false; }
    if (form.source === "OTHER" && !form.sourceOther.trim()) { setErr("Please specify the lead source"); return false; }
    if (!form.enquiryDate) { setErr("Enquiry Date is required"); return false; }
    if (form.enquiryDate > localYmd(new Date())) { setErr("Enquiry Date can't be in the future"); return false; }
    // Every new enquiry gets a follow-up date, so none is forgotten (Shreya Cars #9).
    if (!lead && !form.nextFollowUpDate) { setErr("Next Follow-up Date is required when adding a lead"); return false; }
    if (["CNR", "BUSY", "PRODUCT_NOT_FOUND"].includes(form.leadStage) && !form.nextFollowUpDate) {
      setErr("Set a Next Follow-up Date — required for CNR / Busy / Product Not Found so this lead doesn't go cold."); return false;
    }
    if (canReassign && form.leadType === "BUYER" && !form.assignedToId && !form.assignedToLabel.trim()) {
      setErr("Assign To is required for buyer leads"); return false;
    }
    setSaving(true); setErr("");
    try {
      const payload = toPayload(form, extraVehicles);
      if (!canReassign) { delete payload.assignedToId; delete payload.assignedToLabel; }
      if (lead) {
        // Only what was actually changed in this form. Re-sending untouched
        // fields rewrote them on every save — the follow-up time reset to
        // midnight (the input is date-only) and empty fields went from
        // null to "" — so a lead someone merely opened and saved changed.
        const before = toPayload(initialValues.current.form, initialValues.current.extraVehicles);
        for (const k of Object.keys(payload)) {
          if (JSON.stringify(payload[k]) === JSON.stringify(before[k])) delete payload[k];
        }
        if (Object.keys(payload).length > 0) await api.patch(`/cars/leads/${lead.id}`, payload);
      } else {
        await api.post("/cars/leads", payload);
      }
      return true;
    } catch (e) {
      setErr(getApiError(e));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function doDelete() {
    if (!lead) return;
    try {
      await api.delete(`/cars/leads/${lead.id}`);
      onSaved(); onClose();
    } catch (e) { setErr(getApiError(e)); setConfirmDelete(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-end car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-lg mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>{lead ? "Edit Lead" : form.leadType === "SELLER" ? "Add Car Seller Lead" : "Add Car Buyer Lead"}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        <div className="flex gap-2 mb-4">
          {(["BUYER", "SELLER"] as const).map(t => (
            <button key={t} type="button" onClick={() => setForm({ ...form, leadType: t })}
              style={{ flex: 1, padding: "8px", borderRadius: 8, border: form.leadType === t ? "1px solid #38bdf8" : "1px solid var(--border)", background: form.leadType === t ? "rgba(56,189,248,0.12)" : "var(--bg-hover)", color: form.leadType === t ? "#38bdf8" : "var(--text-secondary)", fontWeight: 600, fontSize: 12, cursor: "pointer" }}>
              {t === "BUYER" ? "Wants to Buy" : "Wants to Sell"}
            </button>
          ))}
        </div>
        {err && <ErrBox msg={err} />}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Curated field set — identical for Buyer and Seller, shown first.
              Buyer preferences follow below it, always visible. Imported
              custom fields are not shown in this form (kept in the database
              and in Download Leads). */}
          <div className="sm:col-span-2">
            <label style={S.label}>Name *</label>
            <input style={{ ...S.inp, width: "100%" }} value={form.name} onChange={e => setForm({ ...form, name: sanitizeAlpha(e.target.value) })} />
          </div>
          <div><label style={S.label}>Phone *</label><input style={{ ...S.inp, width: "100%" }} inputMode="numeric" value={form.phone} onChange={e => setForm({ ...form, phone: sanitizeDigits10(e.target.value) })} /></div>
          <div><label style={S.label}>Location</label><input style={{ ...S.inp, width: "100%" }} placeholder="City / area" value={form.location} onChange={e => setForm({ ...form, location: e.target.value })} /></div>
          <div><label style={S.label}>Email</label><input style={{ ...S.inp, width: "100%" }} value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} /></div>
          <div>
            <label style={S.label}>Enquiry Date *</label>
            <input type="date" style={{ ...S.inp, width: "100%" }} max={localYmd(new Date())} value={form.enquiryDate} onChange={e => setForm({ ...form, enquiryDate: e.target.value })} />
          </div>

          <div>
            <label style={S.label}>Lead Source *</label>
            <SourceSelect source={form.source} sourceOther={form.sourceOther} labels={sourceLabels} onAddLabel={addSourceLabel}
              onChange={next => setForm({ ...form, source: next.source, sourceOther: next.sourceOther })} />
          </div>
          {form.source === "OTHER" && !sourceLabels.includes(form.sourceOther) ? (
            <div>
              <label style={S.label}>Specify Source *</label>
              <input style={{ ...S.inp, width: "100%" }} placeholder="e.g. Newspaper Ad" value={form.sourceOther} onChange={e => setForm({ ...form, sourceOther: sanitizeAlpha(e.target.value) })} />
            </div>
          ) : <div />}

          <div className="sm:col-span-2" style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", marginTop: 4, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
            Car Details
          </div>
          <div>
            <label style={S.label}>Make</label>
            <MultiCatalogSelect value={form.interestedMake} options={carMakeOptions} placeholder="Select make(s)…"
              onChange={v => setForm(f => ({ ...f, interestedMake: v }))} onCustomAdded={v => rememberCustom("make", v)} />
          </div>
          <div>
            <label style={S.label}>Model</label>
            <MultiCatalogSelect value={form.interestedModel} options={carModelOptions} placeholder="Select model(s)…"
              onChange={v => setForm(f => ({ ...f, interestedModel: v }))} onCustomAdded={v => rememberCustom("model", v, singleParent(selectedCarMakes))} />
          </div>
          <div>
            <label style={S.label}>Variant</label>
            <MultiCatalogSelect value={form.variant} options={carVariantOptions} placeholder="Select variant(s)…"
              onChange={v => setForm(f => ({ ...f, variant: v }))} onCustomAdded={v => rememberCustom("variant", v, singleParent(selectedCarModels))} />
          </div>
          <div>
            <label style={S.label}>Fuel Type</label>
            <RememberingMultiSelect kind="fuel" value={form.fuelType} base={LEAD_FUEL_TYPES} placeholder="Select fuel type(s)…"
              onChange={v => setForm({ ...form, fuelType: v })} />
          </div>
          <div>
            <label style={S.label}>Transmission</label>
            <FixedSelect value={form.transmission} options={LEAD_TRANSMISSION_TYPES} placeholder="Select transmission…"
              onChange={v => setForm({ ...form, transmission: v })} />
          </div>
          {form.leadType === "SELLER" ? (
            <div>
              <label style={S.label}>Mfg Year / Month</label>
              <div className="flex gap-2">
                <YearSelect value={form.mfgYear} onChange={v => setForm({ ...form, mfgYear: v })} />
                <select style={{ ...S.inp, width: "100%" }} value={form.mfgMonth} onChange={e => setForm({ ...form, mfgMonth: e.target.value })}>
                  <option value="">Month…</option>
                  {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
            </div>
          ) : (
            // Buyer just needs a rough note, not a strict year/month pick —
            // free text, numbers or words both fine (e.g. "2020" or "2019-20").
            <div><label style={S.label}>Mfg Year / Month</label><input style={{ ...S.inp, width: "100%" }} placeholder="e.g. 2020 or 2019-20" value={form.mfgYear} onChange={e => setForm({ ...form, mfgYear: e.target.value })} /></div>
          )}
          {showField(form.regYear || form.regMonth) && (
          <div>
            <label style={S.label}>Reg Year / Month</label>
            <div className="flex gap-2">
              <YearSelect value={form.regYear} onChange={v => setForm({ ...form, regYear: v })} />
              <select style={{ ...S.inp, width: "100%" }} value={form.regMonth} onChange={e => setForm({ ...form, regMonth: e.target.value })}>
                <option value="">Month…</option>
                {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
          </div>
          )}
          {form.leadType === "SELLER" && (
            <>
              <div>
                <label style={S.label}>Insurance Type</label>
                <select style={{ ...S.inp, width: "100%" }} value={form.sellerInsuranceType} onChange={e => setForm({ ...form, sellerInsuranceType: e.target.value })}>
                  <option value="">Select…</option>
                  {Object.entries(SELLER_INSURANCE_TYPES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </div>
              <div><label style={S.label}>Insurance Valid Till</label><input type="date" style={{ ...S.inp, width: "100%" }} value={form.insuranceValidTill} onChange={e => setForm({ ...form, insuranceValidTill: e.target.value })} /></div>
              <div><label style={S.label}>KMs Driven</label><input type="number" style={{ ...S.inp, width: "100%" }} value={form.kms} onChange={e => setForm({ ...form, kms: e.target.value })} /></div>
            </>
          )}
          {showField(form.showroomHistory) && (
          <div>
            <label style={S.label}>Showroom History</label>
            <select style={{ ...S.inp, width: "100%" }} value={form.showroomHistory} onChange={e => setForm({ ...form, showroomHistory: e.target.value })}>
              <option value="">Select…</option>
              {Object.entries(SHOWROOM_HISTORY_OPTS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </div>
          )}
          {form.leadType === "SELLER" && (
            <div>
              <label style={S.label}>HYP (Hypothecation)</label>
              <select style={{ ...S.inp, width: "100%" }} value={form.hypothecationStatus} onChange={e => setForm({ ...form, hypothecationStatus: e.target.value })}>
                <option value="">Select…</option>
                {Object.entries(HYPOTHECATION_OPTS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </div>
          )}
          {form.leadType === "SELLER" ? (
            <>
              <div><label style={S.label}>Asking Price Min (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={form.budgetMin} onChange={e => setForm({ ...form, budgetMin: e.target.value })} /></div>
              <div><label style={S.label}>Asking Price Max (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={form.budgetMax} onChange={e => setForm({ ...form, budgetMax: e.target.value })} /></div>
            </>
          ) : (
            <>
              <div><label style={S.label}>Budget</label><input style={{ ...S.inp, width: "100%" }} placeholder="e.g. 6L to 10L" value={form.budgetRangeText} onChange={e => setForm({ ...form, budgetRangeText: e.target.value })} /></div>
              <div>
                <label style={S.label}>Payment</label>
                <select style={{ ...S.inp, width: "100%" }} value={form.paymentPreference} onChange={e => setForm({ ...form, paymentPreference: e.target.value })}>
                  <option value="">Select…</option>
                  {Object.entries(PAYMENT_PREFS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </div>
            </>
          )}
          {form.leadType === "SELLER" && (
            <div className="sm:col-span-2"><label style={S.label}>Refurb</label><input style={{ ...S.inp, width: "100%" }} placeholder="Refurbishment notes" value={form.refurbNotes} onChange={e => setForm({ ...form, refurbNotes: e.target.value })} /></div>
          )}

          <div>
            <label style={S.label}>Assign To{canReassign && form.leadType === "BUYER" ? " *" : ""}</label>
            {canReassign ? (
              <AssignToSelect assignedToId={form.assignedToId} assignedToLabel={form.assignedToLabel}
                employees={employees} labels={assigneeLabels} onAddLabel={addAssigneeLabel}
                loadState={assigneeLoad} onRetry={retryAssignees}
                onChange={next => setForm({ ...form, assignedToId: next.assignedToId ?? "", assignedToLabel: next.assignedToLabel ?? "" })} />
            ) : !lead ? (
              <div style={{ ...S.inp, width: "100%", color: "var(--text-ghost)" }}>
                {user?.name ?? "You"}
                <span style={{ fontSize: 10, marginLeft: 6 }}>(leads you add are assigned to you)</span>
              </div>
            ) : (
              <div style={{ ...S.inp, width: "100%", color: "var(--text-ghost)" }}>
                {form.assignedToLabel || employees.find(e => e.id === form.assignedToId)?.name || "Unassigned"}
                <span style={{ fontSize: 10, marginLeft: 6 }}>(Only an Admin can reassign)</span>
              </div>
            )}
          </div>
          <div className="sm:col-span-2">
            <label style={S.label}>Next Follow-up Date{!lead ? " *" : ""}</label>
            <div className="flex gap-2 items-center flex-wrap">
              <input type="date" style={{ ...S.inp, flex: 1, minWidth: 150 }} value={form.nextFollowUpDate} onChange={e => setForm({ ...form, nextFollowUpDate: e.target.value })} />
              {FOLLOW_UP_QUICK.map(([label, days]) => {
                const v = ymdInDays(days);
                return (
                  <button key={label} type="button" onClick={() => setForm({ ...form, nextFollowUpDate: v })}
                    style={{ ...S.ghost, padding: "4px 9px", fontSize: 11, ...(form.nextFollowUpDate === v ? { borderColor: "#38bdf8", color: "#38bdf8", background: "rgba(56,189,248,0.12)" } : {}) }}>
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="sm:col-span-2">
            <label style={S.label}>Notes</label>
            <textarea style={{ ...S.inp, width: "100%", minHeight: 70, resize: "vertical" } as React.CSSProperties} placeholder='e.g. "Called twice, not answered"' value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} />
          </div>
          <div className="sm:col-span-2">
            <label style={S.label}>
              Status {lead && !statusUnchanged && (
                <span style={{ marginLeft: 6, fontWeight: 700, textTransform: "none", letterSpacing: 0, color: "#4ade80" }}>✓ updated</span>
              )}
            </label>
            <select style={{ ...S.inp, width: "100%" }} value={form.status} onChange={e => setForm({ ...form, status: e.target.value })}>
              {LEAD_STATUSES.filter(s => s !== "CONVERTED").map(s => <option key={s} value={s}>{LEAD_STATUS[s].label}</option>)}
            </select>
          </div>
          <div className="sm:col-span-2">
            <label style={S.label}>Lead Stage</label>
            <select style={{ ...S.inp, width: "100%" }} value={form.leadStage} onChange={e => setForm({ ...form, leadStage: e.target.value })}>
              {/* BUSY / PRODUCT_NOT_FOUND removed from the pickable list — still
                  valid LEAD_STAGE entries (so any existing lead already on one
                  of those stages still renders its badge correctly elsewhere),
                  just no longer offered here. Buyer and Seller leads each get
                  their own pipeline (shopping stages vs. acquisition stages). */}
              {(form.leadType === "SELLER" ? SELLER_LEAD_STAGES : BUYER_LEAD_STAGES).map(s => <option key={s} value={s}>{LEAD_STAGE[s].label}</option>)}
            </select>
          </div>
        </div>
        <div className="flex items-center gap-4 mt-3">
          {/* A new enquiry hasn't had a test drive or booking yet (and Lead
              Stage already tracks both) — only shown once the lead exists. */}
          {lead && (
            <>
              <label className="flex items-center gap-2" style={{ fontSize: 12, color: "#4ade80", cursor: "pointer" }}>
                <input type="checkbox" checked={form.testDriveDone} onChange={e => setForm({ ...form, testDriveDone: e.target.checked })} />
                Test Drive Done
              </label>
              <label className="flex items-center gap-2" style={{ fontSize: 12, color: "#4ade80", cursor: "pointer" }}>
                <input type="checkbox" checked={form.bookingDone} onChange={e => setForm({ ...form, bookingDone: e.target.checked })} />
                Booking Done
              </label>
            </>
          )}
          <label className="flex items-center gap-2" style={{ fontSize: 12, color: "#f87171", cursor: "pointer" }}>
            <input type="checkbox" checked={form.isDoNotCall} onChange={e => setForm({ ...form, isDoNotCall: e.target.checked })} />
            DND
          </label>
        </div>

        {(phoneMatches.length > 0 || onAddCounterpart) && (
          <div style={{ marginTop: 14, padding: "10px 12px", borderRadius: 10, border: "1px solid var(--border)", background: "var(--bg-hover)", display: "flex", flexDirection: "column", gap: 6 }}>
            {duplicateMatches.map(m => (
              <div key={m.id} className="flex items-center gap-2 flex-wrap" style={{ fontSize: 12, color: "#d97706" }}>
                <AlertTriangle size={12} />
                <span>This number is already a {m.leadType === "SELLER" ? "Seller" : "Buyer"} lead: <strong>{m.name}</strong>{m.assignedTo ? ` (${m.assignedTo})` : ""}</span>
                {onOpenLead && <button type="button" onClick={() => onOpenLead(m.id)} style={{ ...S.ghost, padding: "2px 8px", fontSize: 11 }}>Open it</button>}
              </div>
            ))}
            {counterpartMatches.map(m => (
              <div key={m.id} className="flex items-center gap-2 flex-wrap" style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                <ArrowLeftRight size={12} style={{ color: "#8b5cf6" }} />
                <span>Also {m.leadType === "SELLER" ? "selling" : "buying"}{m.car ? `: ${tidyCase(m.car)}` : " a car"} — {m.leadType === "SELLER" ? "Seller" : "Buyer"} lead <strong>{m.name}</strong>{m.assignedTo ? ` (${m.assignedTo})` : ""}</span>
                {onOpenLead && <button type="button" onClick={() => onOpenLead(m.id)} style={{ ...S.ghost, padding: "2px 8px", fontSize: 11 }}>Open</button>}
              </div>
            ))}
            {counterpartMatches.length === 0 && onAddCounterpart && (
              <button type="button" onClick={() => void saveAndAddCounterpart()} disabled={saving}
                style={{ ...S.ghost, fontSize: 12, justifyContent: "center" }}>
                <ArrowLeftRight size={12} /> {form.leadType === "SELLER" ? "Also wants to buy a car? Save & add Buyer lead" : "Also selling their car? Save & add Seller lead"}
              </button>
            )}
          </div>
        )}

        {/* Buyer preferences: part of the normal form */}
        <div className="mt-3">
          {form.leadType === "BUYER" && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
              <div className="sm:col-span-2" style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em" }}>
                Buyer Preferences
              </div>
              {/* Year From/To and Fuel/Transmission Preferences repeat Mfg Year,
                  Fuel Type and Transmission in Car Details above — dropped from
                  the buyer form (Shreya Cars #8); still shown on a lead that
                  already has them, so no saved data is hidden. */}
              {showField(form.preferredYearFrom || form.preferredYearTo) && (
                <>
                  <div><label style={S.label}>Year — From</label><YearSelect value={form.preferredYearFrom} onChange={v => setForm({ ...form, preferredYearFrom: v })} /></div>
                  <div><label style={S.label}>Year — To</label><YearSelect value={form.preferredYearTo} onChange={v => setForm({ ...form, preferredYearTo: v })} /></div>
                </>
              )}
              {showField(form.fuelPreferences) && (
                <div>
                  <label style={S.label}>Fuel Preferences</label>
                  <RememberingMultiSelect kind="fuel" value={form.fuelPreferences} base={FUEL_TYPES} placeholder="Select fuel types…"
                    onChange={v => setForm({ ...form, fuelPreferences: v })} />
                </div>
              )}
              {showField(form.transmissionPreferences) && (
                <div>
                  <label style={S.label}>Transmission Preferences</label>
                  <RememberingMultiSelect kind="transmission" value={form.transmissionPreferences} base={TRANSMISSION_TYPES} placeholder="Select transmission types…"
                    onChange={v => setForm({ ...form, transmissionPreferences: v })} />
                </div>
              )}
              <div><label style={S.label}>Color Pref.</label><input style={{ ...S.inp, width: "100%" }} value={form.colorPreference} onChange={e => setForm({ ...form, colorPreference: e.target.value })} /></div>
              <div>
                <label style={S.label}>Local / Any</label>
                <select style={{ ...S.inp, width: "100%" }} value={form.registrationPref} onChange={e => setForm({ ...form, registrationPref: e.target.value })}>
                  <option value="">Select…</option>
                  {Object.entries(REGISTRATION_PREFS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </div>
              <div>
                <label style={S.label}>Purchase Plan</label>
                <select style={{ ...S.inp, width: "100%" }} value={form.purchasePlan} onChange={e => setForm({ ...form, purchasePlan: e.target.value })}>
                  <option value="">Select…</option>
                  {Object.entries(PURCHASE_PLANS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label style={S.label}>Also open to</label>
                {extraVehicles.map((ev, i) => (
                  <div key={i} className="grid grid-cols-2 gap-2 mb-2">
                    <CatalogSelect value={ev.make} options={carMakeOptions} placeholder="Select make…"
                      onChange={v => setExtraVehicles(prev => prev.map((r, idx) => idx === i ? { make: v, model: "" } : r))}
                      onCustomAdded={v => rememberCustom("make", v)} />
                    <div className="flex gap-1">
                      {(() => {
                        const evModels = mergeOptions(modelsForMake(ev.make), customModelsFor(customCatalog, ev.make ? [ev.make] : []));
                        return evModels.length > 0 ? (
                          <CatalogSelect value={ev.model} options={evModels} placeholder="Select model…"
                            onChange={v => setExtraVehicles(prev => prev.map((r, idx) => idx === i ? { ...r, model: v } : r))}
                            onCustomAdded={v => rememberCustom("model", v, ev.make || undefined)} />
                        ) : (
                          <input style={{ ...S.inp, width: "100%" }} placeholder="Type model…" value={ev.model}
                            onChange={e => setExtraVehicles(prev => prev.map((r, idx) => idx === i ? { ...r, model: e.target.value } : r))}
                            onBlur={() => rememberCustom("model", ev.model, ev.make || undefined)} />
                        );
                      })()}
                      <button type="button" onClick={() => setExtraVehicles(prev => prev.filter((_, idx) => idx !== i))}
                        style={{ ...S.ghost, padding: "0 10px", flexShrink: 0 }}>✕</button>
                    </div>
                  </div>
                ))}
                <button type="button" onClick={() => setExtraVehicles(prev => [...prev, { make: "", model: "" }])}
                  style={{ ...S.ghost, fontSize: 12 }}>+ Add another car they'd consider</button>
              </div>

              <div className="sm:col-span-2">
                <label style={S.label}>Exchange Car?</label>
                <div className="flex gap-2 mb-2">
                  {[["Yes", true], ["No", false]].map(([lbl, val]) => (
                    <button key={lbl as string} type="button"
                      onClick={() => setForm({ ...form, hasExchangeVehicle: val as boolean })}
                      style={{ padding: "6px 16px", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 600,
                        border: form.hasExchangeVehicle === val ? "1px solid #38bdf8" : "1px solid var(--border)",
                        background: form.hasExchangeVehicle === val ? "rgba(56,189,248,0.12)" : "var(--bg-hover)",
                        color: form.hasExchangeVehicle === val ? "#38bdf8" : "var(--text-secondary)" }}>
                      {lbl}
                    </button>
                  ))}
                </div>
                {form.hasExchangeVehicle && (
                  <>
                    <input style={{ ...S.inp, width: "100%" }} placeholder="e.g. 2018 Honda City" value={form.tradeInVehicle} onChange={e => setForm({ ...form, tradeInVehicle: e.target.value })} />
                    {onAddCounterpart && counterpartMatches.length === 0 && (
                      <button type="button"
                        onClick={() => void saveAndAddCounterpart()}
                        disabled={saving || !form.name.trim()}
                        style={{ ...S.ghost, fontSize: 12, marginTop: 8 }}>
                        <ArrowRight style={{ width: 12, height: 12 }} /> Save & create Seller Lead for this car
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
        {lead && (
          <div className="flex items-center gap-2 mt-3">
            <button type="button" onClick={() => setShowBooking(true)} style={S.ghost}>
              {bookingData ? "✓ " : ""}Booking Details
            </button>
            <button type="button" onClick={() => setShowDelivery(true)} style={S.ghost}>
              {deliveryData?.deliveryDone ? "✓ " : ""}Delivery Checklist
            </button>
          </div>
        )}
        <div className="flex items-center justify-between gap-3 mt-4">
          <div className="flex gap-2">
            {lead && lead.status !== "CONVERTED" && onConvert && (
              <button onClick={() => onConvert(lead)} style={S.ghost}>
                {lead.leadType === "SELLER" ? "Buy Car" : "Convert to Sale"} <ArrowRight style={{ width: 12, height: 12 }} />
              </button>
            )}
            {canDelete && (
              <button onClick={() => setConfirmDelete(true)} style={{ ...S.ghost, color: "#f87171" }}><Trash2 style={{ width: 12, height: 12 }} /> Delete</button>
            )}
          </div>
          <div className="flex gap-3 items-center">
            {err && <span style={{ fontSize: 11, color: "#f87171", maxWidth: 200, textAlign: "right" }}>{err}</span>}
            <button onClick={onClose} style={S.ghost}>Cancel</button>
            <button onClick={save} disabled={saving} style={S.btn}>{saving ? "Saving…" : lead ? "Save Changes" : "Add Lead"}</button>
          </div>
        </div>
      </div>
      {confirmDelete && lead && (
        <ConfirmDialog
          title="Delete Lead"
          message={`"${lead.name}" will be removed from your active leads. This can be restored by support if it was a mistake.`}
          confirmLabel="Delete"
          onConfirm={doDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
      {showBooking && lead && (
        <BookingModal lead={lead} existing={bookingData} onClose={() => setShowBooking(false)}
          onSaved={booking => setBookingData(booking)} />
      )}
      {showDelivery && lead && (
        <DeliveryChecklistModal lead={lead} existing={deliveryData} onClose={() => setShowDelivery(false)}
          onSaved={delivery => setDeliveryData(delivery)} />
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Booking Details (buyer and seller leads — deal terms once in negotiation/booked)
// ═══════════════════════════════════════════════════════════════
function BookingModal({ lead, existing, onClose, onSaved }: { lead: CarLead; existing: CarBooking | null; onClose: () => void; onSaved: (booking: CarBooking) => void }) {
  const [b, setB] = useState({
    carPrice: existing?.carPrice?.toString() ?? "", commission: existing?.commission?.toString() ?? "",
    paymentType: existing?.paymentType ?? "", rtoCharge: existing?.rtoCharge?.toString() ?? "",
    warranty: existing?.warranty ?? "", extraWork: existing?.extraWork ?? "",
    rsaIncluded: existing?.rsaIncluded ?? false, rsaAmount: existing?.rsaAmount?.toString() ?? "",
    finalPrice: existing?.finalPrice?.toString() ?? "", deliveryDate: existing?.deliveryDate?.slice(0, 10) ?? "",
    termsAndConditions: existing?.termsAndConditions ?? "", insuranceIncluded: existing?.insuranceIncluded ?? false,
    notes: existing?.notes ?? "",
  });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  async function save() {
    setSaving(true); setErr("");
    try {
      const payload = {
        ...b,
        carPrice: b.carPrice ? Number(b.carPrice) : undefined,
        commission: b.commission ? Number(b.commission) : undefined,
        paymentType: b.paymentType || undefined,
        rtoCharge: b.rtoCharge ? Number(b.rtoCharge) : undefined,
        rsaAmount: b.rsaAmount ? Number(b.rsaAmount) : undefined,
        finalPrice: b.finalPrice ? Number(b.finalPrice) : undefined,
        deliveryDate: b.deliveryDate || undefined,
      };
      const res = await api.patch(`/cars/leads/${lead.id}/booking`, payload);
      onSaved(res.data.data); onClose();
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-xl mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Booking Details — {lead.name}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-3">
          <div><label style={S.label}>Car Price (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={b.carPrice} onChange={e => setB({ ...b, carPrice: e.target.value })} /></div>
          <div><label style={S.label}>Commission (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={b.commission} onChange={e => setB({ ...b, commission: e.target.value })} /></div>
          <div>
            <label style={S.label}>Cash / Finance</label>
            <select style={{ ...S.inp, width: "100%" }} value={b.paymentType} onChange={e => setB({ ...b, paymentType: e.target.value })}>
              <option value="">Select…</option>
              <option value="CASH">Cash</option>
              <option value="FINANCE">Finance</option>
            </select>
          </div>
          <div><label style={S.label}>RTO Charge (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={b.rtoCharge} onChange={e => setB({ ...b, rtoCharge: e.target.value })} /></div>
          <div><label style={S.label}>Warranty</label><input style={{ ...S.inp, width: "100%" }} placeholder="e.g. 1 year" value={b.warranty} onChange={e => setB({ ...b, warranty: e.target.value })} /></div>
          <div><label style={S.label}>Extra Work</label><input style={{ ...S.inp, width: "100%" }} value={b.extraWork} onChange={e => setB({ ...b, extraWork: e.target.value })} /></div>
          <div><label style={S.label}>Final Price (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={b.finalPrice} onChange={e => setB({ ...b, finalPrice: e.target.value })} /></div>
          <div><label style={S.label}>Delivery Date</label><input type="date" style={{ ...S.inp, width: "100%" }} value={b.deliveryDate} onChange={e => setB({ ...b, deliveryDate: e.target.value })} /></div>
        </div>

        <div className="flex items-center gap-4 mb-3">
          <label className="flex items-center gap-2" style={{ fontSize: 12, color: "#4ade80", cursor: "pointer" }}>
            <input type="checkbox" checked={b.rsaIncluded} onChange={e => setB({ ...b, rsaIncluded: e.target.checked })} />
            RSA Included
          </label>
          {b.rsaIncluded && <input type="number" style={{ ...S.inp, width: 140 }} placeholder="RSA amount (₹)" value={b.rsaAmount} onChange={e => setB({ ...b, rsaAmount: e.target.value })} />}
          <label className="flex items-center gap-2" style={{ fontSize: 12, color: "#4ade80", cursor: "pointer" }}>
            <input type="checkbox" checked={b.insuranceIncluded} onChange={e => setB({ ...b, insuranceIncluded: e.target.checked })} />
            Insurance Included
          </label>
        </div>

        <div className="mb-3">
          <label style={S.label}>Terms &amp; Conditions</label>
          <textarea style={{ ...S.inp, width: "100%", minHeight: 60, resize: "vertical" } as React.CSSProperties} value={b.termsAndConditions} onChange={e => setB({ ...b, termsAndConditions: e.target.value })} />
        </div>
        <div className="mb-1">
          <label style={S.label}>Note</label>
          <textarea style={{ ...S.inp, width: "100%", minHeight: 50, resize: "vertical" } as React.CSSProperties} value={b.notes} onChange={e => setB({ ...b, notes: e.target.value })} />
        </div>

        <div className="flex justify-end gap-3 mt-4">
          <button onClick={onClose} style={S.ghost}>Cancel</button>
          <button onClick={save} disabled={saving} style={S.btn}>{saving ? "Saving…" : "Save Booking"}</button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Delivery Checklist (buyer and seller leads — post-booking handover)
// ═══════════════════════════════════════════════════════════════
function DeliveryChecklistModal({ lead, existing, onClose, onSaved }: { lead: CarLead; existing: CarDelivery | null; onClose: () => void; onSaved: (delivery: CarDelivery) => void }) {
  const [d, setD] = useState({
    checkedOut: existing?.checkedOut ?? false, documentsAdded: existing?.documentsAdded ?? false,
    deliveryNoteAdded: existing?.deliveryNoteAdded ?? false, deliveryDone: existing?.deliveryDone ?? false,
    notes: existing?.notes ?? "",
  });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  // The delivery row's own id, needed before a Delivery Note file can be
  // attached (Document is keyed on entityId) — null until the checklist has
  // been saved at least once.
  const [deliveryId, setDeliveryId] = useState<string | null>(existing?.id ?? null);

  async function save() {
    setSaving(true); setErr("");
    try {
      const res = await api.patch(`/cars/leads/${lead.id}/delivery`, d);
      onSaved(res.data.data);
      // Save closes the window (Shreya Cars #3/#11) — except the very first
      // save with "Delivery Note Added" ticked: the file can only be attached
      // once the checklist exists, so stay open for that one upload.
      if (!deliveryId && d.deliveryNoteAdded) { setDeliveryId(res.data.data.id); setSaving(false); return; }
      onClose();
      return;
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  }

  const steps: { key: keyof typeof d; label: string; doneAt?: string }[] = [
    { key: "checkedOut", label: "Check Out", doneAt: existing?.checkedOutAt },
    { key: "documentsAdded", label: "Document Added", doneAt: existing?.documentsAddedAt },
    { key: "deliveryNoteAdded", label: "Delivery Note Added" },
    { key: "deliveryDone", label: "Delivery Done", doneAt: existing?.deliveryDoneAt },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-md mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Delivery Checklist — {lead.name}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}

        <div className="space-y-2 mb-3">
          {steps.map(step => (
            <label key={String(step.key)} className="flex items-center justify-between gap-2" style={{ padding: "8px 10px", borderRadius: 8, background: "var(--bg-hover)", cursor: "pointer" }}>
              <span className="flex items-center gap-2" style={{ fontSize: 12, color: "var(--text-primary)" }}>
                <input type="checkbox" checked={d[step.key] as boolean} onChange={e => setD({ ...d, [step.key]: e.target.checked })} />
                {step.label}
              </span>
              {step.doneAt && <span style={{ fontSize: 10, color: "var(--text-ghost)" }}>{new Date(step.doneAt).toLocaleDateString("en-IN")}</span>}
            </label>
          ))}
        </div>

        <label style={S.label}>Notes</label>
        <textarea style={{ ...S.inp, width: "100%", minHeight: 50, resize: "vertical" } as React.CSSProperties} value={d.notes} onChange={e => setD({ ...d, notes: e.target.value })} />

        {deliveryId ? (
          <div className="mt-3">
            <label style={S.label}>Delivery Note File</label>
            <DocumentsPanel entityType="CAR_DELIVERY" entityId={deliveryId} compact />
          </div>
        ) : (
          <p style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 10 }}>Tick "Delivery Note Added" and save to attach the Delivery Note file.</p>
        )}

        <div className="flex justify-end gap-3 mt-4">
          <button onClick={onClose} style={S.ghost}>{deliveryId ? "Done" : "Cancel"}</button>
          <button onClick={save} disabled={saving} style={S.btn}>{saving ? "Saving…" : "Save Checklist"}</button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Follow-up History — buyer leads, seller leads, and vehicle insurance
// policies all share this one modal. Logging a follow-up here is a real
// history entry (who, what, when), not an overwrite of a single notes
// field — the thing that was actually broken before: opening a lead from
// the Follow-ups tab showed no record of what was discussed last time,
// because there was no "last time," just whatever the most recent edit to
// the one flat notes box happened to leave behind.
// ═══════════════════════════════════════════════════════════════
interface FollowUpActivity {
  id: string; note: string; followUpDate?: string; createdAt: string;
  createdBy?: { id: string; name: string } | null;
}
function FollowUpHistoryModal({ title, listUrl, postUrl, currentFollowUpDate, onClose, onLogged }: {
  title: string; listUrl: string; postUrl: string; currentFollowUpDate?: string;
  onClose: () => void; onLogged?: (nextFollowUpDate?: string) => void;
}) {
  const [activities, setActivities] = useState<FollowUpActivity[]>([]);
  const [loading, setLoading] = useState(true);
  const [note, setNote] = useState("");
  const [followUpDate, setFollowUpDate] = useState(currentFollowUpDate ? currentFollowUpDate.slice(0, 10) : "");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  const load = () => {
    api.get(listUrl).then(r => setActivities(r.data.data.activities ?? [])).catch(() => {}).finally(() => setLoading(false));
  };
  useEffect(load, [listUrl]);

  async function submit() {
    if (!note.trim()) { setErr("Note is required"); return; }
    setSaving(true); setErr("");
    try {
      await api.post(postUrl, { note: note.trim(), followUpDate: followUpDate || undefined });
      onLogged?.(followUpDate || undefined);
      // Logged — close and go back to the list (Shreya Cars #3/#11).
      onClose();
      return;
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-lg mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", display: "flex", flexDirection: "column" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Follow-up History — {title}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}

        <div style={{ flexShrink: 0 }}>
          <label style={S.label}>Log this follow-up</label>
          <textarea style={{ ...S.inp, width: "100%", minHeight: 60, resize: "vertical" } as React.CSSProperties}
            placeholder='e.g. "Called, asked to call back tomorrow"' value={note} onChange={e => setNote(e.target.value)} />
          <div className="flex items-end gap-2 mt-2">
            <div style={{ flex: 1 }}>
              <label style={S.label}>Next Follow-up Date</label>
              <input type="date" style={{ ...S.inp, width: "100%" }} value={followUpDate} onChange={e => setFollowUpDate(e.target.value)} />
            </div>
            <button onClick={submit} disabled={saving} style={S.btn}>{saving ? "Logging…" : "Log Follow-up"}</button>
          </div>
        </div>

        <div style={{ marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--border)", overflowY: "auto", flex: 1 }}>
          <p style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 8 }}>
            History {activities.length > 0 ? `(${activities.length})` : ""}
          </p>
          {loading ? (
            <p style={{ fontSize: 12, color: "var(--text-ghost)" }}>Loading…</p>
          ) : activities.length === 0 ? (
            <p style={{ fontSize: 12, color: "var(--text-ghost)" }}>No follow-ups logged yet.</p>
          ) : (
            <div className="space-y-3">
              {activities.map(a => (
                <div key={a.id} style={{ padding: "8px 10px", borderRadius: 8, background: "var(--bg-hover)" }}>
                  <div style={{ fontSize: 13, color: "var(--text-primary)", whiteSpace: "pre-wrap" }}>{a.note}</div>
                  <div style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 4 }}>
                    <strong style={{ color: "var(--text-secondary)" }}>{a.createdBy?.name ?? "Unknown"}</strong>
                    {" · "}{new Date(a.createdAt).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" })}
                    {a.followUpDate && <> · next follow-up set to {new Date(a.followUpDate).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}</>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex justify-end mt-4" style={{ flexShrink: 0 }}>
          <button onClick={onClose} style={S.ghost}>Close</button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// WhatsApp — opens the chat with a lead in the business's own WhatsApp
// (WhatsApp Web on a computer, the app on a phone) with a ready message
// filled in, and logs it as a follow-up on the lead. No Meta API: they stay
// logged in to their existing WhatsApp Business number, so there are no
// templates, 24-hour window or per-message charges.
// ═══════════════════════════════════════════════════════════════

// Lead phones are mostly bare 10-digit Indian mobiles; WhatsApp needs the
// country code. null = nothing dialable, so no WhatsApp button is shown.
function whatsAppNumber(phone?: string): string | null {
  const d = (phone ?? "").replace(/\D/g, "");
  if (d.length === 10) return `91${d}`;
  if (d.length === 11 && d.startsWith("0")) return `91${d.slice(1)}`;
  return d.length > 10 ? d : null;
}

// Imported names and cars are often ALL CAPS — "Hi SARANG" reads as
// shouting in a chat. Short all-caps words in a car name (MG, BMW, A4, I20)
// are left alone.
function tidyCase(s: string, keepShortWords = true): string {
  if (s !== s.toUpperCase()) return s;
  return s.split(/\s+/).map(w => (keepShortWords && w.length <= 3) ? w : w.charAt(0) + w.slice(1).toLowerCase()).join(" ");
}

type WhatsAppVars = { name: string; car: string; sender: string; org: string };
// "Hi Sarang, this is Bhavna from Shreya Cars."
const greeting = (v: WhatsAppVars) => `Hi ${v.name}, this is ${v.sender ? `${v.sender} from ${v.org}` : v.org}.`;
const WHATSAPP_MESSAGES: Record<"BUYER" | "SELLER", { key: string; label: string; text: (v: WhatsAppVars) => string }[]> = {
  BUYER: [
    { key: "first", label: "First message", text: v => `${greeting(v)} Thank you for your enquiry${v.car ? ` about the ${v.car}` : ""}. Can I share the details and photos with you here?` },
    { key: "followup", label: "Follow-up", text: v => `${greeting(v)} Just checking in${v.car ? ` about the ${v.car}` : ""} — are you still looking? Happy to share more options in your budget.` },
    { key: "testdrive", label: "Test drive / visit", text: v => `${greeting(v)} Would you like to come for a test drive${v.car ? ` of the ${v.car}` : ""}? Tell me a day and time that suits you and I'll arrange it.` },
    { key: "blank", label: "Blank", text: () => "" },
  ],
  SELLER: [
    { key: "first", label: "First message", text: v => `${greeting(v)} Thank you for reaching out about selling your ${v.car || "car"}. Could you share a few photos, the kms driven and your expected price?` },
    { key: "followup", label: "Follow-up", text: v => `${greeting(v)} Following up about your ${v.car || "car"} — are you still planning to sell? We can arrange a quick inspection whenever it suits you.` },
    { key: "inspection", label: "Inspection", text: v => `${greeting(v)} We'd like to inspect your ${v.car || "car"}. Please share a convenient day, time and location.` },
    { key: "blank", label: "Blank", text: () => "" },
  ],
};

const WA_MODE_KEY = "bos-whatsapp-mode";

function WhatsAppChip({ lead, onClick }: { lead: CarLead; onClick: (lead: CarLead) => void }) {
  if (lead.isDoNotCall || !whatsAppNumber(lead.phone)) return null;
  return (
    <button onClick={e => { e.stopPropagation(); onClick(lead); }} title={`Chat with ${lead.name} on WhatsApp`}
      style={{ background: "#16a34a", border: "none", color: "#fff", padding: "3px 8px", borderRadius: 6, cursor: "pointer", fontWeight: 600, fontSize: 11, display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
      <MessageCircle size={11} /> WhatsApp
    </button>
  );
}

function WhatsAppModal({ lead, onClose, onLogged }: { lead: CarLead; onClose: () => void; onLogged?: () => void }) {
  const { user, activeOrg } = useAuthStore();
  const number = whatsAppNumber(lead.phone);
  const vars: WhatsAppVars = {
    name: tidyCase(lead.name.trim().split(/\s+/)[0] ?? "", false),
    car: tidyCase([lead.interestedMake, lead.interestedModel].filter(Boolean).join(" ")),
    // A generic login name such as "Sales 1" isn't a person's name: greet as
    // the business ("this is Shreya Cars") instead of "this is Sales".
    sender: /^sales\s*\d*$/i.test((user?.name ?? "").trim()) ? "" : tidyCase((user?.name ?? "").trim().split(/\s+/)[0] ?? "", false),
    org: activeOrg?.name ?? "our showroom",
  };
  const options = WHATSAPP_MESSAGES[lead.leadType === "SELLER" ? "SELLER" : "BUYER"];
  const [choice, setChoice] = useState(options[0].key);
  const [text, setText] = useState(() => options[0].text(vars));
  const [followUpDate, setFollowUpDate] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  // Where chats open on this computer. WhatsApp Web can't be reused: it
  // sends a Cross-Origin-Opener-Policy header that detaches the tab from this
  // page, so every click opened ANOTHER WhatsApp Web tab (Shreya Cars #4).
  // The installed WhatsApp Desktop app (whatsapp:// link) opens each chat in
  // the same window, so that's the default on a computer; remembered per
  // device, with WhatsApp Web as the fallback.
  const onPhone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const [mode, setModeState] = useState<"app" | "web">(() => (onPhone || localStorage.getItem(WA_MODE_KEY) === "web") ? "web" : "app");
  const setMode = (m: "app" | "web") => { setModeState(m); localStorage.setItem(WA_MODE_KEY, m); };
  // App launch in progress → "launching"; no sign of it after 3s → "missing".
  const [appState, setAppState] = useState<"idle" | "launching" | "missing">("idle");
  const logged = useRef(false);
  const cleanup = useRef<() => void>(() => {});
  useEffect(() => () => cleanup.current(), []);

  const message = text.trim();
  const webUrl = onPhone
    ? `https://wa.me/${number}${message ? `?text=${encodeURIComponent(message)}` : ""}`
    : `https://web.whatsapp.com/send?phone=${number}${message ? `&text=${encodeURIComponent(message)}` : ""}`;
  const appUrl = `whatsapp://send?phone=${number}${message ? `&text=${encodeURIComponent(message)}` : ""}`;

  // Saves the message to the lead's follow-up history — once, however many
  // times the chat is (re)opened from this window.
  async function logIt(): Promise<boolean> {
    if (logged.current) return true;
    setSaving(true); setErr("");
    try {
      await api.post(`/cars/leads/${lead.id}/activities`, {
        note: message ? `WhatsApp message:\n${message}` : "Opened WhatsApp chat",
        followUpDate: followUpDate || undefined,
      });
      logged.current = true;
      onLogged?.();
      return true;
    } catch (e) {
      setErr(`WhatsApp opened, but saving this as a follow-up failed: ${getApiError(e)}`);
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function openWeb() {
    if (!number) return;
    cleanup.current();
    // Opened before any await — browsers block a window opened after one.
    const win = window.open(webUrl, onPhone ? "_blank" : "bos-whatsapp");
    if (win) win.opener = null;
    if (await logIt()) onClose();
  }

  function openApp() {
    if (!number) return;
    cleanup.current();
    // A link click inside the button press, so the browser hands the
    // whatsapp:// link to the installed app ("Open WhatsApp?" — tick "Always
    // allow" once). The page keeps running; nothing navigates away.
    const a = document.createElement("a");
    a.href = appUrl;
    a.rel = "noopener";
    a.click();
    setAppState("launching");
    // The app taking focus blurs this window — that's the signal it opened.
    const done = () => { cleanup.current(); void logIt().then(ok => { if (ok) onClose(); }); };
    const onHide = () => { if (document.visibilityState === "hidden") done(); };
    window.addEventListener("blur", done);
    document.addEventListener("visibilitychange", onHide);
    const timer = window.setTimeout(() => setAppState(st => st === "launching" ? "missing" : st), 3000);
    cleanup.current = () => {
      window.removeEventListener("blur", done);
      document.removeEventListener("visibilitychange", onHide);
      window.clearTimeout(timer);
    };
  }

  function openChat() {
    if (mode === "app") openApp(); else void openWeb();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-lg mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold flex items-center gap-2" style={{ color: "var(--text-primary)" }}>
            <MessageCircle size={15} style={{ color: "#16a34a" }} /> WhatsApp — {lead.name}
          </h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}

        <div style={{ fontSize: 12, color: "var(--text-ghost)", marginBottom: 12 }} className="flex items-center gap-1">
          <Phone size={11} /> +{number}
        </div>

        <label style={S.label}>Message</label>
        <div className="flex flex-wrap gap-2 mb-2">
          {options.map(o => (
            <button key={o.key} onClick={() => { setChoice(o.key); setText(o.text(vars)); }}
              style={{ ...S.ghost, padding: "4px 10px", fontSize: 11, ...(choice === o.key ? { background: "#16a34a", borderColor: "#16a34a", color: "#fff" } : {}) }}>
              {o.label}
            </button>
          ))}
        </div>
        <textarea style={{ ...S.inp, width: "100%", minHeight: 110, resize: "vertical" } as React.CSSProperties}
          placeholder="Type a message, or leave blank to just open the chat" value={text} onChange={e => setText(e.target.value)} />

        <div style={{ marginTop: 10 }}>
          <label style={S.label}>Next Follow-up Date (optional)</label>
          <input type="date" style={{ ...S.inp, width: "100%" }} value={followUpDate} onChange={e => setFollowUpDate(e.target.value)} />
        </div>

        {!onPhone && (
          <div style={{ marginTop: 12 }}>
            <label style={S.label}>Open chats in (this computer)</label>
            <div className="flex gap-2">
              {([["app", "WhatsApp app"], ["web", "WhatsApp Web"]] as const).map(([m, label]) => (
                <button key={m} onClick={() => { setMode(m); setAppState("idle"); cleanup.current(); }}
                  style={{ ...S.ghost, padding: "4px 10px", fontSize: 11, ...(mode === m ? { background: "#16a34a", borderColor: "#16a34a", color: "#fff" } : {}) }}>
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}

        {appState === "missing" && (
          <div style={{ marginTop: 10, padding: "8px 12px", borderRadius: 8, background: "rgba(250,204,21,0.08)", border: "1px solid rgba(250,204,21,0.3)", fontSize: 11, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            WhatsApp app didn't open? It may not be installed on this computer — install <a href="https://www.whatsapp.com/download" target="_blank" rel="noreferrer" style={{ color: "#16a34a", fontWeight: 600 }}>WhatsApp Desktop</a> (log in once with the business phone), or use WhatsApp Web.
            <div className="flex gap-2 mt-2">
              <button onClick={openApp} style={{ ...S.ghost, padding: "4px 10px", fontSize: 11 }}>Try the app again</button>
              <button onClick={() => { setMode("web"); void openWeb(); }} style={{ ...S.ghost, padding: "4px 10px", fontSize: 11 }}>Use WhatsApp Web instead</button>
            </div>
          </div>
        )}

        <p style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 12, lineHeight: 1.5 }}>
          {onPhone
            ? "Opens this chat in WhatsApp with the message ready — check it and press send there."
            : mode === "app"
              ? "Opens this chat in the WhatsApp app on this computer, in the same window every time, with the message ready — check it and press send there. The first time, the browser asks to open WhatsApp: tick \"Always allow\"."
              : "Opens this chat in WhatsApp Web with the message ready. WhatsApp Web opens a new tab each time — close the old one, or switch to the WhatsApp app above to keep one window."}
          {" "}The message is saved to this lead's follow-up history.
        </p>

        <div className="flex justify-end gap-2 mt-4">
          <button onClick={onClose} style={S.ghost}>Cancel</button>
          <button onClick={openChat} disabled={saving || !number || appState === "launching"} style={{ ...S.btn, background: "#16a34a" }}>
            <MessageCircle size={12} /> {saving ? "Saving…" : appState === "launching" ? "Opening…" : "Open WhatsApp"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Import CSV modal
// ═══════════════════════════════════════════════════════════════
// Same exact header/example row shown inside each Import CSV modal — kept as
// one constant per format so the downloadable template can never drift out
// of sync with what Import actually expects. Every header here is a real
// column bulkImportCarLeads recognizes (see FIELD_ALIASES / BUYER_LEAD_EXTRA_
// FIELDS / SELLER_LEAD_EXTRA_FIELDS in cars.controller.ts) — not just the
// handful of core CarLead columns, so the full buyer (25-field) / seller
// (37-field) sheet a dealership actually tracks round-trips through
// Export Format -> edit -> Import CSV without losing any column.
const BUYER_LEAD_CSV_TEMPLATE = `Name,Phone,Alternate Number,Email,City,Make,Model,Variant,New/Used,Purchase Type,Fuel Type,Transmission,Body Type,Budget Min,Budget Max,Down Payment,Exchange,Specific Choice,Decision Maker,Status,Lead Source,Assigned Salesperson,Expected Purchase Date,Enquiry Date,Notes
Raj Patel,9876543210,9876500000,raj@abc.com,Pune,Maruti Suzuki,Swift,ZXi,New,Cash,Petrol,Manual,Hatchback,600000,800000,50000,No,No,Yes,HOT,Walk In,Priya Sales,15/10/2026,01/10/2026,Interested in white color`;
const SELLER_LEAD_CSV_TEMPLATE = `Name,Phone,Alternate Number,Email,City,Area,Lead ID,Campaign Name,Make,Model,Variant,Registration Number,Manufacturing Year,Registration Year,Registration Month,Colour,Fuel Type,Transmission,Kilometres,Owners,RTO,Insurance Valid Till,Insurance Type,Insurance Company,Loan / Hypothecation,Finance Company,Loan Outstanding,Service History,Repair Estimate,Budget Min,Budget Max,Expected Retail Selling Price,Status,Lead Source,Assigned Salesperson,Enquiry Date,Notes
Priya Singh,9123456789,9123400000,priya@abc.com,Mumbai,Andheri,LEAD001,Diwali Offer,Hyundai,Creta,SX,MH12AB1234,2019,2019,March,White,Petrol,Manual,45000,1,Andheri RTO,15/03/2027,Comprehensive,ICICI Lombard,No,,0,Regular service done,Minor scratch on bumper,700000,800000,750000,WARM,Referral,Priya Sales,20/10/2026,Wants quick sale`;
const VEHICLE_CSV_TEMPLATE = `name,mob number,reg no,date of reg,address,eng no,chassis no,make,model/var,fuel,ins type,ins co name,idv,od,ncb,prem,expiry/reni,payment mode,sharing\nRaj Patel,9876543210,MH12AB1234,2019-03-14,Pune,EN123,CH456,Maruti Suzuki,Swift,Petrol,Comprehensive,ICICI Lombard,450000,8000,20,9500,2026-03-14,Online,NA`;

function downloadCsvTemplate(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function parseCsvText(csvText: string): Record<string, string>[] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  const text = csvText.replace(/^\uFEFF/, "");

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"' && field.length === 0) {
      quoted = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
    } else if (char === "\r" || char === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      if (char === "\r" && text[i + 1] === "\n") i++;
    } else {
      field += char;
    }
  }

  if (quoted) throw new Error("CSV contains an unclosed quoted field.");
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  const headers = records.shift()?.map(h => h.trim().toLowerCase()) ?? [];
  return records
    .filter(values => values.some(value => value.trim() !== ""))
    .map(values => {
      const row: Record<string, string> = {};
      headers.forEach((header, i) => { row[header] = values[i]?.trim() ?? ""; });
      return row;
    });
}

function ImportModal({ leadType, onClose, onImported }: { leadType: "BUYER" | "SELLER"; onClose: () => void; onImported: () => void }) {
  const [csvText, setCsvText] = useState("");
  const [fileName, setFileName] = useState("");
  const [fileRows, setFileRows] = useState<Record<string, any>[] | null>(null);
  const [fileError, setFileError] = useState("");
  const [result, setResult] = useState<{ created: number; skipped: number; errors: string[] } | null>(null);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const sample = leadType === "SELLER" ? SELLER_LEAD_CSV_TEMPLATE : BUYER_LEAD_CSV_TEMPLATE;

  async function handleFile(file: File) {
    setFileError(""); setFileName(file.name); setFileRows(null);
    try {
      if (file.name.toLowerCase().endsWith(".csv")) {
        const text = await file.text();
        setFileRows(parseCsvText(text));
      } else {
        const XLSX = await import("xlsx");
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: "array", cellDates: true });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" }) as Record<string, any>[];
        // Normalise header casing (e.g. "Name" / "Make") to lowercase keys
        setFileRows(rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim().toLowerCase(), v]))));
      }
    } catch {
      setFileError("Could not read this file. Make sure it's a valid .csv or .xlsx file.");
    }
  }

  async function doImport() {
    let rows = fileRows;
    if (!rows && csvText.trim()) {
      try {
        rows = parseCsvText(csvText);
      } catch (e) {
        setFileError(e instanceof Error ? e.message : "Could not read the CSV file.");
        return;
      }
    }
    if (!rows || rows.length === 0) return;
    setImporting(true);
    const total: { created: number; skipped: number; errors: string[] } = { created: 0, skipped: 0, errors: [] };
    setProgress({ done: 0, total: rows.length });
    try {
      for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
        const batch = rows.slice(i, i + IMPORT_BATCH_SIZE);
        const r = await api.post("/cars/leads/bulk-import", { leads: batch, leadType });
        total.created += r.data.data.created;
        total.skipped += r.data.data.skipped;
        total.errors.push(...r.data.data.errors);
        setProgress({ done: Math.min(i + IMPORT_BATCH_SIZE, rows.length), total: rows.length });
      }
      setResult(total);
      if (total.created > 0) onImported();
    } catch (e: any) {
      total.errors.push(getApiError(e));
      setResult(total);
      if (total.created > 0) onImported();
    }
    setImporting(false);
    setProgress(null);
  }

  const canImport = !!fileRows?.length || !!csvText.trim();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-lg mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Import {leadType === "SELLER" ? "Seller " : "Buyer "}Leads (CSV)</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {result ? (
          <div className="space-y-3">
            <div className="flex gap-3">
              <div className="flex-1 rounded-xl p-4 text-center" style={{ background: "#064e3b", border: "1px solid #065f46" }}>
                <div className="text-3xl font-bold" style={{ color: "#4ade80" }}>{result.created}</div>
                <div className="text-xs" style={{ color: "#6ee7b7" }}>Leads Created</div>
              </div>
              <div className="flex-1 rounded-xl p-4 text-center" style={{ background: "#1e1b4b", border: "1px solid #312e81" }}>
                <div className="text-3xl font-bold" style={{ color: "#818cf8" }}>{result.skipped}</div>
                <div className="text-xs" style={{ color: "#a5b4fc" }}>Skipped (duplicates)</div>
              </div>
            </div>
            {result.errors.length > 0 && <p className="text-xs text-red-400">{result.errors.join(", ")}</p>}
            <button onClick={onClose} style={{ ...S.btn, width: "100%", justifyContent: "center" }}>Done</button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-[11px]" style={{ color: "var(--text-ghost)" }}>
              Works with your own sheet's column names, not just these — Name/Contact/Requirement/Budget/Hot are recognized under many common aliases (e.g. "Contact" or "Mobile" both work as phone), and a full dealership enquiry sheet (Customer Name, WhatsApp Number, City, Lead Source, Assigned Salesperson, Make, Model, Variant, Budget Minimum/Maximum, Down Payment, Exchange, Decision Maker, Enquiry Date, etc.) is recognized directly. Assigned Salesperson is matched to an existing team member by name. Budget ranges like "5-6lac" are parsed automatically when there's no separate Min/Max column. Any column that isn't recognized is still kept — added to that lead's notes instead of being dropped.
            </p>

            <div>
              <label style={S.label}>Upload a File (.csv or .xlsx)</label>
              <label style={{ ...S.ghost, width: "100%", justifyContent: "center", cursor: "pointer", padding: "14px" }}>
                <Upload style={{ width: 14, height: 14 }} />
                {fileName || "Choose a CSV or Excel file…"}
                <input type="file" accept=".csv,.xlsx,.xls" style={{ display: "none" }}
                  onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); }} />
              </label>
              {fileError && <p style={{ fontSize: 11, color: "#f87171", marginTop: 4 }}>{fileError}</p>}
              {fileRows && <p style={{ fontSize: 11, color: "#4ade80", marginTop: 4 }}>{fileRows.length} row{fileRows.length !== 1 ? "s" : ""} ready to import</p>}
            </div>

            <div className="flex items-center gap-3">
              <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
              <span style={{ fontSize: 11, color: "var(--text-ghost)" }}>or paste CSV text</span>
              <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
            </div>
            <div className="rounded-lg p-3 font-mono text-[10px]" style={{ background: "#0f172a", color: "#4ade80", overflowX: "auto", whiteSpace: "pre" }}>{sample}</div>
            <textarea style={{ ...S.inp, width: "100%", resize: "vertical", minHeight: 100, fontFamily: "monospace", fontSize: 11 } as React.CSSProperties} value={csvText} onChange={e => { setCsvText(e.target.value); setFileRows(null); setFileName(""); }} placeholder={sample} />

            {progress && (
              <div>
                <div style={{ height: 6, borderRadius: 99, background: "var(--bg-hover)", overflow: "hidden" }}>
                  <div style={{ height: "100%", width: `${Math.round((progress.done / progress.total) * 100)}%`, background: "#0ea5e9", transition: "width 0.2s" }} />
                </div>
                <p style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 4 }}>Importing {progress.done.toLocaleString()} of {progress.total.toLocaleString()} rows…</p>
              </div>
            )}
            <div className="flex justify-end gap-3">
              <button onClick={onClose} style={S.ghost}>Cancel</button>
              <button onClick={doImport} disabled={importing || !canImport} style={S.btn}><Upload style={{ width: 12, height: 12 }} />{importing ? "Importing…" : "Import"}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Import Vehicles & Insurance (CSV) — mirrors ImportModal above, matches the
// client's own sheet: NAME, MOB NUMBER, REG NO, DATE OF REG, ADDRESS, ENG NO,
// CHASSIS NO, MAKE, MODEL/VAR, FUEL, INS TYPE, INS CO NAME, IDV, OD, NCB,
// PREM, EXPIRY/RENEWAL, PAYMENT MODE, SHARING.
// ═══════════════════════════════════════════════════════════════
// Rows per request — keeps each request's JSON payload small and fast enough
// to finish well inside any request timeout. A file with more rows than this
// is sent as several sequential requests instead of one huge one, which is
// what large (thousands-of-rows) sheets were actually failing on before.
const IMPORT_BATCH_SIZE = 1000;

function VehicleImportModal({ onClose, onImported }: { onClose: () => void; onImported: () => void }) {
  const [csvText, setCsvText] = useState("");
  const [fileName, setFileName] = useState("");
  const [fileRows, setFileRows] = useState<Record<string, any>[] | null>(null);
  const [fileError, setFileError] = useState("");
  const [result, setResult] = useState<{ created: number; skipped: number; errors: string[] } | null>(null);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const sample = VEHICLE_CSV_TEMPLATE;

  async function handleFile(file: File) {
    setFileError(""); setFileName(file.name); setFileRows(null);
    try {
      if (file.name.toLowerCase().endsWith(".csv")) {
        const text = await file.text();
        setFileRows(parseCsvText(text));
      } else {
        const XLSX = await import("xlsx");
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: "array", cellDates: true });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" }) as Record<string, any>[];
        setFileRows(rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim().toLowerCase(), v]))));
      }
    } catch {
      setFileError("Could not read this file. Make sure it's a valid .csv or .xlsx file.");
    }
  }

  async function doImport() {
    let rows = fileRows;
    if (!rows && csvText.trim()) {
      try {
        rows = parseCsvText(csvText);
      } catch (e) {
        setFileError(e instanceof Error ? e.message : "Could not read the CSV file.");
        return;
      }
    }
    if (!rows || rows.length === 0) return;
    setImporting(true);
    const total: { created: number; skipped: number; errors: string[] } = { created: 0, skipped: 0, errors: [] };
    setProgress({ done: 0, total: rows.length });
    try {
      for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
        const batch = rows.slice(i, i + IMPORT_BATCH_SIZE);
        const r = await api.post("/cars/vehicles/bulk-import", { vehicles: batch });
        total.created += r.data.data.created;
        total.skipped += r.data.data.skipped;
        total.errors.push(...r.data.data.errors);
        setProgress({ done: Math.min(i + IMPORT_BATCH_SIZE, rows.length), total: rows.length });
      }
      setResult(total);
      if (total.created > 0) onImported();
    } catch (e: any) {
      // Whatever succeeded in earlier batches before this one failed is real
      // and already saved — surface both instead of implying nothing happened.
      total.errors.push(getApiError(e));
      setResult(total);
      if (total.created > 0) onImported();
    }
    setImporting(false);
    setProgress(null);
  }

  const canImport = !!fileRows?.length || !!csvText.trim();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-lg mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Import Vehicles & Insurance (CSV)</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {result ? (
          <div className="space-y-3">
            <div className="flex gap-3">
              <div className="flex-1 rounded-xl p-4 text-center" style={{ background: "#064e3b", border: "1px solid #065f46" }}>
                <div className="text-3xl font-bold" style={{ color: "#4ade80" }}>{result.created}</div>
                <div className="text-xs" style={{ color: "#6ee7b7" }}>Vehicles Created</div>
              </div>
              <div className="flex-1 rounded-xl p-4 text-center" style={{ background: "#1e1b4b", border: "1px solid #312e81" }}>
                <div className="text-3xl font-bold" style={{ color: "#818cf8" }}>{result.skipped}</div>
                <div className="text-xs" style={{ color: "#a5b4fc" }}>Skipped (duplicates)</div>
              </div>
            </div>
            {result.errors.length > 0 && <p className="text-xs text-red-400">{result.errors.join(", ")}</p>}
            <button onClick={onClose} style={{ ...S.btn, width: "100%", justifyContent: "center" }}>Done</button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-[11px]" style={{ color: "var(--text-ghost)" }}>
              Works with your own sheet's column names — NAME, MOB NUMBER, REG NO, DATE OF REG, ADDRESS, ENG NO, CHASSIS NO, MAKE, MODEL/VAR, FUEL, INS TYPE, INS CO NAME, IDV, OD, NCB, PREM, EXPIRY/RENEWAL, PAYMENT MODE, SHARING are all recognized. Each row becomes a Sold vehicle (with its owner) plus its insurance policy, if a provider and expiry date are present. Any unrecognized column is kept in Notes instead of being dropped. Cells that say "NA" are treated as blank.
            </p>

            <div>
              <label style={S.label}>Upload a File (.csv or .xlsx)</label>
              <label style={{ ...S.ghost, width: "100%", justifyContent: "center", cursor: "pointer", padding: "14px" }}>
                <Upload style={{ width: 14, height: 14 }} />
                {fileName || "Choose a CSV or Excel file…"}
                <input type="file" accept=".csv,.xlsx,.xls" style={{ display: "none" }}
                  onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); }} />
              </label>
              {fileError && <p style={{ fontSize: 11, color: "#f87171", marginTop: 4 }}>{fileError}</p>}
              {fileRows && <p style={{ fontSize: 11, color: "#4ade80", marginTop: 4 }}>{fileRows.length} row{fileRows.length !== 1 ? "s" : ""} ready to import</p>}
            </div>

            <div className="flex items-center gap-3">
              <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
              <span style={{ fontSize: 11, color: "var(--text-ghost)" }}>or paste CSV text</span>
              <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
            </div>
            <div className="rounded-lg p-3 font-mono text-[10px]" style={{ background: "#0f172a", color: "#4ade80", overflowX: "auto", whiteSpace: "pre" }}>{sample}</div>
            <textarea style={{ ...S.inp, width: "100%", resize: "vertical", minHeight: 100, fontFamily: "monospace", fontSize: 11 } as React.CSSProperties} value={csvText} onChange={e => { setCsvText(e.target.value); setFileRows(null); setFileName(""); }} placeholder={sample} />

            {progress && (
              <div>
                <div style={{ height: 6, borderRadius: 99, background: "var(--bg-hover)", overflow: "hidden" }}>
                  <div style={{ height: "100%", width: `${Math.round((progress.done / progress.total) * 100)}%`, background: "#0ea5e9", transition: "width 0.2s" }} />
                </div>
                <p style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 4 }}>Importing {progress.done.toLocaleString()} of {progress.total.toLocaleString()} rows…</p>
              </div>
            )}
            <div className="flex justify-end gap-3">
              <button onClick={onClose} style={S.ghost}>Cancel</button>
              <button onClick={doImport} disabled={importing || !canImport} style={S.btn}><Upload style={{ width: 12, height: 12 }} />{importing ? "Importing…" : "Import"}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Convert Lead → Sale (creates Vehicle + first Insurance policy)
// ═══════════════════════════════════════════════════════════════
function ConvertModal({ lead, onClose, onConverted }: { lead: CarLead; onClose: () => void; onConverted: () => void }) {
  const [v, setV] = useState({
    make: lead.interestedMake ?? "", model: lead.interestedModel ?? "", variant: "", year: "",
    registrationNo: "", chassisNo: "", color: "", odometer: "", fuelType: "", transmission: "",
    salePrice: "", ownerName: lead.name, ownerPhone: lead.phone ?? "", ownerEmail: lead.email ?? "",
  });
  const [addInsurance, setAddInsurance] = useState(true);
  const [ins, setIns] = useState<InsuranceFormState>({ provider: "", policyNumber: "", type: "THIRD_PARTY", startDate: new Date().toISOString().slice(0, 10), endDate: "", premium: "", odAmount: "", sharing: "", source: "", renewedBy: "", nextFollowUpDate: "" });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  async function save() {
    if (!v.make.trim() || !v.model.trim()) { setErr("Make and model are required"); return; }
    if (v.ownerPhone && v.ownerPhone.length !== 10) { setErr("Customer phone must be exactly 10 digits"); return; }
    if (addInsurance && (!ins.provider.trim() || !ins.endDate)) { setErr("Insurance provider and end date are required (or uncheck 'add insurance now')"); return; }
    setSaving(true); setErr("");
    try {
      await api.post(`/cars/leads/${lead.id}/convert`, {
        vehicle: {
          ...v,
          year: v.year ? Number(v.year) : undefined,
          odometer: v.odometer ? Number(v.odometer) : undefined,
          salePrice: v.salePrice ? Number(v.salePrice) : undefined,
        },
        insurance: addInsurance ? { ...ins, premium: ins.premium ? Number(ins.premium) : undefined, odAmount: ins.odAmount ? Number(ins.odAmount) : undefined } : undefined,
      });
      onConverted(); onClose();
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-xl mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Convert to Sale — {lead.name}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}

        <p style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", margin: "0 0 8px" }}>Vehicle Sold</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
          <MakeModelVariantFields make={v.make} model={v.model} variant={v.variant}
            onChange={next => setV({ ...v, ...next })} />
          <div><label style={S.label}>Year</label><YearSelect value={v.year} onChange={year => setV({ ...v, year })} /></div>
          <div><label style={S.label}>Registration No.</label><input style={{ ...S.inp, width: "100%" }} value={v.registrationNo} onChange={e => setV({ ...v, registrationNo: e.target.value })} /></div>
          <div><label style={S.label}>Chassis No.</label><input style={{ ...S.inp, width: "100%" }} value={v.chassisNo} onChange={e => setV({ ...v, chassisNo: e.target.value })} /></div>
          <div><label style={S.label}>Color</label><input style={{ ...S.inp, width: "100%" }} value={v.color} onChange={e => setV({ ...v, color: e.target.value })} /></div>
          <div><label style={S.label}>Odometer (km)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={v.odometer} onChange={e => setV({ ...v, odometer: e.target.value })} /></div>
          <div><label style={S.label}>Fuel Type</label><RememberingMultiSelect kind="fuel" value={v.fuelType} base={FUEL_TYPES} placeholder="Select fuel type(s)…" onChange={fuelType => setV({ ...v, fuelType })} /></div>
          <div><label style={S.label}>Transmission</label><RememberingMultiSelect kind="transmission" value={v.transmission} base={TRANSMISSION_TYPES} placeholder="Select transmission(s)…" onChange={transmission => setV({ ...v, transmission })} /></div>
          <div><label style={S.label}>Sale Price (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={v.salePrice} onChange={e => setV({ ...v, salePrice: e.target.value })} /></div>
          <div><label style={S.label}>Customer Name</label><input style={{ ...S.inp, width: "100%" }} value={v.ownerName} onChange={e => setV({ ...v, ownerName: sanitizeAlpha(e.target.value) })} /></div>
          <div><label style={S.label}>Customer Phone</label><input style={{ ...S.inp, width: "100%" }} inputMode="numeric" value={v.ownerPhone} onChange={e => setV({ ...v, ownerPhone: sanitizeDigits10(e.target.value) })} /></div>
          <div><label style={S.label}>Customer Email</label><input style={{ ...S.inp, width: "100%" }} value={v.ownerEmail} onChange={e => setV({ ...v, ownerEmail: e.target.value })} /></div>
        </div>

        <label className="flex items-center gap-2 mb-3" style={{ fontSize: 12, color: "var(--text-secondary)", cursor: "pointer" }}>
          <input type="checkbox" checked={addInsurance} onChange={e => setAddInsurance(e.target.checked)} />
          Record their (third-party) insurance now
        </label>
        {addInsurance && <InsuranceFields value={ins} onChange={setIns} />}

        <div className="flex justify-end gap-3 mt-4">
          <button onClick={onClose} style={S.ghost}>Cancel</button>
          <button onClick={save} disabled={saving} style={S.btn}>{saving ? "Saving…" : "Confirm Sale"}</button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Add Insurance Renewal modal
// ═══════════════════════════════════════════════════════════════
// Doubles as both "Add Insurance" and "Edit Insurance" — pass `existing` to
// edit (PATCHes /cars/insurance/:id, an endpoint that already existed on the
// backend but had no UI wired to it) or omit it to add a new policy.
function InsuranceModal({ vehicle, existing, onClose, onSaved }: { vehicle: Vehicle; existing?: Insurance; onClose: () => void; onSaved: () => void }) {
  const [ins, setIns] = useState<InsuranceFormState>({
    provider: existing?.provider ?? "", policyNumber: existing?.policyNumber ?? "",
    type: existing?.type ?? "THIRD_PARTY",
    startDate: existing?.startDate ? existing.startDate.slice(0, 10) : new Date().toISOString().slice(0, 10),
    endDate: existing?.endDate ? existing.endDate.slice(0, 10) : "",
    premium: existing?.premium?.toString() ?? "",
    odAmount: existing?.odAmount?.toString() ?? "", sharing: existing?.sharing ?? "",
    source: existing?.source ?? "", renewedBy: existing?.renewedBy ?? "",
    nextFollowUpDate: existing?.nextFollowUpDate ? existing.nextFollowUpDate.slice(0, 10) : "",
  });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  async function save() {
    if (!ins.provider.trim() || !ins.endDate) { setErr("Provider and end date are required"); return; }
    setSaving(true); setErr("");
    try {
      const payload = { ...ins, premium: ins.premium ? Number(ins.premium) : undefined, odAmount: ins.odAmount ? Number(ins.odAmount) : undefined };
      if (existing) await api.patch(`/cars/insurance/${existing.id}`, payload);
      else await api.post(`/cars/vehicles/${vehicle.id}/insurance`, payload);
      onSaved(); onClose();
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-end car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-md mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>{existing ? "Edit" : "Add"} Insurance — {vehicle.make} {vehicle.model}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}
        <InsuranceFields value={ins} onChange={setIns} />
        <div className="flex justify-end gap-3 mt-4">
          <button onClick={onClose} style={S.ghost}>Cancel</button>
          <button onClick={save} disabled={saving} style={S.btn}>{saving ? "Saving…" : existing ? "Save Changes" : "Save Policy"}</button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Pre-order — a customer wants a specific car that isn't in stock right
// now. Deliberately a separate, much simpler modal from LeadModal rather
// than a third branch bolted onto it — none of LeadModal's buyer/seller
// process machinery (stage pipeline, test drive, booking, delivery,
// convert-to-vehicle) applies here; this is just "note what they want and
// how long they'll wait," stored as a CarLead with leadType PRE_ORDER,
// reusing its existing Buyer-shaped intake fields (interestedMake/Model,
// fuelPreferences, etc.) rather than adding new columns for the same data.
// ═══════════════════════════════════════════════════════════════
function PreOrderModal({ lead, onClose, onSaved }: { lead: CarLead | null; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    name: lead?.name ?? "", phone: lead?.phone ?? "", location: lead?.location ?? "", email: lead?.email ?? "",
    interestedMake: lead?.interestedMake ?? "", interestedModel: lead?.interestedModel ?? "", variant: lead?.variant ?? "",
    fuelPreferences: lead?.fuelPreferences?.join(", ") ?? "", transmissionPreferences: lead?.transmissionPreferences?.join(", ") ?? "",
    preferredYearFrom: lead?.preferredYearFrom?.toString() ?? "", preferredYearTo: lead?.preferredYearTo?.toString() ?? "",
    colorPreference: lead?.colorPreference ?? "", budgetRangeText: lead?.budgetRangeText ?? "",
    purchasePlan: lead?.purchasePlan ?? "", notes: lead?.notes ?? "",
    assignedToId: lead?.assignedToId ?? "", assignedToLabel: lead?.assignedToLabel ?? "",
  });
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [assigneeLabels, setAssigneeLabels] = useState<string[]>([]);
  const [assigneeLoad, setAssigneeLoad] = useState<AssigneeLoadState>("loading");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    loadAssigneeOptions({ employees: setEmployees, labels: setAssigneeLabels, state: setAssigneeLoad });
  }, []);

  function retryAssignees() {
    setAssigneeLoad("loading");
    loadAssigneeOptions({ employees: setEmployees, labels: setAssigneeLabels, state: setAssigneeLoad });
  }

  async function addAssigneeLabel(name: string) {
    const r = await api.post("/cars/assignee-labels", { name });
    setAssigneeLabels(r.data.data ?? []);
  }

  const customCatalog = useCustomCatalog();
  const makeOptions = mergeOptions(VEHICLE_MAKES, customCatalog.makes);
  const selectedMakes = form.interestedMake ? form.interestedMake.split(",").map(s => s.trim()).filter(Boolean) : [];
  const modelOptions = mergeOptions(Array.from(new Set(selectedMakes.flatMap(m => modelsForMake(m)))), customModelsFor(customCatalog, selectedMakes));
  const selectedModels = form.interestedModel ? form.interestedModel.split(",").map(s => s.trim()).filter(Boolean) : [];
  const variantOptions = mergeOptions(Array.from(new Set(selectedMakes.flatMap(mk => selectedModels.flatMap(md => variantsForModel(mk, md))))), customVariantsFor(customCatalog, selectedModels));

  // Share-with-other-dealers copy — deliberately leaves out name, phone and
  // budget (what you'd ask another dealer to help find, without handing
  // them your customer's contact info or what they're willing to pay).
  function copyDetails() {
    const lines = [
      [form.interestedMake, form.interestedModel, form.variant].filter(Boolean).join(" "),
      form.fuelPreferences && `Fuel: ${form.fuelPreferences}`,
      form.transmissionPreferences && `Transmission: ${form.transmissionPreferences}`,
      (form.preferredYearFrom || form.preferredYearTo) && `Year: ${form.preferredYearFrom || "Any"}–${form.preferredYearTo || "Any"}`,
      form.colorPreference && `Color: ${form.colorPreference}`,
      form.location && `Location: ${form.location}`,
      form.purchasePlan && `Wanted: ${PURCHASE_PLANS[form.purchasePlan] || form.purchasePlan}`,
      form.notes && `Notes: ${form.notes}`,
    ].filter(Boolean);
    navigator.clipboard.writeText(lines.join("\n")).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => setErr("Could not copy — your browser blocked clipboard access"));
  }

  async function save() {
    if (!form.name.trim()) { setErr("Name is required"); return; }
    if (form.phone.length !== 10) { setErr("Phone number must be exactly 10 digits"); return; }
    setSaving(true); setErr("");
    try {
      const payload: any = {
        ...form,
        leadType: "PRE_ORDER",
        source: lead?.source || "WALK_IN",
        preferredYearFrom: form.preferredYearFrom ? Number(form.preferredYearFrom) : undefined,
        preferredYearTo: form.preferredYearTo ? Number(form.preferredYearTo) : undefined,
        fuelPreferences: form.fuelPreferences ? form.fuelPreferences.split(",").map(s => s.trim()).filter(Boolean) : undefined,
        transmissionPreferences: form.transmissionPreferences ? form.transmissionPreferences.split(",").map(s => s.trim()).filter(Boolean) : undefined,
        purchasePlan: form.purchasePlan || undefined,
      };
      if (lead) await api.patch(`/cars/leads/${lead.id}`, payload);
      else await api.post("/cars/leads", payload);
      onSaved(); onClose();
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-end car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-lg mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>{lead ? "Edit Pre-order" : "Add Pre-order"}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2"><label style={S.label}>Name *</label><input style={{ ...S.inp, width: "100%" }} value={form.name} onChange={e => setForm({ ...form, name: sanitizeAlpha(e.target.value) })} /></div>
          <div><label style={S.label}>Phone *</label><input style={{ ...S.inp, width: "100%" }} inputMode="numeric" value={form.phone} onChange={e => setForm({ ...form, phone: sanitizeDigits10(e.target.value) })} /></div>
          <div><label style={S.label}>Location</label><input style={{ ...S.inp, width: "100%" }} placeholder="City / area" value={form.location} onChange={e => setForm({ ...form, location: e.target.value })} /></div>
          <div className="sm:col-span-2"><label style={S.label}>Email</label><input style={{ ...S.inp, width: "100%" }} value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} /></div>

          <div className="sm:col-span-2" style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", marginTop: 4, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
            Vehicle Wanted
          </div>
          <div><label style={S.label}>Make</label><MultiCatalogSelect value={form.interestedMake} options={makeOptions} placeholder="Select make(s)…" onChange={v => setForm(f => ({ ...f, interestedMake: v }))} onCustomAdded={v => rememberCustom("make", v)} /></div>
          <div><label style={S.label}>Model</label><MultiCatalogSelect value={form.interestedModel} options={modelOptions} placeholder="Select model(s)…" onChange={v => setForm(f => ({ ...f, interestedModel: v }))} onCustomAdded={v => rememberCustom("model", v, singleParent(selectedMakes))} /></div>
          <div><label style={S.label}>Variant</label><MultiCatalogSelect value={form.variant} options={variantOptions} placeholder="Select variant(s)…" onChange={v => setForm(f => ({ ...f, variant: v }))} onCustomAdded={v => rememberCustom("variant", v, singleParent(selectedModels))} /></div>
          <div><label style={S.label}>Fuel Type</label><RememberingMultiSelect kind="fuel" value={form.fuelPreferences} base={FUEL_TYPES} placeholder="Select fuel type(s)…" onChange={v => setForm({ ...form, fuelPreferences: v })} /></div>
          <div><label style={S.label}>Transmission</label><RememberingMultiSelect kind="transmission" value={form.transmissionPreferences} base={TRANSMISSION_TYPES} placeholder="Select transmission(s)…" onChange={v => setForm({ ...form, transmissionPreferences: v })} /></div>
          <div><label style={S.label}>Color Preference</label><input style={{ ...S.inp, width: "100%" }} value={form.colorPreference} onChange={e => setForm({ ...form, colorPreference: e.target.value })} /></div>
          <div><label style={S.label}>Mfg Year From</label><input type="number" style={{ ...S.inp, width: "100%" }} value={form.preferredYearFrom} onChange={e => setForm({ ...form, preferredYearFrom: e.target.value })} /></div>
          <div><label style={S.label}>Mfg Year To</label><input type="number" style={{ ...S.inp, width: "100%" }} value={form.preferredYearTo} onChange={e => setForm({ ...form, preferredYearTo: e.target.value })} /></div>
          <div><label style={S.label}>Budget</label><input style={{ ...S.inp, width: "100%" }} placeholder="e.g. 6L to 10L" value={form.budgetRangeText} onChange={e => setForm({ ...form, budgetRangeText: e.target.value })} /></div>
          <div>
            <label style={S.label}>Wanted Within</label>
            <select style={{ ...S.inp, width: "100%" }} value={form.purchasePlan} onChange={e => setForm({ ...form, purchasePlan: e.target.value })}>
              <option value="">Select…</option>
              {Object.entries(PURCHASE_PLANS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </div>

          <div className="sm:col-span-2" style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", marginTop: 4, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
            Other
          </div>
          <div>
            <label style={S.label}>Assign To</label>
            <AssignToSelect assignedToId={form.assignedToId} assignedToLabel={form.assignedToLabel}
              employees={employees} labels={assigneeLabels} onAddLabel={addAssigneeLabel}
              loadState={assigneeLoad} onRetry={retryAssignees}
              onChange={next => setForm({ ...form, assignedToId: next.assignedToId ?? "", assignedToLabel: next.assignedToLabel ?? "" })} />
          </div>
          <div className="sm:col-span-2"><label style={S.label}>Notes</label><textarea style={{ ...S.inp, width: "100%", minHeight: 60, resize: "vertical" } as React.CSSProperties} value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} /></div>
        </div>

        <div className="flex justify-between items-center mt-4 flex-wrap gap-2">
          <button type="button" onClick={copyDetails} style={S.ghost}>{copied ? "Copied!" : "Copy Details (no name/phone/budget)"}</button>
          <div className="flex gap-3">
            {lead && (
              <button type="button" onClick={async () => {
                if (!confirm(`Convert "${lead.name}"'s pre-order to a Buyer lead? It'll move to the Buyer Leads section.`)) return;
                setSaving(true); setErr("");
                try {
                  await api.patch(`/cars/leads/${lead.id}`, { leadType: "BUYER" });
                  onSaved(); onClose();
                } catch (e) { setErr(getApiError(e)); }
                setSaving(false);
              }} disabled={saving} style={{ ...S.btn, background: "#16a34a" }}>Converted <ArrowRight size={11} /></button>
            )}
            <button onClick={onClose} style={S.ghost}>Cancel</button>
            <button onClick={save} disabled={saving} style={S.btn}>{saving ? "Saving…" : "Save"}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Add Vehicle (acquisition — independent of any buyer lead)
// ═══════════════════════════════════════════════════════════════
// Doubles as Add Vehicle and Edit Vehicle — pass `vehicle` to edit (PATCHes
// /cars/vehicles/:id, leaving status untouched) or omit it to acquire a new
// one (POSTs, always starting IN_STOCK).
function AddVehicleModal({ employees, lead, vehicle, onClose, onSaved }: { employees: Employee[]; lead?: CarLead | null; vehicle?: Vehicle | null; onClose: () => void; onSaved: () => void }) {
  const [v, setV] = useState({
    make: vehicle?.make ?? lead?.interestedMake ?? "", model: vehicle?.model ?? lead?.interestedModel ?? "",
    variant: vehicle?.variant ?? "", year: vehicle?.year?.toString() ?? "",
    registrationNo: vehicle?.registrationNo ?? "", chassisNo: vehicle?.chassisNo ?? "", engineNo: vehicle?.engineNo ?? "",
    color: vehicle?.color ?? "", odometer: vehicle?.odometer?.toString() ?? "",
    fuelType: vehicle?.fuelType ?? "", transmission: vehicle?.transmission ?? "",
    purchasePrice: vehicle?.purchasePrice?.toString() ?? (lead?.budgetMin ? String(lead.budgetMin) : ""),
    sellerName: vehicle?.sellerName ?? lead?.name ?? "", sellerPhone: vehicle?.sellerPhone ?? lead?.phone ?? "", sellerEmail: vehicle?.sellerEmail ?? lead?.email ?? "",
    purchasedAt: vehicle?.purchasedAt ? vehicle.purchasedAt.slice(0, 10) : new Date().toISOString().slice(0, 10),
    assignedToId: vehicle?.assignedToId ?? "", assignedToLabel: vehicle?.assignedToLabel ?? "", notes: vehicle?.notes ?? "",
    customerType: vehicle?.customerType ?? "NEW", preExistingType: vehicle?.preExistingType ?? "",
    // Post-sale handoff checklist ("becomes a customer" — buyer flow only)
    docSentToRto: vehicle?.docSentToRto ?? false, docSentToRtoAt: vehicle?.docSentToRtoAt?.slice(0, 10) ?? "",
    docDelayChecklistNote: vehicle?.docDelayChecklistNote ?? "",
    addedToInsuranceGateway: vehicle?.addedToInsuranceGateway ?? false, addedToInsuranceGatewayAt: vehicle?.addedToInsuranceGatewayAt?.slice(0, 10) ?? "",
  });
  const isBuyerSale = vehicle?.status === "SOLD" && vehicle?.sourceLead?.leadType === "BUYER";
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [assigneeLabels, setAssigneeLabels] = useState<string[]>([]);

  useEffect(() => {
    api.get("/cars/assignee-labels").then(r => setAssigneeLabels(r.data.data ?? [])).catch(() => {});
  }, []);

  async function addAssigneeLabel(name: string) {
    const r = await api.post("/cars/assignee-labels", { name });
    setAssigneeLabels(r.data.data ?? []);
  }

  async function save() {
    // Make/Model are deliberately not required here — a vehicle can be
    // logged before those details are known and filled in later via Edit.
    if (v.customerType === "PRE_EXISTING" && !v.preExistingType) {
      setErr("Select whether this pre-existing customer is a Buyer or Seller"); return;
    }
    if (v.sellerPhone && v.sellerPhone.length !== 10) { setErr("Customer phone must be exactly 10 digits"); return; }
    setSaving(true); setErr("");
    try {
      const payload: Record<string, unknown> = {
        ...v,
        year: v.year ? Number(v.year) : undefined,
        odometer: v.odometer ? Number(v.odometer) : undefined,
        purchasePrice: v.purchasePrice ? Number(v.purchasePrice) : undefined,
        assignedToId: v.assignedToId || undefined,
        preExistingType: v.customerType === "PRE_EXISTING" ? v.preExistingType : undefined,
      };
      let vehicleId = vehicle?.id;
      if (vehicle) {
        // No `status` here on purpose — editing colour/odometer/etc. on a
        // SOLD vehicle must never silently revert it back to IN_STOCK.
        await api.patch(`/cars/vehicles/${vehicle.id}`, payload);
      } else {
        const res = await api.post("/cars/vehicles", { ...payload, status: "IN_STOCK" });
        vehicleId = res.data.data.id;
      }
      if (lead && vehicleId) {
        // carLeadSchema's zod .default()s re-apply for any field omitted from
        // a PATCH body (partial() only skips re-wrapping fields that already
        // report as optional, which a defaulted field does) — so leadType and
        // source must be sent explicitly here or they'd silently reset to
        // BUYER/OTHER, same convention LeadModal's save() already follows.
        await api.patch(`/cars/leads/${lead.id}`, { status: "CONVERTED", convertedVehicleId: vehicleId, leadType: lead.leadType, source: lead.source });
      }
      onSaved(); onClose();
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-end car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-xl mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>{vehicle ? `Edit Vehicle — ${vehicle.make} ${vehicle.model}` : lead ? `Buy Car — from ${lead.name}` : "Add Vehicle — Bought a Car"}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}

        <p style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", margin: "0 0 8px" }}>Vehicle Details</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
          <MakeModelVariantFields make={v.make} model={v.model} variant={v.variant} required={false}
            onChange={next => setV({ ...v, ...next })} />
          <div><label style={S.label}>Year</label><YearSelect value={v.year} onChange={year => setV({ ...v, year })} /></div>
          <div><label style={S.label}>Registration No.</label><input style={{ ...S.inp, width: "100%" }} value={v.registrationNo} onChange={e => setV({ ...v, registrationNo: e.target.value })} /></div>
          <div><label style={S.label}>Chassis No.</label><input style={{ ...S.inp, width: "100%" }} value={v.chassisNo} onChange={e => setV({ ...v, chassisNo: e.target.value })} /></div>
          <div><label style={S.label}>Engine No.</label><input style={{ ...S.inp, width: "100%" }} value={v.engineNo} onChange={e => setV({ ...v, engineNo: e.target.value })} /></div>
          <div><label style={S.label}>Color</label><input style={{ ...S.inp, width: "100%" }} value={v.color} onChange={e => setV({ ...v, color: e.target.value })} /></div>
          <div><label style={S.label}>Odometer (km)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={v.odometer} onChange={e => setV({ ...v, odometer: e.target.value })} /></div>
          <div><label style={S.label}>Fuel Type</label><RememberingMultiSelect kind="fuel" value={v.fuelType} base={FUEL_TYPES} placeholder="Select fuel type(s)…" onChange={fuelType => setV({ ...v, fuelType })} /></div>
          <div><label style={S.label}>Transmission</label><RememberingMultiSelect kind="transmission" value={v.transmission} base={TRANSMISSION_TYPES} placeholder="Select transmission(s)…" onChange={transmission => setV({ ...v, transmission })} /></div>
        </div>

        <p style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", margin: "0 0 8px" }}>Purchase (who you bought it from)</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
          <div className="col-span-2 sm:col-span-3">
            <label style={S.label}>Customer Type</label>
            <div className="flex gap-2">
              {(["NEW", "PRE_EXISTING"] as const).map(t => (
                <button key={t} type="button" onClick={() => setV({ ...v, customerType: t, preExistingType: t === "NEW" ? "" : v.preExistingType })}
                  style={{ flex: 1, padding: "8px", borderRadius: 8, border: v.customerType === t ? "1px solid #38bdf8" : "1px solid var(--border)", background: v.customerType === t ? "rgba(56,189,248,0.12)" : "var(--bg-hover)", color: v.customerType === t ? "#38bdf8" : "var(--text-secondary)", fontWeight: 600, fontSize: 12, cursor: "pointer" }}>
                  {t === "NEW" ? "New" : "Pre-existing"}
                </button>
              ))}
            </div>
          </div>
          {v.customerType === "PRE_EXISTING" && (
            <div className="col-span-2 sm:col-span-3">
              <label style={S.label}>Pre-existing Customer Is a *</label>
              <div className="flex gap-2">
                {(["BUYER", "SELLER"] as const).map(t => (
                  <button key={t} type="button" onClick={() => setV({ ...v, preExistingType: t })}
                    style={{ flex: 1, padding: "8px", borderRadius: 8, border: v.preExistingType === t ? "1px solid #38bdf8" : "1px solid var(--border)", background: v.preExistingType === t ? "rgba(56,189,248,0.12)" : "var(--bg-hover)", color: v.preExistingType === t ? "#38bdf8" : "var(--text-secondary)", fontWeight: 600, fontSize: 12, cursor: "pointer" }}>
                    {t === "BUYER" ? "Buyer" : "Seller"}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div><label style={S.label}>Purchase Price (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={v.purchasePrice} onChange={e => setV({ ...v, purchasePrice: e.target.value })} /></div>
          <div><label style={S.label}>Purchase Date</label><input type="date" style={{ ...S.inp, width: "100%" }} value={v.purchasedAt} onChange={e => setV({ ...v, purchasedAt: e.target.value })} /></div>
          <div>
            <label style={S.label}>Handled By</label>
            <AssignToSelect assignedToId={v.assignedToId} assignedToLabel={v.assignedToLabel}
              employees={employees} labels={assigneeLabels} onAddLabel={addAssigneeLabel}
              onChange={next => setV({ ...v, assignedToId: next.assignedToId ?? "", assignedToLabel: next.assignedToLabel ?? "" })} />
          </div>
          <div><label style={S.label}>Customer Name</label><input style={{ ...S.inp, width: "100%" }} value={v.sellerName} onChange={e => setV({ ...v, sellerName: sanitizeAlpha(e.target.value) })} /></div>
          <div><label style={S.label}>Customer Phone</label><input style={{ ...S.inp, width: "100%" }} inputMode="numeric" value={v.sellerPhone} onChange={e => setV({ ...v, sellerPhone: sanitizeDigits10(e.target.value) })} /></div>
          <div><label style={S.label}>Customer Email</label><input style={{ ...S.inp, width: "100%" }} value={v.sellerEmail} onChange={e => setV({ ...v, sellerEmail: e.target.value })} /></div>
        </div>

        <label style={S.label}>Notes</label>
        <textarea style={{ ...S.inp, width: "100%", minHeight: 60, resize: "vertical" } as React.CSSProperties} value={v.notes} onChange={e => setV({ ...v, notes: e.target.value })} />

        {isBuyerSale && (
          <>
            <p style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", margin: "16px 0 8px" }}>Handoff Checklist — Becomes a Customer</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2 flex items-center gap-2">
                <label className="flex items-center gap-2" style={{ fontSize: 12, color: "#4ade80", cursor: "pointer" }}>
                  <input type="checkbox" checked={v.docSentToRto} onChange={e => setV({ ...v, docSentToRto: e.target.checked, docSentToRtoAt: e.target.checked && !v.docSentToRtoAt ? new Date().toISOString().slice(0, 10) : v.docSentToRtoAt })} />
                  Doc Sent to RTO
                </label>
                {v.docSentToRto && <input type="date" style={{ ...S.inp, width: 160 }} value={v.docSentToRtoAt} onChange={e => setV({ ...v, docSentToRtoAt: e.target.value })} />}
              </div>
              <div className="sm:col-span-2">
                <label style={S.label}>Doc Delay Checklist</label>
                <textarea style={{ ...S.inp, width: "100%", minHeight: 50, resize: "vertical" } as React.CSSProperties} placeholder="e.g. Waiting on NOC from financier" value={v.docDelayChecklistNote} onChange={e => setV({ ...v, docDelayChecklistNote: e.target.value })} />
              </div>
              <div className="sm:col-span-2 flex items-center gap-2">
                <label className="flex items-center gap-2" style={{ fontSize: 12, color: "#4ade80", cursor: "pointer" }}>
                  <input type="checkbox" checked={v.addedToInsuranceGateway} onChange={e => setV({ ...v, addedToInsuranceGateway: e.target.checked, addedToInsuranceGatewayAt: e.target.checked && !v.addedToInsuranceGatewayAt ? new Date().toISOString().slice(0, 10) : v.addedToInsuranceGatewayAt })} />
                  Added to Insurance Gateway
                </label>
                {v.addedToInsuranceGateway && <input type="date" style={{ ...S.inp, width: 160 }} value={v.addedToInsuranceGatewayAt} onChange={e => setV({ ...v, addedToInsuranceGatewayAt: e.target.value })} />}
              </div>
            </div>
          </>
        )}

        <div className="flex justify-end gap-3 mt-4">
          <button onClick={onClose} style={S.ghost}>Cancel</button>
          <button onClick={save} disabled={saving} style={S.btn}>{saving ? "Saving…" : vehicle ? "Save Changes" : "Add to Inventory"}</button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Vehicle detail view with a saved call-notes field and DND controls.
// ═══════════════════════════════════════════════════════════════
function VehicleDetailModal({ vehicle, onClose, onEdit, onEditInsurance, onSaveNotes, onToggleDnd, actionError }: {
  vehicle: Vehicle;
  onClose: () => void;
  onEdit?: () => void;
  onEditInsurance?: () => void;
  onSaveNotes: (notes: string) => Promise<void>;
  onToggleDnd: (vehicle: Vehicle, isDoNotCall: boolean) => Promise<boolean>;
  actionError: string;
}) {
  const [notes, setNotes] = useState(vehicle.notes ?? "");
  const [savingNotes, setSavingNotes] = useState(false);
  const [notesError, setNotesError] = useState("");
  const [dndBusy, setDndBusy] = useState(false);
  const row = (label: string, value?: string | number | null) => value === undefined || value === null || value === "" ? null : (
    <div>
      <label style={S.label}>{label}</label>
      <div style={{ fontSize: 13, color: "var(--text-primary)" }}>{value}</div>
    </div>
  );
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-lg mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        {actionError && <div style={{ marginBottom: 12, padding: "8px 12px", background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.25)", borderRadius: 8, fontSize: 12, color: "#f87171" }}>{actionError}</div>}
        <div className="flex items-center justify-between mb-1">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>{vehicle.make} {vehicle.model} {vehicle.variant ? `(${vehicle.variant})` : ""}</h3>
          <div className="flex items-center gap-2">
            <button
              disabled={dndBusy}
              onClick={async () => {
                setDndBusy(true);
                const updated = await onToggleDnd(vehicle, !vehicle.isDoNotCall);
                setDndBusy(false);
                if (updated && !vehicle.isDoNotCall) onClose();
              }}
              style={vehicle.isDoNotCall
                ? { ...S.ghost, color: "#4ade80", borderColor: "rgba(74,222,128,0.4)", fontSize: 11, padding: "5px 10px" }
                : { ...S.btn, background: "#dc2626", fontSize: 11, padding: "5px 10px" }}
            >
              {vehicle.isDoNotCall ? "Move to normal" : "DND"}
            </button>
            {onEdit && <button onClick={onEdit} style={{ ...S.ghost, fontSize: 11, padding: "5px 10px" }}><Pencil size={11} /> Edit</button>}
            <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
          </div>
        </div>
        {(() => { const origin = leadOriginBadge(vehicle); return origin ? (
          <div style={{ marginBottom: 12 }}>
            <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 5, background: origin.bg, color: origin.color, fontWeight: 700 }}>{origin.text}</span>
          </div>
        ) : <div style={{ marginBottom: 12 }} />; })()}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {row("Registration No.", vehicle.registrationNo)}
          {row("Chassis No.", vehicle.chassisNo)}
          {row("Engine No.", vehicle.engineNo)}
          {row("Fuel Type", vehicle.fuelType)}
          {row("Transmission", vehicle.transmission)}
          {row("Colour", vehicle.color)}
          {row("Odometer", vehicle.odometer)}
          {row("Registration Date", vehicle.registrationDate ? new Date(vehicle.registrationDate).toLocaleDateString("en-IN") : undefined)}
          {row("Status", VEHICLE_STATUS[vehicle.status]?.label || vehicle.status)}
          {row("Customer Name (Sold To)", vehicle.ownerName)}
          {row("Customer Phone (Sold To)", vehicle.ownerPhone)}
          {row("Customer Address (Sold To)", vehicle.ownerAddress)}
          {row("Customer Name (Bought From)", vehicle.sellerName)}
          {row("Customer Phone (Bought From)", vehicle.sellerPhone)}
        </div>
        {onEditInsurance && (
          <div style={{ marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
            <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.07em" }}>Insurance</div>
              <button onClick={onEditInsurance} style={{ ...S.ghost, fontSize: 11, padding: "4px 9px" }}>
                <Pencil size={11} /> {vehicle.insurances?.[0] ? "Renew / Edit" : "Add Insurance"}
              </button>
            </div>
            {vehicle.insurances?.[0] ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {row("Provider", vehicle.insurances[0].provider)}
                {row("Type", vehicle.insurances[0].type)}
                {row("Valid Till", new Date(vehicle.insurances[0].endDate).toLocaleDateString("en-IN"))}
                {row("Premium", vehicle.insurances[0].premium)}
                {row("IDV", vehicle.insurances[0].idv)}
                {row("OD Amount", vehicle.insurances[0].odAmount)}
                {row("NCB", vehicle.insurances[0].ncb)}
                {row("Payment Mode", vehicle.insurances[0].paymentMode)}
                {row("Sharing", vehicle.insurances[0].sharing)}
                {row("Source", vehicle.insurances[0].source)}
                {row("Renewed By", vehicle.insurances[0].renewedBy)}
              </div>
            ) : (
              <div style={{ fontSize: 12, color: "var(--text-ghost)" }}>No insurance on file yet.</div>
            )}
          </div>
        )}
        <div style={{ marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
          <label style={S.label}>Notes</label>
          <textarea
            style={{ ...S.inp, width: "100%", minHeight: 100, resize: "vertical" }}
            value={notes}
            onChange={e => setNotes(e.target.value)}
            placeholder="Add call notes or important details to review before the next follow-up…"
          />
          {notesError && <div style={{ marginTop: 6, color: "#f87171", fontSize: 12 }}>{notesError}</div>}
          <div className="flex justify-end mt-2">
            <button
              disabled={savingNotes}
              onClick={async () => {
                setSavingNotes(true);
                setNotesError("");
                try {
                  await onSaveNotes(notes);
                } catch (e) {
                  setNotesError(getApiError(e));
                } finally {
                  setSavingNotes(false);
                }
              }}
              style={S.btn}
            >
              {savingNotes ? "Saving…" : "Save Notes"}
            </button>
          </div>
        </div>
        <div style={{ marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 8 }}>Documents</div>
          <DocumentsPanel entityType="VEHICLE" entityId={vehicle.id} compact />
        </div>
        <div className="flex justify-end mt-4">
          <button onClick={onClose} style={S.ghost}>Close</button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Mark an in-stock vehicle as Sold (independent of the lead-convert flow)
// ═══════════════════════════════════════════════════════════════
function MarkSoldModal({ vehicle, onClose, onSold }: { vehicle: Vehicle; onClose: () => void; onSold: () => void }) {
  const [form, setForm] = useState({
    ownerName: "", ownerPhone: "", ownerEmail: "", salePrice: "", soldAt: new Date().toISOString().slice(0, 10), warrantyMonths: "",
  });
  const [addInsurance, setAddInsurance] = useState(true);
  const [ins, setIns] = useState<InsuranceFormState>({ provider: "", policyNumber: "", type: "THIRD_PARTY", startDate: new Date().toISOString().slice(0, 10), endDate: "", premium: "", odAmount: "", sharing: "", source: "", renewedBy: "", nextFollowUpDate: "" });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  async function save() {
    if (!form.ownerName.trim()) { setErr("Customer name is required"); return; }
    if (form.ownerPhone && form.ownerPhone.length !== 10) { setErr("Customer phone must be exactly 10 digits"); return; }
    if (addInsurance && (!ins.provider.trim() || !ins.endDate)) { setErr("Insurance provider and end date are required (or uncheck 'add insurance now')"); return; }
    setSaving(true); setErr("");
    try {
      await api.patch(`/cars/vehicles/${vehicle.id}`, {
        status: "SOLD",
        ownerName: form.ownerName, ownerPhone: form.ownerPhone, ownerEmail: form.ownerEmail || undefined,
        salePrice: form.salePrice ? Number(form.salePrice) : undefined,
        soldAt: form.soldAt,
        warrantyMonths: form.warrantyMonths ? Number(form.warrantyMonths) : undefined,
      });
      if (addInsurance) {
        await api.post(`/cars/vehicles/${vehicle.id}/insurance`, { ...ins, premium: ins.premium ? Number(ins.premium) : undefined, odAmount: ins.odAmount ? Number(ins.odAmount) : undefined });
      }
      onSold(); onClose();
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-lg mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Mark as Sold — {vehicle.make} {vehicle.model}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}

        <div className="grid grid-cols-2 gap-3 mb-3">
          <div className="col-span-2"><label style={S.label}>Customer Name *</label><input style={{ ...S.inp, width: "100%" }} value={form.ownerName} onChange={e => setForm({ ...form, ownerName: sanitizeAlpha(e.target.value) })} /></div>
          <div><label style={S.label}>Customer Phone</label><input style={{ ...S.inp, width: "100%" }} inputMode="numeric" value={form.ownerPhone} onChange={e => setForm({ ...form, ownerPhone: sanitizeDigits10(e.target.value) })} /></div>
          <div><label style={S.label}>Customer Email</label><input style={{ ...S.inp, width: "100%" }} value={form.ownerEmail} onChange={e => setForm({ ...form, ownerEmail: e.target.value })} /></div>
          <div><label style={S.label}>Sale Price (₹)</label><input type="number" style={{ ...S.inp, width: "100%" }} value={form.salePrice} onChange={e => setForm({ ...form, salePrice: e.target.value })} /></div>
          <div><label style={S.label}>Sale Date</label><input type="date" style={{ ...S.inp, width: "100%" }} value={form.soldAt} onChange={e => setForm({ ...form, soldAt: e.target.value })} /></div>
          <div><label style={S.label}>Warranty (months)</label><input type="number" style={{ ...S.inp, width: "100%" }} placeholder="e.g. 6" value={form.warrantyMonths} onChange={e => setForm({ ...form, warrantyMonths: e.target.value })} /></div>
        </div>

        <label className="flex items-center gap-2 mb-3" style={{ fontSize: 12, color: "var(--text-secondary)", cursor: "pointer" }}>
          <input type="checkbox" checked={addInsurance} onChange={e => setAddInsurance(e.target.checked)} />
          Record their (third-party) insurance now
        </label>
        {addInsurance && <InsuranceFields value={ins} onChange={setIns} />}

        <div className="flex justify-end gap-3 mt-4">
          <button onClick={onClose} style={S.ghost}>Cancel</button>
          <button onClick={save} disabled={saving} style={S.btn}>{saving ? "Saving…" : "Confirm Sale"}</button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Historical Stats import — paste a whole tracking-sheet table at once,
// matching the client's own column order exactly. Pre-software monthly
// totals, kept separate from real leads.
// ═══════════════════════════════════════════════════════════════
const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function parseMonthLabel(label: string): string | null {
  const m = label.trim().toLowerCase().match(/^([a-z]{3,})\s*-?\s*(\d{2,4})$/);
  if (!m) return null;
  const monthNum = MONTH_NAMES[m[1].slice(0, 3)];
  if (!monthNum) return null;
  let year = parseInt(m[2], 10);
  if (year < 100) year += 2000;
  return `${year}-${String(monthNum).padStart(2, "0")}`;
}

interface ParsedHistRow {
  raw: string; month: string | null;
  bySource: Record<string, number>; salesBySource: Record<string, number>;
  hot: number; warm: number; cold: number; notInterested: number;
  testDrivesDone: number; totalEnquiries: number; lost: number;
}

function parseHistoricalTsv(text: string): ParsedHistRow[] {
  const lines = text.split("\n").map(l => l.replace(/\r$/, "")).filter(l => l.trim());
  const rows: ParsedHistRow[] = [];
  for (const line of lines) {
    const cols = line.split("\t").map(c => c.trim());
    if (cols.length < 2) continue;
    const month = parseMonthLabel(cols[0]);
    const n = (i: number) => { const v = parseFloat(cols[i]); return isNaN(v) ? 0 : v; };
    // Some rows only repeat column headers as data (a pasted sub-header, no real numbers) — skip those.
    const isAllNumericOrBlank = cols.slice(1).every(c => c === "" || !isNaN(parseFloat(c)));
    // A row whose data cells aren't numeric is a pasted sub-header, not real
    // data (e.g. "March-25  Insta  Rajesh  Dhruv...") — treat as unparseable
    // (month: null) so it's excluded from import, not saved as an empty month.
    if (!month || !isAllNumericOrBlank) { rows.push({ raw: line, month: isAllNumericOrBlank ? month : null, bySource: {}, salesBySource: {}, hot: 0, warm: 0, cold: 0, notInterested: 0, testDrivesDone: 0, totalEnquiries: 0, lost: 0 }); continue; }
    const bySource = { INSTAGRAM: n(1), RS: n(2), DS: n(3), CTE: n(4), META_ADS: n(5), SEO: n(6), REFERRAL: n(7) };
    // Fall back to summing the source columns when the sheet's own "Total
    // Enquiries" cell is blank — better than silently showing 0.
    const ttlEnq = n(16) || Object.values(bySource).reduce((s, v) => s + v, 0);
    rows.push({
      raw: line, month,
      bySource,
      hot: n(8) + n(13), warm: n(9) + n(14), cold: n(10) + n(15),
      notInterested: n(11), testDrivesDone: n(12), totalEnquiries: ttlEnq,
      salesBySource: { INSTAGRAM: n(17), RS: n(18), DS: n(19), CTE: n(20), META_ADS: n(21), SEO: n(22), REFERRAL: n(23) },
      lost: n(24),
    });
  }
  return rows;
}

function rowHasData(r: ParsedHistRow): boolean {
  return r.totalEnquiries > 0 || r.hot > 0 || r.warm > 0 || r.cold > 0 || r.notInterested > 0
    || r.testDrivesDone > 0 || r.lost > 0
    || Object.values(r.bySource).some(v => v > 0) || Object.values(r.salesBySource).some(v => v > 0);
}

function HistoricalStatsModal({ onClose, onImported }: { onClose: () => void; onImported: () => void }) {
  const [text, setText] = useState("");
  const [parsed, setParsed] = useState<ParsedHistRow[] | null>(null);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<{ created: number; skipped: number; errors: string[] } | null>(null);
  const [err, setErr] = useState("");

  function preview() {
    const rows = parseHistoricalTsv(text);
    if (rows.length === 0) { setErr("Couldn't find any rows — paste including the header row is fine, it'll be skipped if unparseable."); return; }
    setErr("");
    setParsed(rows);
  }

  async function doImport() {
    if (!parsed) return;
    const valid = parsed.filter(r => r.month && rowHasData(r));
    if (valid.length === 0) { setErr("No rows had both a parseable month and non-zero data — nothing to import."); return; }
    setImporting(true);
    try {
      const r = await api.post("/cars/historical-stats/bulk-import", { rows: valid });
      setResult(r.data.data);
      if (r.data.data.created > 0) onImported();
    } catch (e) { setErr(getApiError(e)); }
    setImporting(false);
  }

  const sample = `MONTH\tInsta\tRS\tDS\tCTE\tMETA\tSEO\tREF\tH\tW\tC\tNOT INT\tTD DONE\tHOT\tWARM\tCOLD\tTTL/ENQ\tINSTA\tRS\tDS\tCTE\tMETA\tSEO\tREF\tLOST\t%-SALES\nMay-25\t146\t4\t0\t207`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center car-modal" style={{ background: MODAL_BACKDROP }} onMouseDown={startModalDrag}>
      <div className="rounded-2xl p-5 w-full max-w-3xl mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Import Historical Monthly Data</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <ErrBox msg={err} />}

        {result ? (
          <div className="space-y-3">
            <div className="flex gap-3">
              <div className="flex-1 rounded-xl p-4 text-center" style={{ background: "#064e3b", border: "1px solid #065f46" }}>
                <div className="text-3xl font-bold" style={{ color: "#4ade80" }}>{result.created}</div>
                <div className="text-xs" style={{ color: "#6ee7b7" }}>Months Saved</div>
              </div>
              <div className="flex-1 rounded-xl p-4 text-center" style={{ background: "#1e1b4b", border: "1px solid #312e81" }}>
                <div className="text-3xl font-bold" style={{ color: "#818cf8" }}>{result.skipped}</div>
                <div className="text-xs" style={{ color: "#a5b4fc" }}>Skipped</div>
              </div>
            </div>
            {result.errors.length > 0 && <p className="text-xs text-red-400">{result.errors.join(" · ")}</p>}
            <button onClick={onClose} style={{ ...S.btn, width: "100%", justifyContent: "center" }}>Done</button>
          </div>
        ) : parsed ? (
          <div className="space-y-3">
            <p style={{ fontSize: 11, color: "var(--text-ghost)" }}>
              Review before importing — check each month parsed correctly. "H/W/C" and "HOT/WARM/COLD" columns were added together (assumed to be duplicate sections from the sheet). Rows with no month or that look like a repeated header row are skipped.
            </p>
            <div className="table-wrap" style={{ maxHeight: 300, overflowY: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                <thead>
                  <tr>
                    {["Month", "Total Enq.", "Hot", "Warm", "Cold", "Not Int.", "Lost", "TD Done", "Sales (sum)"].map(h => (
                      <th key={h} style={{ textAlign: "left", padding: "6px 8px", color: "var(--text-ghost)", borderBottom: "1px solid var(--border)" }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {parsed.map((r, i) => {
                    const willImport = !!r.month && rowHasData(r);
                    return (
                    <tr key={i} style={{ opacity: willImport ? 1 : 0.4 }}>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--bg-hover)", color: r.month ? "var(--text-primary)" : "#f87171", fontWeight: 600 }}>
                        {r.month || `unparsed: "${r.raw.split("\t")[0]}"`}
                        {r.month && !rowHasData(r) && <span style={{ marginLeft: 6, fontSize: 9, color: "var(--text-ghost)", fontWeight: 400 }}>(empty — skipped)</span>}
                      </td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--bg-hover)" }}>{r.totalEnquiries}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--bg-hover)" }}>{r.hot}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--bg-hover)" }}>{r.warm}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--bg-hover)" }}>{r.cold}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--bg-hover)" }}>{r.notInterested}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--bg-hover)" }}>{r.lost}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--bg-hover)" }}>{r.testDrivesDone}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--bg-hover)" }}>{Object.values(r.salesBySource).reduce((s, n) => s + n, 0)}</td>
                    </tr>
                  );})}
                </tbody>
              </table>
            </div>
            <div className="flex justify-end gap-3">
              <button onClick={() => setParsed(null)} style={S.ghost}>Back</button>
              <button onClick={doImport} disabled={importing} style={S.btn}>{importing ? "Saving…" : `Import ${parsed.filter(r => r.month && rowHasData(r)).length} Months`}</button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-[11px]" style={{ color: "var(--text-ghost)" }}>
              Paste your tracking sheet rows (tab-separated, straight from Excel/Sheets). Column order must match: MONTH, Insta, RS, DS, CTE, META, SEO, REF, H, W, C, NOT INT, TD DONE, HOT, WARM, COLD, TTL/ENQ, then the same 7 sources again for sales, LOST, %-SALES.
            </p>
            <div className="rounded-lg p-3 font-mono text-[10px]" style={{ background: "#0f172a", color: "#4ade80", overflowX: "auto", whiteSpace: "pre" }}>{sample}</div>
            <textarea style={{ ...S.inp, width: "100%", resize: "vertical", minHeight: 180, fontFamily: "monospace", fontSize: 11 } as React.CSSProperties} value={text} onChange={e => setText(e.target.value)} placeholder="Paste rows here…" />
            <div className="flex justify-end gap-3">
              <button onClick={onClose} style={S.ghost}>Cancel</button>
              <button onClick={preview} disabled={!text.trim()} style={S.btn}>Preview</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// Main page
// ═══════════════════════════════════════════════════════════════
type CarsTab = "leads" | "sellerleads" | "preorder" | "vehicles" | "warranty" | "followups" | "reports" | "dnd";

// Buyer/Seller Leads "enquiry date" filter — the date the lead came in
// (createdAt; bulk import sets it from the sheet's enquiry date).
type LeadDateMode = "" | "today" | "last7" | "this_month" | "last_month" | "this_year" | "month" | "custom";

// Bounds are built in the browser's local time (from inclusive, to
// exclusive) and sent to the API as ISO timestamps. The server runs in UTC,
// so a bare "2026-11-01" would start the day at 05:30 IST and drop early
// leads. `month` is "YYYY-MM" (mode "month"); `from`/`to` are "YYYY-MM-DD"
// (mode "custom", either may be blank for an open-ended range).
function leadDateRange(mode: LeadDateMode, month: string, from: string, to: string): { from?: Date; to?: Date; label: string } | null {
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  const monthLabel = (date: Date) => date.toLocaleDateString("en-IN", { month: "short", year: "numeric" });
  const dayLabel = (date: Date) => date.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
  const parseDay = (s: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
    const [yy, mm, dd] = s.split("-").map(Number);
    return new Date(yy, mm - 1, dd);
  };
  switch (mode) {
    case "today": return { from: new Date(y, m, d), to: new Date(y, m, d + 1), label: "today" };
    case "last7": return { from: new Date(y, m, d - 6), to: new Date(y, m, d + 1), label: "in the last 7 days" };
    case "this_month": return { from: new Date(y, m, 1), to: new Date(y, m + 1, 1), label: `in ${monthLabel(now)}` };
    case "last_month": return { from: new Date(y, m - 1, 1), to: new Date(y, m, 1), label: `in ${monthLabel(new Date(y, m - 1, 1))}` };
    case "this_year": return { from: new Date(y, 0, 1), to: new Date(y + 1, 0, 1), label: `in ${y}` };
    case "month": {
      if (!/^\d{4}-\d{2}$/.test(month)) return null;
      const [yy, mm] = month.split("-").map(Number);
      return { from: new Date(yy, mm - 1, 1), to: new Date(yy, mm, 1), label: `in ${monthLabel(new Date(yy, mm - 1, 1))}` };
    }
    case "custom": {
      const f = parseDay(from), t = parseDay(to);
      if (!f && !t) return null;
      const label = f && t ? `between ${dayLabel(f)} and ${dayLabel(t)}` : f ? `on or after ${dayLabel(f)}` : `on or before ${dayLabel(t!)}`;
      return { from: f, to: t && new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1), label };
    }
    default: return null;
  }
}

// Local-time "YYYY-MM-DD" / "YYYY-MM" for prefilling the date/month inputs
// (toISOString() would give the UTC day, which is yesterday before 05:30 IST).
function localYmd(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// The Buyer/Seller Leads filters as API query params. Shared by the list
// fetch and "Download Leads", so a download always contains exactly the
// leads the filters show on screen (every page of them).
function leadFilterParams(f: {
  tab: CarsTab; search: string; assignedTo: string; contacted: boolean; notContacted: boolean;
  notContactedSince: string; status: string; stage: string; dateParams: URLSearchParams;
}): URLSearchParams {
  const params = new URLSearchParams();
  if (f.search) params.set("search", f.search);
  if (f.assignedTo) params.set("assignedToId", f.assignedTo);
  if (f.contacted) {
    params.set("contacted", "true");
  } else if (f.notContacted) {
    params.set("notContacted", "true");
    if (f.notContactedSince) params.set("notContactedSince", f.notContactedSince);
  } else if (f.status) params.set("status", f.status);
  if (f.stage) params.set("leadStage", f.stage);
  f.dateParams.forEach((v, k) => params.set(k, v));
  params.set("leadType", f.tab === "sellerleads" ? "SELLER" : "BUYER");
  return params;
}

// GET /cars/leads/monthly-report — one row per month.
interface MonthlyReportRow {
  month: string; totalEnquiries: number; bySource: Record<string, number>; byStatus: Record<string, number>;
  testDrivesDone: number; converted: number; conversionRate: number; salesBySource?: Record<string, number>; isHistorical?: boolean;
}
// GET /cars/stats — the lead-tile part the Reports tab reads.
interface LeadStatsSide { total: number; byStatus: { status: string; _count: number }[] }

// GET /cars/reports/summary — Reports tab insurance and sales for a period.
interface ReportPolicy {
  id: string; provider: string; policyNumber?: string | null; type: string; startDate: string; endDate: string; premium?: number | null;
  make?: string; model?: string; registrationNo?: string | null; ownerName?: string | null; ownerPhone?: string | null; savedAt?: string;
}
interface ReportSummary {
  renewals: { count: number; premium: number; rows: ReportPolicy[]; truncated: boolean };
  expiring: { count: number; rows: ReportPolicy[]; truncated: boolean };
  sold: { count: number; revenue: number };
}

// ── Download Leads (Excel) ───────────────────────────────────────────────
type ExportLead =CarLead & { assignedToName?: string | null; customValues?: Record<string, string>; [key: string]: unknown };

// DD/MM/YYYY in the viewer's local time — the same day the app shows.
function fmtDay(v?: string | null): string {
  if (!v) return "";
  const d = new Date(v);
  if (isNaN(d.getTime())) return "";
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
}

// "Enquiry 20 Dec 2026, 3:42 pm" on lead cards (Shreya Cars #5/#10). The
// enquiry date is createdAt. Backdated and imported enquiries carry a
// placeholder time (whole minute: midnight UTC from a sheet, noon IST from
// the form), so those show the date only — a real punch has seconds.
function fmtEnquiry(v?: string | null): string {
  if (!v) return "";
  const d = new Date(v);
  if (isNaN(d.getTime())) return "";
  const date = d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
  const placeholderTime = d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
  return placeholderTime ? date : `${date}, ${d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}`;
}
function EnquiryLine({ at, style }: { at?: string; style?: React.CSSProperties }) {
  const text = fmtEnquiry(at);
  if (!text) return null;
  return <div className="flex items-center gap-1" style={{ fontSize: 11, color: "var(--text-ghost)", ...style }} title="Enquiry date — when this lead was punched"><Clock size={10} /> Enquiry: {text}</div>;
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

// Sheet 1 "Leads": one row per lead, the fields the Add/Edit form shows for
// that lead type, then any custom fields (imported sheet columns) that hold
// a value. Sheet 2 "Summary": counts by enquiry month and by salesperson,
// one column per status, for the leads in this file.
function buildLeadsWorkbook(
  XLSX: typeof import("xlsx"),
  o: { leads: ExportLead[]; customFields: { id: string; label: string }[]; leadType: "BUYER" | "SELLER"; title: string; filters: string; downloadedBy: string },
) {
  type Col = [string, (l: ExportLead) => string | number];
  const yesNo = (b?: boolean | null) => (b === true ? "Yes" : b === false ? "No" : "");
  const label = (map: Record<string, string>, v?: string | null) => (v ? map[v] ?? v : "");
  const num = (v?: number | null) => (v === null || v === undefined ? "" : v);
  const head: Col[] = [
    ["Enquiry Date", l => fmtDay(l.createdAt)],
    ["Name", l => l.name ?? ""],
    ["Phone", l => String(l.phone ?? "")],
    ["Status", l => LEAD_STATUS[l.status]?.label ?? l.status ?? ""],
    ["Lead Stage", l => (l.leadStage ? LEAD_STAGE[l.leadStage]?.label ?? l.leadStage : "")],
    ["Assigned To", l => l.assignedToName || l.assignedToLabel || ""],
    ["Lead Source", l => (l.source === "OTHER" && l.sourceOther ? l.sourceOther : label(SOURCES, l.source))],
    ["Next Follow-up", l => fmtDay(l.nextFollowUpDate)],
    ["Last Contacted", l => fmtDay(l.lastContactedAt)],
    ["Email", l => l.email ?? ""],
    ["Location", l => l.location ?? ""],
    ["Make", l => l.interestedMake ?? ""],
    ["Model", l => l.interestedModel ?? ""],
    ["Variant", l => l.variant ?? ""],
    ["Fuel Type", l => l.fuelType ?? ""],
    ["Transmission", l => l.transmission ?? ""],
    ["Mfg Year", l => l.mfgYear ?? ""],
  ];
  const buyerCols: Col[] = [
    ...head,
    ["Reg Year", l => num(l.regYear)],
    ["Reg Month", l => num(l.regMonth)],
    ["Showroom History", l => label(SHOWROOM_HISTORY_OPTS, l.showroomHistory)],
    ["Budget", l => l.budgetRangeText || [l.budgetMin, l.budgetMax].filter(v => v !== null && v !== undefined).join(" – ")],
    ["Payment", l => label(PAYMENT_PREFS, l.paymentPreference)],
    ["Test Drive Done", l => yesNo(l.testDriveDone)],
    ["Booking Done", l => yesNo(l.bookingDone)],
    ["Also Open To", l => (l.additionalInterestedVehicles ?? []).map(v => [v.make, v.model].filter(Boolean).join(" ")).filter(Boolean).join(", ")],
    ["Preferred Year From", l => num(l.preferredYearFrom)],
    ["Preferred Year To", l => num(l.preferredYearTo)],
    ["Fuel Preferences", l => (l.fuelPreferences ?? []).join(", ")],
    ["Transmission Preferences", l => (l.transmissionPreferences ?? []).join(", ")],
    ["Colour Preference", l => l.colorPreference ?? ""],
    ["Local / Any", l => label(REGISTRATION_PREFS, l.registrationPref)],
    ["Purchase Plan", l => label(PURCHASE_PLANS, l.purchasePlan)],
    ["Exchange Car?", l => yesNo(l.hasExchangeVehicle)],
    ["Exchange Car Details", l => l.tradeInVehicle ?? ""],
    ["Notes", l => l.notes ?? ""],
  ];
  const sellerCols: Col[] = [
    ...head,
    ["Mfg Month", l => num(l.mfgMonth)],
    ["Reg Year", l => num(l.regYear)],
    ["Reg Month", l => num(l.regMonth)],
    ["Insurance Type", l => label(SELLER_INSURANCE_TYPES, l.sellerInsuranceType)],
    ["Insurance Valid Till", l => fmtDay(l.insuranceValidTill)],
    ["KMs Driven", l => num(l.kms)],
    ["Showroom History", l => label(SHOWROOM_HISTORY_OPTS, l.showroomHistory)],
    ["Hypothecation", l => label(HYPOTHECATION_OPTS, l.hypothecationStatus)],
    ["Asking Price Min (₹)", l => num(l.budgetMin)],
    ["Asking Price Max (₹)", l => num(l.budgetMax)],
    ["Refurb Notes", l => l.refurbNotes ?? ""],
    ["Notes", l => l.notes ?? ""],
  ];
  const cols = o.leadType === "SELLER" ? sellerCols : buyerCols;
  // A custom field named like a built-in column ("Local/Any" vs "Local / Any")
  // gets a suffix so the two can't be mistaken for each other.
  const headerKey = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
  const taken = new Set(cols.map(([h]) => headerKey(h)));
  for (const f of o.customFields) {
    const header = taken.has(headerKey(f.label)) ? `${f.label} (custom field)` : f.label;
    taken.add(headerKey(header));
    cols.push([header, l => l.customValues?.[f.id] ?? ""]);
  }

  const rows = o.leads.map(l => cols.map(([, get]) => get(l)));
  const leadsSheet = XLSX.utils.aoa_to_sheet([cols.map(([h]) => h), ...rows]);
  leadsSheet["!cols"] = cols.map(([h], c) => ({
    wch: Math.min(40, Math.max(h.length + 2, ...rows.slice(0, 500).map(r => String(r[c] ?? "").length + 1))),
  }));
  leadsSheet["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length, c: cols.length - 1 } }) };

  // Summary: same status set (and order) as the cards on the page.
  const statusLabels = LEAD_STATUSES.map(s => LEAD_STATUS[s].label);
  const countTable = (heading: string, keyOf: (l: ExportLead) => { key: string; label: string }, order: (a: [string, { label: string; counts: number[] }], b: [string, { label: string; counts: number[] }]) => number) => {
    const groups = new Map<string, { label: string; counts: number[] }>();
    for (const l of o.leads) {
      const { key, label: groupLabel } = keyOf(l);
      const g = groups.get(key) ?? { label: groupLabel, counts: LEAD_STATUSES.map(() => 0) };
      const i = LEAD_STATUSES.indexOf(l.status);
      if (i >= 0) g.counts[i]++;
      groups.set(key, g);
    }
    const sorted = [...groups.entries()].sort(order);
    const totals = LEAD_STATUSES.map((_, i) => sorted.reduce((n, [, g]) => n + g.counts[i], 0));
    return [
      [heading, ...statusLabels, "Total"],
      ...sorted.map(([, g]) => [g.label, ...g.counts, g.counts.reduce((a, b) => a + b, 0)]),
      ["Total", ...totals, totals.reduce((a, b) => a + b, 0)],
    ];
  };
  const byMonth = countTable("By enquiry month", l => {
    const d = new Date(l.createdAt);
    return { key: localYmd(d).slice(0, 7), label: d.toLocaleDateString("en-IN", { month: "short", year: "numeric" }) };
  }, ([a], [b]) => a.localeCompare(b));
  const bySalesperson = countTable("By salesperson", l => {
    const name = l.assignedToName || l.assignedToLabel || "";
    return { key: name || "￿", label: name || "Unassigned" };
  }, ([ak, a], [bk, b]) => (ak === "￿" ? 1 : bk === "￿" ? -1 : b.counts.reduce((x, y) => x + y, 0) - a.counts.reduce((x, y) => x + y, 0)));
  const summarySheet = XLSX.utils.aoa_to_sheet([
    [o.title],
    ["Filters", o.filters],
    ["Downloaded", o.downloadedBy],
    ["Total leads", o.leads.length],
    [],
    ...byMonth,
    [],
    ...bySalesperson,
  ]);
  summarySheet["!cols"] = [{ wch: 26 }, ...statusLabels.map(s => ({ wch: Math.max(9, s.length + 2) })), { wch: 8 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, leadsSheet, "Leads");
  XLSX.utils.book_append_sheet(wb, summarySheet, "Summary");
  return wb;
}

export default function CarsPage() {
  // Buyer Leads / Seller Leads / Pre-order / Vehicles & Insurance are
  // independently grantable Cars sections (see requireModuleAccess.ts on
  // the backend) — a user with only CARS.BUYER should only ever see the
  // Buyer Leads tab, not the others. Holding the broad legacy "CARS" key
  // (or being OWNER/ADMIN) still unlocks every section, unchanged from before.
  const { moduleAccess, activeOrg, user } = useAuthStore();
  const isOrgAdmin = activeOrg?.role === "OWNER" || activeOrg?.role === "ADMIN";
  const canSeeBuyer = isOrgAdmin || moduleAccess.includes("CARS") || moduleAccess.includes("CARS.BUYER");
  const canSeeSeller = isOrgAdmin || moduleAccess.includes("CARS") || moduleAccess.includes("CARS.SELLER");
  const canSeeInsurance = isOrgAdmin || moduleAccess.includes("CARS") || moduleAccess.includes("CARS.VEHICLES_INSURANCE");
  const canSeePreOrder = isOrgAdmin || moduleAccess.includes("CARS") || moduleAccess.includes("CARS.PRE_ORDER");
  // Shreya Cars keeps import / export / Download Leads and the Reports tab
  // to its admin login (Owner/Admin); the server refuses them for everyone
  // else too (assertCarsAdminTools). Other orgs are unchanged.
  const canUseAdminTools = !isShreyaCarsOrg(activeOrg) || isOrgAdmin;
  const VISIBLE_TABS: CarsTab[] = [
    ...(canSeeBuyer ? (["leads"] as const) : []),
    ...(canSeeSeller ? (["sellerleads"] as const) : []),
    ...(canSeePreOrder ? (["preorder"] as const) : []),
    ...(canSeeInsurance ? (["vehicles", "warranty"] as const) : []),
    // Follow-ups and Reports are cross-section views — the backend already
    // scopes what each shows down to the sections this user has
    // (listCarLeads/listInsuranceFollowUps), so both stay visible to anyone
    // with at least one Cars section rather than being tied to just one.
    ...((canSeeBuyer || canSeeSeller || canSeeInsurance) ? (["followups"] as const) : []),
    ...((canSeeBuyer || canSeeSeller || canSeeInsurance) && canUseAdminTools ? (["reports"] as const) : []),
    ...((canSeeBuyer || canSeeSeller || canSeeInsurance) ? (["dnd"] as const) : []),
  ];

  const [tab, setTabRaw] = useState<CarsTab>("leads");
  const setTab = (t: CarsTab) => { if (VISIBLE_TABS.includes(t)) setTabRaw(t); };
  // If access changes (or the remembered/default tab isn't one this user
  // can see), land on the first tab they're actually allowed to view.
  useEffect(() => {
    if (!VISIBLE_TABS.includes(tab) && VISIBLE_TABS.length > 0) setTabRaw(VISIBLE_TABS[0]);
  }, [canSeeBuyer, canSeeSeller, canSeeInsurance]); // eslint-disable-line react-hooks/exhaustive-deps
  const [monthlyReport, setMonthlyReport] = useState<MonthlyReportRow[]>([]);
  const [leads, setLeads] = useState<CarLead[]>([]);
  const [dndBuyerLeads, setDndBuyerLeads] = useState<CarLead[]>([]);
  const [dndSellerLeads, setDndSellerLeads] = useState<CarLead[]>([]);
  const [dndBuyerTotal, setDndBuyerTotal] = useState(0);
  const [dndSellerTotal, setDndSellerTotal] = useState(0);
  const [dndVehicles, setDndVehicles] = useState<Vehicle[]>([]);
  const [dndVehicleTotal, setDndVehicleTotal] = useState(0);
  const [dndPage, setDndPage] = useState(1);
  const DND_PAGE_SIZE = 50;
  const [actionError, setActionError] = useState("");
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [expiringVehiclesData, setExpiringVehiclesData] = useState<Vehicle[]>([]);
  // Real org-wide totals from the API, not `expiringVehiclesData.length` —
  // that array is capped at 200 rows server-side (an org can have thousands
  // of matches), so the tab labels would silently undercount without these.
  const [insuranceTotals, setInsuranceTotals] = useState({ total: 0, overdueTotal: 0, upcomingTotal: 0, truncated: false });
  const [insuranceDueSubTab, setInsuranceDueSubTab] = useState<"overdue" | "upcoming">("overdue");
  // Manually-set "next follow-up" reminders on a policy (e.g. "call about the
  // renewal quote") — independent of insuranceTotals above, which is about
  // the policy's own endDate/expiry, not a reminder someone set.
  const [insuranceFollowUps, setInsuranceFollowUps] = useState<Insurance[]>([]);
  const [followUps, setFollowUps] = useState<CarLead[]>([]);
  // Vehicles & Insurance's own policy-level follow-up reminders, pulled into
  // this tab too (followUp=all — every date, not just due/overdue) so the
  // Follow-ups tab is a true "all three sections" worklist.
  const [followUpInsurance, setFollowUpInsurance] = useState<Insurance[]>([]);
  const [followUpSection, setFollowUpSection] = useState<"ALL" | "BUYER" | "SELLER" | "VEHICLE_INSURANCE">("ALL");
  const [followUpDateFrom, setFollowUpDateFrom] = useState("");
  const [followUpDateTo, setFollowUpDateTo] = useState("");
  const [warrantyVehicles, setWarrantyVehicles] = useState<Vehicle[]>([]);
  const [warrantyTotals, setWarrantyTotals] = useState({ total: 0, truncated: false });
  const [stats, setStats] = useState<any>(null);
  // searchInput is what's in the box; search is the settled value the lists
  // are fetched with (see the debounce effect below). Searching straight off
  // the input fired a full reload per keystroke — on Vehicles & Insurance
  // that was 5 API calls each, ~50 for one registration number, and a slow
  // early response could land after a later one and show the wrong results.
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [leadOriginFilter, setLeadOriginFilter] = useState(""); // Vehicles & Insurance tab: BUYER | SELLER | DIRECT
  const [leadStageFilter, setLeadStageFilter] = useState("");
  const [assignedToFilter, setAssignedToFilter] = useState(""); // Buyer/Seller Leads tabs: see how many leads a specific person has
  const [notContactedFilter, setNotContactedFilter] = useState(false);
  const [contactedFilter, setContactedFilter] = useState(false);
  // "" = backend's default recency window (currently 60 days), "all" = every
  // historical buyer lead, or an explicit yyyy-mm-dd — lets "Not Contacted"
  // be narrowed/widened instead of always meaning "the org's entire history."
  const [notContactedSince, setNotContactedSince] = useState("");
  // Enquiry-date filter for Buyer/Seller Leads — see leadDateRange(). Kept
  // when switching between the two tabs, like the salesperson filter.
  const [leadDateMode, setLeadDateMode] = useState<LeadDateMode>("");
  const [leadDateMonth, setLeadDateMonth] = useState("");
  const [leadDateFrom, setLeadDateFrom] = useState("");
  const [leadDateTo, setLeadDateTo] = useState("");
  const leadDates = (tab === "leads" || tab === "sellerleads") ? leadDateRange(leadDateMode, leadDateMonth, leadDateFrom, leadDateTo) : null;
  const LEADS_PAGE_SIZE = 50;
  const [leadsPage, setLeadsPage] = useState(1);
  const [leadsTotal, setLeadsTotal] = useState(0);
  // Pre-order — kept as its own state rather than sharing leads/leadsPage
  // with Buyer/Seller: it's a much simpler list with no status/stage
  // filters, so sharing that machinery would just carry over filter state
  // that doesn't apply here.
  const [preOrders, setPreOrders] = useState<CarLead[]>([]);
  const [preOrdersPage, setPreOrdersPage] = useState(1);
  const [preOrdersTotal, setPreOrdersTotal] = useState(0);
  const [insuranceFrom, setInsuranceFrom] = useState("");
  const [insuranceTo, setInsuranceTo] = useState("");
  const [loading, setLoading] = useState(false);

  const [showLeadModal, setShowLeadModal] = useState(false);
  const [editLead, setEditLead] = useState<CarLead | null>(null);
  const [showPreOrderModal, setShowPreOrderModal] = useState(false);
  const [editPreOrder, setEditPreOrder] = useState<CarLead | null>(null);
  const [copiedPreOrderId, setCopiedPreOrderId] = useState<string | null>(null);
  // One-click copy from the list row — same "share with other dealers"
  // shape as the modal's own Copy Details button (no name/phone/budget).
  function copyPreOrderDetails(l: CarLead) {
    const lines = [
      [l.interestedMake, l.interestedModel, l.variant].filter(Boolean).join(" "),
      l.fuelPreferences?.length && `Fuel: ${l.fuelPreferences.join(", ")}`,
      l.transmissionPreferences?.length && `Transmission: ${l.transmissionPreferences.join(", ")}`,
      (l.preferredYearFrom || l.preferredYearTo) && `Year: ${l.preferredYearFrom || "Any"}–${l.preferredYearTo || "Any"}`,
      l.colorPreference && `Color: ${l.colorPreference}`,
      l.location && `Location: ${l.location}`,
      l.purchasePlan && `Wanted: ${PURCHASE_PLANS[l.purchasePlan] || l.purchasePlan}`,
      l.notes && `Notes: ${l.notes}`,
    ].filter(Boolean);
    navigator.clipboard.writeText(lines.join("\n")).then(() => {
      setCopiedPreOrderId(l.id);
      setTimeout(() => setCopiedPreOrderId(null), 2000);
    }).catch(() => setActionError("Could not copy — your browser blocked clipboard access"));
  }
  // The wanted car is now available — move this pre-order straight into
  // Buyer Leads. It's the same CarLead row, just a different leadType, so
  // everything already captured (make/model/budget/notes/assignee) carries
  // over as-is and the normal buyer process (booking, delivery, convert to
  // a vehicle sale) picks up from there in the Buyer Leads tab.
  async function convertPreOrderToBuyer(l: CarLead) {
    if (!confirm(`Convert "${l.name}"'s pre-order to a Buyer lead? It'll move to the Buyer Leads section.`)) return;
    try {
      await api.patch(`/cars/leads/${l.id}`, { leadType: "BUYER" });
      await load();
      setTab("leads");
    } catch (e) { setActionError(getApiError(e)); }
  }
  const [convertLead, setConvertLead] = useState<CarLead | null>(null);
  // Same customer being added to the other section (Buyer ↔ Seller) — the
  // pre-filled form that opens after their first lead is saved.
  const [counterpartSeed, setCounterpartSeed] = useState<{ leadType: "BUYER" | "SELLER"; values: LeadSeed } | null>(null);
  // Opens any lead's Edit form by id — how the Buyer ↔ Seller links on cards
  // and inside the form jump to the customer's other lead.
  function openLeadById(id: string) {
    setCounterpartSeed(null);
    api.get(`/cars/leads/${id}`).then(r => { setEditLead(r.data.data); setShowLeadModal(true); }).catch(e => setActionError(getApiError(e)));
  }
  const [acquireLead, setAcquireLead] = useState<CarLead | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [insuranceFor, setInsuranceFor] = useState<Vehicle | null>(null);
  const [editInsuranceRecord, setEditInsuranceRecord] = useState<Insurance | null>(null);
  // Follow-up History modal — shared across Buyer leads, Seller leads, and
  // Vehicle insurance policies (see FollowUpHistoryModal above).
  const [followUpHistoryFor, setFollowUpHistoryFor] = useState<
    { kind: "lead"; id: string; name: string; nextFollowUpDate?: string } |
    { kind: "insurance"; id: string; name: string; nextFollowUpDate?: string } | null
  >(null);
  const [whatsAppFor, setWhatsAppFor] = useState<CarLead | null>(null);
  const [showAddVehicle, setShowAddVehicle] = useState(false);
  const [showVehicleImport, setShowVehicleImport] = useState(false);
  const [showHistoricalImport, setShowHistoricalImport] = useState(false);
  const [markSoldFor, setMarkSoldFor] = useState<Vehicle | null>(null);
  const [detailVehicle, setDetailVehicle] = useState<Vehicle | null>(null);
  const [editVehicle, setEditVehicle] = useState<Vehicle | null>(null);
  const [vehicleMenuOpenId, setVehicleMenuOpenId] = useState<string | null>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const employeeName = (id?: string) => employees.find(e => e.id === id)?.name;

  // "Download Leads": every lead matching the current Buyer/Seller filters
  // (status, stage, salesperson, date, search) as an Excel file. Any login
  // can use it; the server applies the same access rules as the list, so a
  // salesperson only ever gets their own leads.
  const [downloadingLeads, setDownloadingLeads] = useState(false);
  // Builds and saves the leads Excel for any set of filters — used by the
  // Buyer/Seller tabs' "Download Leads" (current tab filters) and by the
  // Reports tab (its own period / section / salesperson / status).
  async function runLeadsDownload(o: {
    leadType: "BUYER" | "SELLER"; search: string; assignedTo: string; contacted: boolean; notContacted: boolean;
    notContactedSince: string; status: string; stage: string; dates: ReturnType<typeof leadDateRange>;
  }): Promise<void> {
    setActionError("");
    const dateParams = new URLSearchParams();
    if (o.dates?.from) dateParams.set("createdFrom", o.dates.from.toISOString());
    if (o.dates?.to) dateParams.set("createdTo", o.dates.to.toISOString());
    const params = leadFilterParams({
      tab: o.leadType === "SELLER" ? "sellerleads" : "leads", search: o.search, assignedTo: o.assignedTo, contacted: o.contacted,
      notContacted: o.notContacted, notContactedSince: o.notContactedSince, status: o.status, stage: o.stage, dateParams,
    });
    const r = await api.get(`/cars/leads/export?${params}`, { timeout: 120000 });
    const { leads: rows, customFields, truncated, maxRows } = r.data.data as { leads: ExportLead[]; customFields: { id: string; label: string }[]; truncated: boolean; maxRows: number };
    if (!rows.length) { setActionError("No leads match the current filters, so there is nothing to download."); return; }

    const salesperson = o.assignedTo ? employeeName(o.assignedTo) ?? "Selected salesperson" : "";
    const statusText = o.contacted ? "Contacted (Lead Status set)" : o.notContacted ? "Not Contacted" : o.status ? LEAD_STATUS[o.status]?.label ?? o.status : "";
    const filters = [
      statusText || "All statuses",
      o.stage ? LEAD_STAGE[o.stage]?.label ?? o.stage : "All stages",
      salesperson || "All salespeople",
      o.dates ? `Enquired ${o.dates.label}` : "All dates",
      ...(o.search ? [`Search "${o.search}"`] : []),
    ].join(" · ");
    const now = new Date();
    const XLSX = await import("xlsx");
    const wb = buildLeadsWorkbook(XLSX, {
      leads: rows, customFields, leadType: o.leadType,
      title: `${activeOrg?.name ?? "Car Resale"} — ${o.leadType === "SELLER" ? "Seller" : "Buyer"} leads`,
      filters,
      downloadedBy: `${fmtDay(now.toISOString())} ${now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}${user?.name ? ` by ${user.name}` : ""}`,
    });
    const fileName = [
      slugify(activeOrg?.slug || activeOrg?.name || "car-resale"),
      o.leadType === "SELLER" ? "seller-leads" : "buyer-leads",
      statusText && slugify(statusText),
      o.stage && slugify(LEAD_STAGE[o.stage]?.label ?? o.stage),
      salesperson && slugify(salesperson),
      o.dates && slugify(o.dates.label.replace(/^in /, "")),
      localYmd(now),
    ].filter(Boolean).join("-") + ".xlsx";
    XLSX.writeFile(wb, fileName);
    if (truncated) setActionError(`Only the first ${maxRows.toLocaleString("en-IN")} leads were downloaded. Narrow the filters (e.g. by month) to get the rest.`);
  }
  async function downloadLeads() {
    if (tab !== "leads" && tab !== "sellerleads") return;
    setDownloadingLeads(true);
    try {
      await runLeadsDownload({
        leadType: tab === "sellerleads" ? "SELLER" : "BUYER", search, assignedTo: assignedToFilter,
        contacted: contactedFilter, notContacted: notContactedFilter, notContactedSince, status: statusFilter,
        stage: leadStageFilter, dates: leadDateRange(leadDateMode, leadDateMonth, leadDateFrom, leadDateTo),
      });
    } catch (e) {
      setActionError(getApiError(e));
    } finally {
      setDownloadingLeads(false);
    }
  }

  // ── Reports tab (admin-only at Shreya Cars) ──────────────────────────────
  // Its own filters, independent of the Buyer/Seller tabs': a period (same
  // choices as the enquiry-date filter, defaulting to this month), Buyer or
  // Seller, a salesperson, and a status used by "Download leads".
  const [reportDateMode, setReportDateMode] = useState<LeadDateMode>("this_month");
  const [reportMonth, setReportMonth] = useState("");
  const [reportFrom, setReportFrom] = useState("");
  const [reportTo, setReportTo] = useState("");
  const [reportSection, setReportSection] = useState<"BUYER" | "SELLER">(canSeeBuyer || !canSeeSeller ? "BUYER" : "SELLER");
  const [reportSalesperson, setReportSalesperson] = useState("");
  const [reportStatus, setReportStatus] = useState("");
  const [reportStats, setReportStats] = useState<{ buyer?: LeadStatsSide; seller?: LeadStatsSide } | null>(null);
  const [reportSummary, setReportSummary] = useState<ReportSummary | null>(null);
  const [reportDownloading, setReportDownloading] = useState("");
  const reportDates = leadDateRange(reportDateMode, reportMonth, reportFrom, reportTo);
  const reportPeriodLabel = reportDates ? reportDates.label : "all time";

  async function reportDownload(kind: string, run: () => Promise<void>) {
    setReportDownloading(kind);
    try { await run(); } catch (e) { setActionError(getApiError(e)); } finally { setReportDownloading(""); }
  }
  const reportFileName = (what: string) =>
    [slugify(activeOrg?.slug || activeOrg?.name || "car-resale"), what, slugify(reportPeriodLabel.replace(/^in /, "")), localYmd(new Date())].filter(Boolean).join("-") + ".xlsx";
  async function saveSheet(fileName: string, sheetName: string, rows: (string | number)[][]) {
    const XLSX = await import("xlsx");
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws["!cols"] = (rows[0] ?? []).map((_, c) => ({ wch: Math.min(40, Math.max(10, ...rows.slice(0, 300).map(r => String(r[c] ?? "").length + 2))) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    XLSX.writeFile(wb, fileName);
  }
  const downloadReportLeads = () => reportDownload("leads", () => runLeadsDownload({
    leadType: reportSection, search: "", assignedTo: reportSalesperson, contacted: false, notContacted: false,
    notContactedSince: "", status: reportStatus, stage: "", dates: reportDates,
  }));
  const policyVehicle = (p: ReportPolicy) => [p.make, p.model].filter(Boolean).join(" ");
  const downloadRenewals = () => reportDownload("renewals", async () => {
    const rows = reportSummary?.renewals.rows ?? [];
    if (!rows.length) { setActionError("No renewals in this period, so there is nothing to download."); return; }
    await saveSheet(reportFileName("insurance-renewals"), "Renewals", [
      ["Renewed On", "Vehicle", "Reg No", "Owner", "Phone", "Insurer", "Type", "Policy No", "Start", "Expiry", "Premium (₹)"],
      ...rows.map(p => [fmtDay(p.savedAt), policyVehicle(p), p.registrationNo ?? "", p.ownerName ?? "", String(p.ownerPhone ?? ""), p.provider, SELLER_INSURANCE_TYPES[p.type] ?? p.type, p.policyNumber ?? "", fmtDay(p.startDate), fmtDay(p.endDate), p.premium ?? ""]),
    ]);
  });
  const downloadExpiring = () => reportDownload("expiring", async () => {
    const rows = reportSummary?.expiring.rows ?? [];
    if (!rows.length) { setActionError("No policies expire in this period, so there is nothing to download."); return; }
    await saveSheet(reportFileName("insurance-expiring"), "Expiring", [
      ["Expiry", "Vehicle", "Reg No", "Owner", "Phone", "Insurer", "Type", "Premium (₹)"],
      ...rows.map(p => [fmtDay(p.endDate), policyVehicle(p), p.registrationNo ?? "", p.ownerName ?? "", String(p.ownerPhone ?? ""), p.provider || "—", SELLER_INSURANCE_TYPES[p.type] ?? p.type, p.premium ?? ""]),
    ]);
  });
  const downloadMonthly = () => reportDownload("monthly", async () => {
    if (!monthlyReport.length) return;
    await saveSheet(reportFileName(`${reportSection === "SELLER" ? "seller" : "buyer"}-monthly-report`), "Monthly", [
      ["Month", "Total Enquiries", ...LEAD_STATUSES.map(s => LEAD_STATUS[s].label), "TD Done", "Conv %"],
      ...monthlyReport.map((m) => [m.month, m.totalEnquiries, ...LEAD_STATUSES.map(s => m.byStatus?.[s] ?? 0), m.testDrivesDone, `${m.conversionRate}%`]),
    ]);
  });

  async function setLeadDnd(lead: CarLead, isDoNotCall: boolean) {
    setActionError("");
    try {
      await api.patch(`/cars/leads/${lead.id}`, { isDoNotCall });
      if (tab === "dnd") setDndPage(1);
      await load();
    } catch (e) {
      setActionError(getApiError(e));
    }
  }

  async function setVehicleDnd(vehicle: Vehicle, isDoNotCall: boolean): Promise<boolean> {
    setActionError("");
    try {
      const response = await api.patch(`/cars/vehicles/${vehicle.id}`, { isDoNotCall });
      if (tab === "dnd") setDndPage(1);
      await load();
      if (detailVehicle?.id === vehicle.id) setDetailVehicle(response.data.data);
      return true;
    } catch (e) {
      setActionError(getApiError(e));
      return false;
    }
  }

  // Quick-set a vehicle's origin from the row menu — same customerType/
  // preExistingType fields the Add/Edit Vehicle form's New/Pre-existing
  // toggle already uses, just a one-click shortcut so staff don't have to
  // open the full edit form to correct/tag where a vehicle actually came
  // from (most of this org's data was bulk-imported with no real lead link).
  async function setVehicleOrigin(vehicle: Vehicle, origin: "BUYER" | "SELLER" | "NEW"): Promise<void> {
    setActionError("");
    try {
      const payload = origin === "NEW"
        ? { customerType: "NEW" as const, preExistingType: undefined }
        : { customerType: "PRE_EXISTING" as const, preExistingType: origin };
      const response = await api.patch(`/cars/vehicles/${vehicle.id}`, payload);
      await load();
      if (detailVehicle?.id === vehicle.id) setDetailVehicle(response.data.data);
    } catch (e) {
      setActionError(getApiError(e));
    }
  }

  useEffect(() => {
    if (!vehicleMenuOpenId) return;
    const close = () => setVehicleMenuOpenId(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [vehicleMenuOpenId]);

  useEffect(() => {
    api.get("/organizations/current/directory").then(r => setEmployees(r.data.data ?? [])).catch(() => {});
  }, []);

  // Deep link from the dashboard's "Today's Follow-ups" panel: ?open=<leadId>
  // opens that lead directly instead of making them hunt for it.
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const openId = searchParams.get("open");
    if (!openId) return;
    setTab("leads");
    api.get(`/cars/leads/${openId}`).then(r => { setEditLead(r.data.data); setShowLeadModal(true); }).catch(() => {});
    const next = new URLSearchParams(searchParams);
    next.delete("open");
    setSearchParams(next, { replace: true });
  }, [searchParams]);

  // Deep link from the dashboard's "Today's Follow-ups" panel for an
  // insurance policy's reminder: ?insuranceDue=1 lands straight on the
  // Vehicles & Insurance tab, where the "Insurance Follow-ups Due" banner
  // at the top lists it (no specific-policy id needed — that banner already
  // shows every due one).
  useEffect(() => {
    if (!searchParams.get("insuranceDue")) return;
    setTab("vehicles");
    const next = new URLSearchParams(searchParams);
    next.delete("insuranceDue");
    setSearchParams(next, { replace: true });
  }, [searchParams]);

  const [salesPeriod, setSalesPeriod] = useState<"this_month" | "last_month" | "this_year" | "all">("this_month");
  const [salesReport, setSalesReport] = useState<{ count: number; totalRevenue: number } | null>(null);

  // When a filter/search/tab changes, the fetch below should land on page 1
  // immediately (not fetch the old page under new filters, then flash to
  // page 1 a moment later) — compare against the previous call's filter
  // signature and override `page` for just this one fetch when it differs.
  const prevLeadsFilterSig = useRef("");
  // Every load gets a sequence number; a response from a load that has since
  // been superseded (typing, quick tab switches) is dropped instead of
  // overwriting the newer one.
  const loadSeq = useRef(0);
  // listOnlyRef: set when only the list's own filters (search, status,
  // page…) changed. The tiles/side panels (stats, sales, insurance due) don't
  // depend on those, so they're kept as they are instead of refetched — as
  // long as the last set that was actually shown was fetched for the same
  // tab and parameters (prevAuxSig). Saves, imports etc. call load() directly
  // and always refresh everything.
  const listOnlyRef = useRef(false);
  const prevAuxSig = useRef("");
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current;
    setLoading(true);
    try {
      // The stats tiles (Buyer/Seller/Vehicle counts) only render on these
      // four tabs — Follow-ups, Monthly Report and DND never show them, so
      // fetching /cars/stats for those was pure dead weight. It's also a
      // genuinely slow endpoint on this infra (multiple DB round trips), so
      // it's fired in parallel with the tab's own data below instead of
      // being awaited first — previously every tab click paid for stats
      // sequentially before its actual content even started loading.
      const needsStats = tab === "leads" || tab === "sellerleads" || tab === "vehicles" || tab === "warranty";
      const statsParams = new URLSearchParams();
      if (notContactedSince) statsParams.set("notContactedSince", notContactedSince);
      // Enquiry-date filter: applied to the lead tiles and the list alike, so
      // e.g. "This month" shows this month's Hot/Warm/Cold counts above the
      // matching cards. Recomputed per fetch so "today" never goes stale.
      const dates = (tab === "leads" || tab === "sellerleads") ? leadDateRange(leadDateMode, leadDateMonth, leadDateFrom, leadDateTo) : null;
      const dateParams = new URLSearchParams();
      if (dates?.from) dateParams.set("createdFrom", dates.from.toISOString());
      if (dates?.to) dateParams.set("createdTo", dates.to.toISOString());
      dateParams.forEach((v, k) => statsParams.set(k, v));
      // Salesperson filter: the tiles count the chosen person's leads too,
      // so the Owner can check one salesperson's Hot/Warm/Cold at a glance.
      if ((tab === "leads" || tab === "sellerleads") && assignedToFilter) statsParams.set("assignedToId", assignedToFilter);
      const auxSig = `${tab}|${statsParams}|${salesPeriod}|${insuranceFrom}|${insuranceTo}`;
      const reuseAux = listOnlyRef.current && auxSig === prevAuxSig.current;
      listOnlyRef.current = false;
      const statsPromise = needsStats && !reuseAux ? api.get(`/cars/stats?${statsParams}`) : Promise.resolve(null);

      if (tab === "leads" || tab === "sellerleads") {
        const filterSig = `${tab}|${search}|${statusFilter}|${leadStageFilter}|${assignedToFilter}|${notContactedFilter}|${contactedFilter}|${notContactedSince}|${dateParams}`;
        let page = leadsPage;
        if (filterSig !== prevLeadsFilterSig.current) {
          prevLeadsFilterSig.current = filterSig;
          page = 1;
          if (leadsPage !== 1) setLeadsPage(1);
        }
        const params = leadFilterParams({
          tab, search, assignedTo: assignedToFilter, contacted: contactedFilter, notContacted: notContactedFilter,
          notContactedSince, status: statusFilter, stage: leadStageFilter, dateParams,
        });
        params.set("page", String(page));
        params.set("limit", String(LEADS_PAGE_SIZE));
        const [statsRes, r] = await Promise.all([statsPromise, api.get(`/cars/leads?${params}`)]);
        if (stale()) return;
        if (statsRes) setStats(statsRes.data.data);
        setLeads(r.data.data.leads ?? []);
        setLeadsTotal(r.data.data.total ?? 0);
      } else if (tab === "preorder") {
        const params = new URLSearchParams({ leadType: "PRE_ORDER", page: String(preOrdersPage), limit: String(LEADS_PAGE_SIZE) });
        if (search) params.set("search", search);
        const r = await api.get(`/cars/leads?${params}`);
        if (stale()) return;
        setPreOrders(r.data.data.leads ?? []);
        setPreOrdersTotal(r.data.data.total ?? 0);
      } else if (tab === "vehicles") {
        const params = new URLSearchParams();
        if (search) params.set("search", search);
        if (statusFilter) params.set("status", statusFilter);
        if (leadOriginFilter) params.set("leadOrigin", leadOriginFilter);
        const insParams = new URLSearchParams();
        if (insuranceFrom) insParams.set("from", insuranceFrom);
        if (insuranceTo) insParams.set("to", insuranceTo); else insParams.set("days", "30");
        if (reuseAux) {
          // Search/status/origin change: only the vehicle list depends on it.
          const vr = await api.get(`/cars/vehicles?${params}`);
          if (stale()) return;
          setVehicles(vr.data.data.vehicles ?? []);
        } else {
        const [statsRes, vr, sr, er, fr] = await Promise.all([
          statsPromise,
          api.get(`/cars/vehicles?${params}`),
          api.get(`/cars/sales-report?period=${salesPeriod}`),
          api.get(`/cars/insurance/expiring?${insParams}`),
          api.get(`/cars/insurance/due-followups`),
        ]);
        if (stale()) return;
        if (statsRes) setStats(statsRes.data.data);
        setVehicles(vr.data.data.vehicles ?? []);
        setSalesReport(sr.data.data);
        setExpiringVehiclesData(er.data.data.vehicles ?? []);
        setInsuranceTotals({
          total: er.data.data.total ?? 0,
          overdueTotal: er.data.data.overdueTotal ?? 0,
          upcomingTotal: er.data.data.upcomingTotal ?? 0,
          truncated: er.data.data.truncated ?? false,
        });
        setInsuranceFollowUps(fr.data.data.policies ?? []);
        }
      } else if (tab === "followups") {
        // Insurance due-followups is gated to VEHICLES_INSURANCE access —
        // a Buyer/Seller-only user would 403 on it, which previously failed
        // the whole Promise.all and left BOTH lists empty (the lead
        // follow-ups too), even though they're allowed to see those.
        const [lr, ir] = await Promise.all([
          api.get("/cars/leads?followUp=all&limit=200"),
          canSeeInsurance ? api.get("/cars/insurance/due-followups?followUp=all") : Promise.resolve(null),
        ]);
        if (stale()) return;
        setFollowUps(lr.data.data.leads ?? []);
        setFollowUpInsurance(ir?.data.data.policies ?? []);
      } else if (tab === "dnd") {
        const params = new URLSearchParams({ dnc: "true", page: String(dndPage), limit: String(DND_PAGE_SIZE) });
        const [buyerRes, sellerRes, vehicleRes] = await Promise.all([
          canSeeBuyer ? api.get(`/cars/leads?${params}&leadType=BUYER`) : Promise.resolve(null),
          canSeeSeller ? api.get(`/cars/leads?${params}&leadType=SELLER`) : Promise.resolve(null),
          canSeeInsurance ? api.get(`/cars/vehicles?${params}`) : Promise.resolve(null),
        ]);
        if (stale()) return;
        setDndBuyerLeads(buyerRes?.data.data.leads ?? []);
        setDndBuyerTotal(buyerRes?.data.data.total ?? 0);
        setDndSellerLeads(sellerRes?.data.data.leads ?? []);
        setDndSellerTotal(sellerRes?.data.data.total ?? 0);
        setDndVehicles(vehicleRes?.data.data.vehicles ?? []);
        setDndVehicleTotal(vehicleRes?.data.data.total ?? 0);
      } else if (tab === "warranty") {
        const [statsRes, r] = await Promise.all([statsPromise, api.get("/cars/warranties")]);
        if (stale()) return;
        if (statsRes) setStats(statsRes.data.data);
        setWarrantyVehicles(r.data.data.vehicles ?? []);
        setWarrantyTotals({ total: r.data.data.total ?? 0, truncated: r.data.data.truncated ?? false });
      } else {
        // Reports: everything follows the tab's own filters. Months are
        // bucketed in the viewer's time zone so they match the lead tabs.
        const dates = leadDateRange(reportDateMode, reportMonth, reportFrom, reportTo);
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Kolkata";
        const monthly = new URLSearchParams({ leadType: reportSection, tz });
        const leadStats = new URLSearchParams();
        const summary = new URLSearchParams();
        if (dates?.from) { monthly.set("createdFrom", dates.from.toISOString()); leadStats.set("createdFrom", dates.from.toISOString()); summary.set("from", dates.from.toISOString()); }
        if (dates?.to) { monthly.set("createdTo", dates.to.toISOString()); leadStats.set("createdTo", dates.to.toISOString()); summary.set("to", dates.to.toISOString()); }
        if (!dates) monthly.set("months", "12");
        if (reportSalesperson) { monthly.set("assignedToId", reportSalesperson); leadStats.set("assignedToId", reportSalesperson); }
        const [mr, st, su] = await Promise.all([
          api.get(`/cars/leads/monthly-report?${monthly}`),
          api.get(`/cars/stats?${leadStats}`),
          canSeeInsurance ? api.get(`/cars/reports/summary?${summary}`) : Promise.resolve(null),
        ]);
        if (stale()) return;
        setMonthlyReport(mr.data.data.months ?? []);
        setReportStats(st.data.data);
        setReportSummary(su?.data.data ?? null);
      }
      // Only now are this tab's tiles/panels on screen for these parameters.
      prevAuxSig.current = auxSig;
    } catch { /* ignore */ }
    if (!stale()) setLoading(false);
  }, [tab, search, statusFilter, leadOriginFilter, leadStageFilter, assignedToFilter, notContactedFilter, contactedFilter, notContactedSince, leadDateMode, leadDateMonth, leadDateFrom, leadDateTo, leadsPage, preOrdersPage, salesPeriod, insuranceFrom, insuranceTo, dndPage, canSeeBuyer, canSeeSeller, canSeeInsurance, reportDateMode, reportMonth, reportFrom, reportTo, reportSection, reportSalesperson]);

  // Debounce: fetch once typing pauses, not on every keystroke.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 350);
    return () => clearTimeout(t);
  }, [searchInput]);
  // Declared before the load effect so it runs first in the same commit:
  // marks a load caused only by list filters (see listOnlyRef).
  const listFiltersMounted = useRef(false);
  useEffect(() => {
    if (!listFiltersMounted.current) { listFiltersMounted.current = true; return; }
    listOnlyRef.current = true;
  }, [search, statusFilter, leadOriginFilter, leadStageFilter, contactedFilter, notContactedFilter, leadsPage, preOrdersPage, dndPage]);
  useEffect(() => { load(); }, [load]);

  // expiringVehiclesData comes from GET /cars/insurance/expiring — the real
  // org-wide list (independent of whatever search/status filter the main
  // table happens to be showing), split into already-overdue vs still has
  // time (due within the next 30 days but not lapsed yet).
  const overdueVehicles = expiringVehiclesData.filter(v => v.insurances?.[0] && new Date(v.insurances[0].endDate).getTime() < Date.now());
  const upcomingVehicles = expiringVehiclesData.filter(v => v.insurances?.[0] && new Date(v.insurances[0].endDate).getTime() >= Date.now());

  // Follow-ups tab: merges all three sections (Buyer leads, Seller leads,
  // Vehicles & Insurance) into one worklist, each item tagged with where it
  // came from so the section filter below can slice it — same merge pattern
  // as the dashboard's TodaysFollowUps widget, just scoped to this org's
  // Cars module and including future-dated reminders too (not just due).
  const allFollowUps: FollowUpItem[] = [
    ...followUps.map(l => ({ kind: "lead" as const, id: l.id, section: l.leadType === "SELLER" ? "SELLER" as const : "BUYER" as const, nextFollowUpDate: l.nextFollowUpDate, lead: l })),
    ...followUpInsurance.map(p => ({ kind: "insurance" as const, id: p.id, section: "VEHICLE_INSURANCE" as const, nextFollowUpDate: p.nextFollowUpDate, policy: p })),
  ];
  const filteredFollowUps = allFollowUps.filter(f => {
    if (followUpSection !== "ALL" && f.section !== followUpSection) return false;
    if (followUpDateFrom && (!f.nextFollowUpDate || f.nextFollowUpDate.slice(0, 10) < followUpDateFrom)) return false;
    if (followUpDateTo && (!f.nextFollowUpDate || f.nextFollowUpDate.slice(0, 10) > followUpDateTo)) return false;
    return true;
  });
  const dndTotalPages = Math.max(1, Math.ceil(Math.max(dndBuyerTotal, dndSellerTotal, dndVehicleTotal) / DND_PAGE_SIZE));

  return (
    <div className="p-4">
      <style>{MODAL_DRAG_CSS}</style>
      {/* Header */}
      <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
        <div>
          <h1 className="text-lg font-bold flex items-center gap-2" style={{ color: "var(--text-primary)" }}><Car size={18} /> Car Resale</h1>
          <p className="text-xs" style={{ color: "var(--text-ghost)" }}>Buyer leads · Sold vehicles · Insurance renewals</p>
        </div>
        <div className="flex items-center gap-2">
          {tab === "leads" || tab === "sellerleads" ? (
            <>
              {canUseAdminTools && (
                <>
                  <button onClick={() => downloadCsvTemplate(`${tab === "sellerleads" ? "seller" : "buyer"}-leads-template.csv`, tab === "sellerleads" ? SELLER_LEAD_CSV_TEMPLATE : BUYER_LEAD_CSV_TEMPLATE)} style={S.ghost} title="Download the exact CSV format Import expects">
                    <Download style={{ width: 13, height: 13 }} /> Export Format
                  </button>
                  <button onClick={() => setShowImport(true)} style={S.ghost}><Upload style={{ width: 13, height: 13 }} /> Import CSV</button>
                  <button onClick={downloadLeads} disabled={downloadingLeads} style={{ ...S.ghost, opacity: downloadingLeads ? 0.6 : 1, cursor: downloadingLeads ? "wait" : "pointer" }}
                    title="Download every lead matching the current filters as an Excel file">
                    <FileSpreadsheet style={{ width: 13, height: 13 }} /> {downloadingLeads ? "Preparing…" : "Download Leads"}
                  </button>
                </>
              )}
              <button onClick={() => { setEditLead(null); setShowLeadModal(true); }} style={S.btn}><Plus style={{ width: 13, height: 13 }} /> Add {tab === "sellerleads" ? "Seller " : ""}Lead</button>
            </>
          ) : tab === "preorder" ? (
            <button onClick={() => { setEditPreOrder(null); setShowPreOrderModal(true); }} style={S.btn}><Plus style={{ width: 13, height: 13 }} /> Add Pre-order</button>
          ) : tab === "vehicles" ? (
            <>
              {canUseAdminTools && (
                <>
                  <button onClick={() => downloadCsvTemplate("vehicles-insurance-template.csv", VEHICLE_CSV_TEMPLATE)} style={S.ghost} title="Download the exact CSV format Import expects">
                    <Download style={{ width: 13, height: 13 }} /> Export Format
                  </button>
                  <button onClick={() => setShowVehicleImport(true)} style={S.ghost}><Upload style={{ width: 13, height: 13 }} /> Import CSV</button>
                </>
              )}
              <button onClick={() => setShowAddVehicle(true)} style={S.btn}><Plus style={{ width: 13, height: 13 }} /> Add Vehicle</button>
            </>
          ) : tab === "reports" && canUseAdminTools ? (
            <button onClick={() => setShowHistoricalImport(true)} style={S.ghost}><Upload style={{ width: 13, height: 13 }} /> Import Historical Data</button>
          ) : null}
        </div>
      </div>

      {/* Stats — scoped to whichever section tab is active, instead of a
          fixed mix that showed Buyer-lead counts even while looking at
          Vehicles & Insurance (or vehicle counts while on Seller Leads). */}
      {stats && (tab === "leads" || tab === "sellerleads") && (leadDates || assignedToFilter) && (
        <p className="text-[11px] mb-2" style={{ color: "var(--text-ghost)" }}>
          Counts below are for {assignedToFilter ? `${employees.find(e => e.id === assignedToFilter)?.name ?? "the selected salesperson"}'s ` : ""}leads{leadDates ? ` enquired ${leadDates.label}` : ""}
        </p>
      )}
      {stats && (tab === "leads" || tab === "sellerleads" || tab === "vehicles" || tab === "warranty") && (
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 mb-4">
          {[
            // Buyer and Seller are separate tabs, so these three reflect
            // whichever one is currently active instead of a combined number
            // that hid how many of each type there actually were.
            ...(tab === "leads" || tab === "sellerleads" ? (() => {
              const cat = tab === "sellerleads" ? stats.seller : stats.buyer;
              const catLabel = tab === "sellerleads" ? "Seller" : "Buyer";
              const catTab = tab === "sellerleads" ? "sellerleads" : "leads";
              const byStatusClick = (s: string) => () => { setTab(catTab); setStatusFilter(s); setNotContactedFilter(false); setContactedFilter(false); setNotContactedSince(""); };
              return [
                // The total counts every rating, so clicking it lists Lost too.
                { label: `${catLabel} Leads`, value: cat?.total ?? 0, color: "#818cf8", onClick: byStatusClick("ALL") },
                // One tile per status, so every bucket — not just Hot/Urgent —
                // is visible at a glance. Includes CONVERTED (set by Convert to
                // Sale, never picked by hand) so the tiles add up to the total.
                ...LEAD_STATUSES.map(s => ({
                  label: LEAD_STATUS[s].label,
                  value: cat?.byStatus?.find((row: any) => row.status === s)?._count ?? 0,
                  color: LEAD_STATUS[s].color,
                  onClick: byStatusClick(s),
                })),
                // Buyer-only: backed by the "Lead Status" custom field (set
                // when a call is logged), not the HOT/WARM/COLD status enum —
                // shrinks as leads get their first call logged.
                ...(tab !== "sellerleads" ? [{ label: "Not Contacted", value: stats.buyer?.notContacted ?? 0, color: "#facc15", onClick: () => { setTab("leads"); setStatusFilter(""); setContactedFilter(false); setNotContactedFilter(true); } }] : []),
              ];
            })() : []),
            ...(tab === "vehicles" || tab === "warranty" ? [
              { label: "Total Vehicles", value: stats.totalVehicles, color: "#38bdf8", onClick: () => { setTab("vehicles"); setStatusFilter(""); setNotContactedFilter(false); setContactedFilter(false); setNotContactedSince(""); } },
              { label: "Sold", value: stats.sold, color: "#4ade80", onClick: () => { setTab("vehicles"); setStatusFilter("SOLD"); setNotContactedFilter(false); setContactedFilter(false); setNotContactedSince(""); } },
              { label: "Insurance Due (30d)", value: stats.expiringSoon, color: stats.expiringSoon > 0 ? "#f87171" : "#4ade80", onClick: () => { setTab("vehicles"); setStatusFilter(""); setNotContactedFilter(false); setContactedFilter(false); setNotContactedSince(""); } },
            ] : []),
          ].map(k => (
            <button key={k.label} onClick={k.onClick} style={{ ...S.card, padding: "12px 14px", textAlign: "left", cursor: "pointer", border: "1px solid var(--border)" }}
              onMouseEnter={e => (e.currentTarget.style.borderColor = k.color)}
              onMouseLeave={e => (e.currentTarget.style.borderColor = "var(--border)")}
            >
              <div className="text-xl font-bold" style={{ color: k.color }}>{k.value}</div>
              <div className="text-[11px] leading-tight" style={{ color: "var(--text-ghost)" }}>{k.label}</div>
            </button>
          ))}
        </div>
      )}

      {/* Tabs — only the sections this user has access to */}
      <div className="flex items-center gap-1 mb-4 flex-wrap" style={{ borderBottom: "1px solid var(--border)" }}>
        {VISIBLE_TABS.map(tKey => (
          <button key={tKey} onClick={() => { setTab(tKey); setStatusFilter(""); setNotContactedFilter(false); setContactedFilter(false); setSearch(""); setSearchInput(""); if (tKey === "dnd") setDndPage(1); }}
            style={{ padding: "8px 16px", background: "none", border: "none", borderBottom: tab === tKey ? "2px solid #38bdf8" : "2px solid transparent", color: tab === tKey ? "#38bdf8" : "var(--text-ghost)", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>
            {tKey === "leads" ? "Buyer Leads" : tKey === "sellerleads" ? "Seller Leads" : tKey === "preorder" ? "Pre-order" : tKey === "vehicles" ? "Vehicles & Insurance"
              : tKey === "warranty" ? "Warranty" : tKey === "followups" ? "Follow-ups" : tKey === "dnd" ? "DND" : "Reports"}
          </button>
        ))}
      </div>

      {/* Search + filter */}
      {tab === "preorder" && (
      <div className="flex items-center gap-3 mb-4 flex-wrap">
        <div className="relative" style={{ maxWidth: 280, flex: 1 }}>
          <Search size={13} style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-ghost)" }} />
          <input style={{ ...S.inp, width: "100%", paddingLeft: 30 }} placeholder="Search name, phone, model…" value={searchInput} onChange={e => { setSearchInput(e.target.value); setPreOrdersPage(1); }} />
        </div>
      </div>
      )}

      {(tab === "leads" || tab === "sellerleads" || tab === "vehicles") && (
      <div className="flex items-center gap-3 mb-4 flex-wrap">
        <div className="relative" style={{ maxWidth: 280, flex: 1 }}>
          <Search size={13} style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-ghost)" }} />
          <input style={{ ...S.inp, width: "100%", paddingLeft: 30 }} placeholder={tab === "vehicles" ? "Search make, model, reg. no, owner…" : "Search name, phone, model…"} value={searchInput} onChange={e => setSearchInput(e.target.value)} />
        </div>
        <select style={S.inp} value={contactedFilter ? "__CONTACTED__" : notContactedFilter ? "__NOT_CONTACTED__" : leadOriginFilter ? `__ORIGIN_${leadOriginFilter}__` : statusFilter} onChange={e => {
          const val = e.target.value;
          if (val === "__CONTACTED__") { setContactedFilter(true); setNotContactedFilter(false); setStatusFilter(""); setLeadOriginFilter(""); setNotContactedSince(""); }
          else if (val === "__NOT_CONTACTED__") { setContactedFilter(false); setNotContactedFilter(true); setStatusFilter(""); setLeadOriginFilter(""); }
          else if (val.startsWith("__ORIGIN_")) { setContactedFilter(false); setNotContactedFilter(false); setNotContactedSince(""); setStatusFilter(""); setLeadOriginFilter(val.slice(9, -2)); }
          else { setContactedFilter(false); setNotContactedFilter(false); setNotContactedSince(""); setLeadOriginFilter(""); setStatusFilter(val); }
        }}>
          <option value="">{tab === "vehicles" ? "All" : "Open leads (Lost hidden)"}</option>
          {tab !== "vehicles" && <option value="ALL">All statuses (incl. Lost)</option>}
          {tab !== "vehicles" && LEAD_STATUSES.map(s => <option key={s} value={s}>{LEAD_STATUS[s].label}</option>)}
          {tab === "vehicles" && <option value="__ORIGIN_BUYER__">Buyer</option>}
          {tab === "vehicles" && <option value="__ORIGIN_SELLER__">Seller</option>}
          {tab === "vehicles" && <option value="__ORIGIN_NEW__">New</option>}
          {tab === "leads" && <option value="__NOT_CONTACTED__">Not Contacted</option>}
          {tab === "leads" && <option value="__CONTACTED__">Contacted (Lead Status set)</option>}
        </select>
        {(tab === "leads" || tab === "sellerleads") && (
          <select style={S.inp} value={leadStageFilter} onChange={e => setLeadStageFilter(e.target.value)}>
            <option value="">All stages</option>
            {(tab === "sellerleads" ? SELLER_LEAD_STAGES : BUYER_LEAD_STAGES).map(s => <option key={s} value={s}>{LEAD_STAGE[s].label}</option>)}
          </select>
        )}
        {(tab === "leads" || tab === "sellerleads") && (
          <select style={S.inp} value={assignedToFilter} onChange={e => setAssignedToFilter(e.target.value)}>
            <option value="">All salespeople</option>
            {employees.map(emp => <option key={emp.id} value={emp.id}>{emp.name}</option>)}
          </select>
        )}
        {(tab === "leads" || tab === "sellerleads") && (
          <div className="flex items-center gap-2 flex-wrap">
            <select style={S.inp} value={leadDateMode} title="Filter by enquiry date (when the lead came in)"
              onChange={e => {
                const mode = e.target.value as LeadDateMode;
                const today = new Date();
                if (mode === "month" && !leadDateMonth) setLeadDateMonth(localYmd(today).slice(0, 7));
                if (mode === "custom" && !leadDateFrom && !leadDateTo) {
                  setLeadDateFrom(localYmd(new Date(today.getFullYear(), today.getMonth(), 1)));
                  setLeadDateTo(localYmd(today));
                }
                setLeadDateMode(mode);
              }}>
              <option value="">All dates</option>
              <option value="today">Today</option>
              <option value="last7">Last 7 days</option>
              <option value="this_month">This month</option>
              <option value="last_month">Last month</option>
              <option value="this_year">This year</option>
              <option value="month">Choose month…</option>
              <option value="custom">Custom range…</option>
            </select>
            {leadDateMode === "month" && (
              <input type="month" style={S.inp} value={leadDateMonth} onChange={e => setLeadDateMonth(e.target.value)} />
            )}
            {leadDateMode === "custom" && (
              <>
                <input type="date" style={S.inp} value={leadDateFrom} max={leadDateTo || undefined} onChange={e => setLeadDateFrom(e.target.value)} aria-label="From date" />
                <span style={{ fontSize: 11, color: "var(--text-ghost)" }}>to</span>
                <input type="date" style={S.inp} value={leadDateTo} min={leadDateFrom || undefined} onChange={e => setLeadDateTo(e.target.value)} aria-label="To date" />
              </>
            )}
          </div>
        )}
        {tab === "leads" && notContactedFilter && !leadDates && (
          <div className="flex items-center gap-2">
            <span style={{ fontSize: 11, color: "var(--text-ghost)" }}>Created since</span>
            <select style={S.inp} value={notContactedSince === "all" ? "all" : (notContactedSince ? "custom" : "")}
              onChange={e => { if (e.target.value === "custom") setNotContactedSince(new Date().toISOString().slice(0, 10)); else setNotContactedSince(e.target.value); }}>
              <option value="">Last 60 days (default)</option>
              <option value="custom">Custom date…</option>
              <option value="all">All time ({stats?.buyer?.total ?? 0})</option>
            </select>
            {notContactedSince && notContactedSince !== "all" && (
              <input type="date" style={S.inp} value={notContactedSince} onChange={e => setNotContactedSince(e.target.value)} />
            )}
          </div>
        )}
        {tab === "vehicles" && (
          <select style={S.inp} value={salesPeriod} onChange={e => setSalesPeriod(e.target.value as any)}>
            <option value="this_month">Sales: This Month</option>
            <option value="last_month">Sales: Last Month</option>
            <option value="this_year">Sales: This Year</option>
            <option value="all">Sales: All Time</option>
          </select>
        )}
        {(tab === "leads" || tab === "sellerleads") && (
          <span className="text-xs ml-auto" style={{ color: "var(--text-ghost)" }}>
            {leadsTotal} lead{leadsTotal !== 1 ? "s" : ""}{assignedToFilter ? ` assigned to ${employees.find(e => e.id === assignedToFilter)?.name ?? ""}` : ""}{leadDates ? ` · enquired ${leadDates.label}` : ""}
          </span>
        )}
      </div>
      )}

      {tab === "vehicles" && salesReport && (
        <div style={{ ...S.card, marginBottom: 16, display: "flex", alignItems: "center", gap: 24, flexWrap: "wrap" }}>
          <div>
            <div style={{ fontSize: 11, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", fontWeight: 700 }}>
              {{ this_month: "This Month", last_month: "Last Month", this_year: "This Year", all: "All Time" }[salesPeriod]} Sales
            </div>
            <div style={{ fontSize: 22, fontWeight: 800, color: "#4ade80" }}>{salesReport.count} vehicle{salesReport.count !== 1 ? "s" : ""}</div>
          </div>
          <div>
            <div style={{ fontSize: 11, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", fontWeight: 700 }}>Revenue</div>
            <div style={{ fontSize: 22, fontWeight: 800, color: "var(--text-primary)" }}>₹{salesReport.totalRevenue.toLocaleString("en-IN")}</div>
          </div>
        </div>
      )}

      {actionError && (
        <div style={{ marginBottom: 12, padding: "8px 12px", background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.25)", borderRadius: 8, fontSize: 12, color: "#f87171" }}>
          {actionError}
        </div>
      )}
      {loading ? (
        <div style={{ padding: 40, textAlign: "center", color: "var(--text-ghost)" }}>Loading…</div>
      ) : tab === "leads" || tab === "sellerleads" ? (
        leads.length === 0 ? (
          <div style={{ ...S.card, textAlign: "center", padding: 40, color: "var(--text-ghost)" }}>No {tab === "sellerleads" ? "seller " : ""}leads yet — add one or import a CSV.</div>
        ) : (
          <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {leads.map(l => {
              const st = LEAD_STATUS[l.status] || LEAD_STATUS.NEW;
              const stage = LEAD_STAGE[l.leadStage || "SEARCHING_CAR"] || LEAD_STAGE.SEARCHING_CAR;
              return (
              <div key={l.id} style={{ ...S.card, cursor: "pointer" }} onClick={() => { setEditLead(l); setShowLeadModal(true); }}>
                <div className="flex items-start justify-between gap-2" style={{ marginBottom: 8 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "var(--text-primary)" }}>{l.name}</div>
                  <div className="flex flex-col items-end gap-1" style={{ flexShrink: 0 }}>
                    {l.phone && <span style={{ fontSize: 11, color: "var(--text-ghost)" }} className="flex items-center gap-1"><Phone size={10} /> {l.phone}</span>}
                    <WhatsAppChip lead={l} onClick={setWhatsAppFor} />
                  </div>
                </div>
                {(l.interestedMake || l.interestedModel) && (
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", marginBottom: 8 }}>
                    {[l.interestedMake, l.interestedModel].filter(Boolean).join(" ")}
                  </div>
                )}
                <EnquiryLine at={l.createdAt} style={{ marginBottom: 8 }} />
                <div className="flex items-center gap-2 flex-wrap" style={{ marginBottom: 12 }}>
                  <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 5, background: st.bg, color: st.color, fontWeight: 700 }}>{st.label}</span>
                  <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 5, background: stage.bg, color: stage.color, fontWeight: 700 }}>{stage.label}</span>
                </div>
                <LinkedLeadChips lead={l} onOpen={openLeadById} />
                <div className="flex items-center gap-2" onClick={e => e.stopPropagation()}>
                  <button onClick={() => { setEditLead(l); setShowLeadModal(true); }} style={{ ...S.ghost, flex: 1, justifyContent: "center" }}><Pencil size={11} /> Edit</button>
                  <button onClick={() => setFollowUpHistoryFor({ kind: "lead", id: l.id, name: l.name, nextFollowUpDate: l.nextFollowUpDate })} style={{ ...S.btn, flex: 1, justifyContent: "center" }}>Follow Up <ArrowRight size={11} /></button>
                  <button onClick={() => void setLeadDnd(l, true)} style={{ ...S.btn, flex: 1, justifyContent: "center", background: "#dc2626" }} title="Move this contact to Do Not Disturb">DND</button>
                </div>
              </div>
              );
            })}
          </div>
          {leadsTotal > LEADS_PAGE_SIZE && (
            <div className="flex items-center justify-between mt-4" style={{ fontSize: 12, color: "var(--text-ghost)" }}>
              <span>
                Showing {(leadsPage - 1) * LEADS_PAGE_SIZE + 1}–{Math.min(leadsPage * LEADS_PAGE_SIZE, leadsTotal)} of {leadsTotal}
              </span>
              <div className="flex items-center gap-2">
                <button disabled={leadsPage <= 1} onClick={() => setLeadsPage(p => Math.max(1, p - 1))}
                  style={{ ...S.ghost, opacity: leadsPage <= 1 ? 0.4 : 1, cursor: leadsPage <= 1 ? "default" : "pointer" }}>Previous</button>
                <span>Page {leadsPage} of {Math.ceil(leadsTotal / LEADS_PAGE_SIZE)}</span>
                <button disabled={leadsPage * LEADS_PAGE_SIZE >= leadsTotal} onClick={() => setLeadsPage(p => p + 1)}
                  style={{ ...S.ghost, opacity: leadsPage * LEADS_PAGE_SIZE >= leadsTotal ? 0.4 : 1, cursor: leadsPage * LEADS_PAGE_SIZE >= leadsTotal ? "default" : "pointer" }}>Next</button>
              </div>
            </div>
          )}
          </>
        )
      ) : tab === "preorder" ? (
        preOrders.length === 0 ? (
          <div style={{ ...S.card, textAlign: "center", padding: 40, color: "var(--text-ghost)" }}>No pre-orders yet — add one when a customer's wanted car isn't in stock.</div>
        ) : (
          <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {preOrders.map(l => {
              const copied = copiedPreOrderId === l.id;
              return (
              <div key={l.id} style={{ ...S.card, cursor: "pointer" }} onClick={() => { setEditPreOrder(l); setShowPreOrderModal(true); }}>
                <div className="flex items-start justify-between" style={{ marginBottom: 8 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "var(--text-primary)" }}>{l.name}</div>
                  {l.phone && <span style={{ fontSize: 11, color: "var(--text-ghost)" }} className="flex items-center gap-1"><Phone size={10} /> {l.phone}</span>}
                </div>
                {(l.interestedMake || l.interestedModel || l.variant) && (
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
                    {[l.interestedMake, l.interestedModel, l.variant].filter(Boolean).join(" ")}
                  </div>
                )}
                {l.budgetRangeText && <div style={{ fontSize: 11, color: "var(--text-ghost)", marginBottom: 8 }}>Budget: {l.budgetRangeText}</div>}
                <EnquiryLine at={l.createdAt} style={{ marginBottom: 8 }} />
                {l.purchasePlan && (
                  <div style={{ marginBottom: 12 }}>
                    <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 5, background: "rgba(56,189,248,0.12)", color: "#38bdf8", fontWeight: 700 }}>{PURCHASE_PLANS[l.purchasePlan] || l.purchasePlan}</span>
                  </div>
                )}
                <div className="flex items-center gap-2 flex-wrap" onClick={e => e.stopPropagation()}>
                  <button onClick={() => { setEditPreOrder(l); setShowPreOrderModal(true); }} style={{ ...S.ghost, flex: 1, justifyContent: "center" }}><Pencil size={11} /> Edit</button>
                  <button onClick={() => copyPreOrderDetails(l)} style={{ ...S.ghost, flex: 1, justifyContent: "center" }}>{copied ? "Copied!" : "Copy Details"}</button>
                  <button onClick={() => void convertPreOrderToBuyer(l)} style={{ ...S.btn, flex: 1, justifyContent: "center", background: "#16a34a" }} title="The car is now available — move this to Buyer Leads">
                    Converted <ArrowRight size={11} />
                  </button>
                </div>
              </div>
              );
            })}
          </div>
          {preOrdersTotal > LEADS_PAGE_SIZE && (
            <div className="flex items-center justify-between mt-4" style={{ fontSize: 12, color: "var(--text-ghost)" }}>
              <span>Showing {(preOrdersPage - 1) * LEADS_PAGE_SIZE + 1}–{Math.min(preOrdersPage * LEADS_PAGE_SIZE, preOrdersTotal)} of {preOrdersTotal}</span>
              <div className="flex items-center gap-2">
                <button disabled={preOrdersPage <= 1} onClick={() => setPreOrdersPage(p => Math.max(1, p - 1))}
                  style={{ ...S.ghost, opacity: preOrdersPage <= 1 ? 0.4 : 1, cursor: preOrdersPage <= 1 ? "default" : "pointer" }}>Previous</button>
                <span>Page {preOrdersPage} of {Math.ceil(preOrdersTotal / LEADS_PAGE_SIZE)}</span>
                <button disabled={preOrdersPage * LEADS_PAGE_SIZE >= preOrdersTotal} onClick={() => setPreOrdersPage(p => p + 1)}
                  style={{ ...S.ghost, opacity: preOrdersPage * LEADS_PAGE_SIZE >= preOrdersTotal ? 0.4 : 1, cursor: preOrdersPage * LEADS_PAGE_SIZE >= preOrdersTotal ? "default" : "pointer" }}>Next</button>
              </div>
            </div>
          )}
          </>
        )
      ) : tab === "dnd" ? (
        <div className="space-y-3">
          {[...dndBuyerLeads, ...dndSellerLeads].map(lead => (
            <div key={lead.id} style={{ ...S.card, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <span style={{
                    fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em",
                    padding: "2px 8px", borderRadius: 999,
                    ...(lead.leadType === "SELLER"
                      ? { background: "rgba(168,85,247,0.15)", color: "#c084fc", border: "1px solid rgba(168,85,247,0.3)" }
                      : { background: "rgba(56,189,248,0.15)", color: "#38bdf8", border: "1px solid rgba(56,189,248,0.3)" }),
                  }}>
                    {lead.leadType === "SELLER" ? "Seller Lead" : "Buyer Lead"}
                  </span>
                  <span style={{ color: "var(--text-primary)", fontWeight: 700, fontSize: 13 }}>{lead.name}</span>
                </div>
                <div style={{ color: "var(--text-ghost)", fontSize: 11 }}>
                  {lead.phone ?? ""}
                  {(lead.interestedMake || lead.interestedModel) ? ` · ${[lead.interestedMake, lead.interestedModel].filter(Boolean).join(" ")}` : ""}
                </div>
              </div>
              <button onClick={() => void setLeadDnd(lead, false)} style={{ ...S.ghost, color: "#4ade80", borderColor: "rgba(74,222,128,0.4)" }}>
                Move to normal
              </button>
            </div>
          ))}
          {dndVehicles.map(vehicle => (
            <div key={vehicle.id} style={{ ...S.card, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <span style={{
                    fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em",
                    padding: "2px 8px", borderRadius: 999,
                    background: "rgba(251,191,36,0.15)", color: "#fbbf24", border: "1px solid rgba(251,191,36,0.3)",
                  }}>
                    Vehicles & Insurance
                  </span>
                  <span style={{ color: "var(--text-primary)", fontWeight: 700, fontSize: 13 }}>{vehicle.make} {vehicle.model}{vehicle.registrationNo ? ` · ${vehicle.registrationNo}` : ""}</span>
                </div>
                <div style={{ color: "var(--text-ghost)", fontSize: 11 }}>
                  {vehicle.ownerName || vehicle.sellerName || "Customer"}
                  {(vehicle.ownerPhone || vehicle.sellerPhone) ? ` · ${vehicle.ownerPhone || vehicle.sellerPhone}` : ""}
                </div>
              </div>
              <button onClick={() => void setVehicleDnd(vehicle, false)} style={{ ...S.ghost, color: "#4ade80", borderColor: "rgba(74,222,128,0.4)" }}>
                Move to normal
              </button>
            </div>
          ))}
          {dndBuyerTotal + dndSellerTotal + dndVehicleTotal === 0 && (
            <div style={{ ...S.card, textAlign: "center", padding: 40, color: "var(--text-ghost)" }}>No contacts are currently marked DND.</div>
          )}
          {dndTotalPages > 1 && (
            <div className="flex items-center justify-between mt-4" style={{ fontSize: 12, color: "var(--text-ghost)" }}>
              <span>Page {dndPage} of {dndTotalPages}</span>
              <div className="flex items-center gap-2">
                <button disabled={dndPage <= 1} onClick={() => setDndPage(page => Math.max(1, page - 1))}
                  style={{ ...S.ghost, opacity: dndPage <= 1 ? 0.4 : 1 }}>Previous</button>
                <button disabled={dndPage >= dndTotalPages} onClick={() => setDndPage(page => page + 1)}
                  style={{ ...S.ghost, opacity: dndPage >= dndTotalPages ? 0.4 : 1 }}>Next</button>
              </div>
            </div>
          )}
        </div>
      ) : tab === "vehicles" ? (
        <>
          {insuranceFollowUps.length > 0 && (
            <div style={{ ...S.card, borderColor: "rgba(251,191,36,0.35)", background: "rgba(251,191,36,0.06)", marginBottom: 16 }}>
              <div className="flex items-center gap-2 mb-3" style={{ color: "#fbbf24", fontWeight: 700, fontSize: 13 }}>
                <Clock size={15} /> Insurance Follow-ups Due ({insuranceFollowUps.length})
              </div>
              <div className="space-y-2">
                {insuranceFollowUps.map(p => {
                  const due = dueLabel(p.nextFollowUpDate);
                  const v = p.vehicle;
                  const customerName = v?.ownerName || v?.sellerName || "";
                  const customerPhone = v?.ownerPhone || v?.sellerPhone || "";
                  return (
                    <div key={p.id}
                      onClick={() => {
                        if (!v) return;
                        setInsuranceFor({ id: v.id, make: v.make ?? "", model: v.model ?? "", status: "IN_STOCK", insurances: [] } as Vehicle);
                        setEditInsuranceRecord(p);
                      }}
                      className="flex items-center justify-between gap-3 rounded-lg p-3 cursor-pointer"
                      style={{ background: "var(--bg-hover)" }}>
                      <div className="min-w-0">
                        <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                          {v ? `${v.make ?? ""} ${v.model ?? ""}`.trim() : "Vehicle"} {v?.registrationNo ? `· ${v.registrationNo}` : ""}
                        </div>
                        <div className="text-xs" style={{ color: "var(--text-ghost)" }}>
                          {customerName || "—"}{customerPhone ? ` · ${customerPhone}` : ""} · {p.provider}
                        </div>
                      </div>
                      <div className="flex items-center gap-2" style={{ flexShrink: 0 }} onClick={e => e.stopPropagation()}>
                        <span style={{ fontSize: 11, fontWeight: 700, color: due.color }}>{due.text || "Due"}</span>
                        <button onClick={() => setFollowUpHistoryFor({ kind: "insurance", id: p.id, name: v ? `${v.make ?? ""} ${v.model ?? ""}`.trim() : "Policy", nextFollowUpDate: p.nextFollowUpDate })}
                          style={{ ...S.ghost, padding: "4px 8px", fontSize: 11 }}>Follow Up</button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          <div style={{ ...S.card, borderColor: "rgba(239,68,68,0.35)", background: "rgba(239,68,68,0.06)", marginBottom: 16 }}>
            <div className="flex items-center gap-2 mb-3 flex-wrap" style={{ color: "#f87171", fontWeight: 700, fontSize: 13 }}>
              <ShieldAlert size={15} /> {insuranceFrom || insuranceTo ? "Insurance Due — Custom Range" : "Insurance Due Within 30 Days"}
              {/* Exact match count for the current range (overdue + upcoming), from the
                  server's real total, not the length of the list below, which is capped. */}
              <span style={{ marginLeft: "auto", fontSize: 13, fontWeight: 700 }}>
                Total: {insuranceTotals.total.toLocaleString("en-IN")} vehicle{insuranceTotals.total === 1 ? "" : "s"}
              </span>
            </div>
            <div className="flex items-center gap-2 mb-3 flex-wrap">
              <span style={{ fontSize: 11, color: "var(--text-ghost)" }}>Expired/due from</span>
              <input type="date" style={S.inp} value={insuranceFrom} onChange={e => setInsuranceFrom(e.target.value)} />
              <span style={{ fontSize: 11, color: "var(--text-ghost)" }}>to</span>
              <input type="date" style={S.inp} value={insuranceTo} onChange={e => setInsuranceTo(e.target.value)} />
              {(insuranceFrom || insuranceTo) && (
                <button onClick={() => { setInsuranceFrom(""); setInsuranceTo(""); }} style={S.ghost}>Reset to 30 days</button>
              )}
            </div>
            {expiringVehiclesData.length > 0 && (
              <>
                <div className="flex gap-1 mb-3">
                  <button onClick={() => setInsuranceDueSubTab("overdue")}
                    style={{ padding: "6px 14px", borderRadius: 8, border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700,
                      background: insuranceDueSubTab === "overdue" ? "#f87171" : "var(--bg-hover)",
                      color: insuranceDueSubTab === "overdue" ? "#1a0505" : "var(--text-sec)" }}>
                    Overdue ({insuranceTotals.overdueTotal})
                  </button>
                  <button onClick={() => setInsuranceDueSubTab("upcoming")}
                    style={{ padding: "6px 14px", borderRadius: 8, border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700,
                      background: insuranceDueSubTab === "upcoming" ? "#fbbf24" : "var(--bg-hover)",
                      color: insuranceDueSubTab === "upcoming" ? "#1a1405" : "var(--text-sec)" }}>
                    Upcoming ({insuranceTotals.upcomingTotal})
                  </button>
                </div>
                <p style={{ fontSize: 11, color: "var(--text-ghost)", marginBottom: 10 }}>
                  Click any entry to open that vehicle and call the customer about renewing their insurance.
                </p>
                {insuranceTotals.truncated && (
                  <p style={{ fontSize: 11, color: "#fbbf24", marginBottom: 10 }}>
                    Showing the {expiringVehiclesData.length} most urgent of {insuranceTotals.total} matches — narrow the date range above to see the rest.
                  </p>
                )}
              </>
            )}
            {(insuranceDueSubTab === "overdue" ? overdueVehicles : upcomingVehicles).length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-ghost)", padding: "8px 0" }}>
                {insuranceDueSubTab === "overdue" ? "Nothing overdue in this range." : (insuranceTo ? "Nothing coming due in this range." : "Nothing coming due in the next 30 days.")}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {(insuranceDueSubTab === "overdue" ? overdueVehicles : upcomingVehicles).map(v => {
                  const badge = insuranceBadge(v.insurances?.[0]);
                  const origin = leadOriginBadge(v);
                  return (
                    <div key={v.id} onClick={() => setDetailVehicle(v)}
                      style={{ background: "var(--bg-hover)", borderRadius: 8, padding: "8px 12px", display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer" }}>
                      <div>
                        <div className="flex items-center gap-2">
                          <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>{v.make} {v.model} {v.registrationNo ? `· ${v.registrationNo}` : ""}</span>
                          {origin && (
                            <span style={{ fontSize: 9, padding: "1px 6px", borderRadius: 4, background: origin.bg, color: origin.color, fontWeight: 700 }}>
                              {origin.text}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: "var(--text-ghost)" }}>{v.ownerName || v.sellerName}</div>
                      </div>
                      {badge && <span style={{ fontSize: 10, fontWeight: 700, color: badge.color }}>{badge.text}</span>}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          {vehicles.length === 0 ? (
            <div style={{ ...S.card, textAlign: "center", padding: 40, color: "var(--text-ghost)" }}>No vehicles yet — convert a lead into a sale to get started.</div>
          ) : (
            <div className="table-wrap">
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <thead>
                  <tr>
                    {["Vehicle", "Registration", "Buyer / Seller", "Status", "Insurance", ""].map(h => (
                      <th key={h} style={{ textAlign: "left", padding: "10px 12px", fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border)" }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {vehicles.map(v => {
                    const st = VEHICLE_STATUS[v.status] || VEHICLE_STATUS.IN_STOCK;
                    const badge = insuranceBadge(v.insurances?.[0]);
                    const origin = leadOriginBadge(v);
                    const currentInsurance = v.insurances?.[0];
                    return (
                      <tr key={v.id} onClick={() => setDetailVehicle(v)} style={{ cursor: "pointer" }}>
                        <td style={{ padding: "10px 12px", fontSize: 13, color: "var(--text-primary)", fontWeight: 600, borderBottom: "1px solid var(--bg-hover)" }}>
                          {v.make} {v.model} {v.variant ? <span style={{ color: "var(--text-ghost)", fontWeight: 400 }}>({v.variant})</span> : null}
                          {v.year ? <span style={{ color: "var(--text-ghost)", fontWeight: 400 }}> · {v.year}</span> : null}
                          {origin && (
                            <div style={{ marginTop: 3 }}>
                              <span style={{ fontSize: 9, padding: "1px 6px", borderRadius: 4, background: origin.bg, color: origin.color, fontWeight: 700 }}>{origin.text}</span>
                            </div>
                          )}
                        </td>
                        <td style={{ padding: "10px 12px", fontSize: 12, color: "var(--text-secondary)", borderBottom: "1px solid var(--bg-hover)" }}>{v.registrationNo || "—"}</td>
                        <td style={{ padding: "10px 12px", fontSize: 12, color: "var(--text-secondary)", borderBottom: "1px solid var(--bg-hover)" }}>
                          {v.status === "SOLD" ? (
                            // Vehicles entered via Add Vehicle keep the customer in the
                            // seller fields even once sold — show them rather than "—".
                            <>
                              <div>{v.ownerName || v.sellerName || "—"}</div>
                              {(v.ownerPhone || v.sellerPhone) && <div style={{ fontSize: 11, color: "var(--text-ghost)" }}>{v.ownerPhone || v.sellerPhone}</div>}
                            </>
                          ) : v.sellerName ? (
                            <>
                              <div>{v.sellerName}</div>
                              {v.sellerPhone && <div style={{ fontSize: 11, color: "var(--text-ghost)" }}>{v.sellerPhone}</div>}
                            </>
                          ) : "—"}
                          {(v.assignedToLabel || employeeName(v.assignedToId)) && <div style={{ fontSize: 10, color: "var(--text-ghost)" }}>Handled by {v.assignedToLabel || employeeName(v.assignedToId)}</div>}
                        </td>
                        <td style={{ padding: "10px 12px", borderBottom: "1px solid var(--bg-hover)" }}>
                          <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 5, background: st.bg, color: st.color, fontWeight: 700 }}>{st.label}</span>
                        </td>
                        <td style={{ padding: "10px 12px", borderBottom: "1px solid var(--bg-hover)" }}>
                          {badge && (
                            <span style={{ fontSize: 11, fontWeight: 700, color: badge.color, display: "flex", alignItems: "center", gap: 4 }}>
                              {badge.color === "#f87171" ? <AlertTriangle size={11} /> : <CheckCircle size={11} />} {badge.text}
                            </span>
                          )}
                        </td>
                        <td style={{ padding: "10px 12px", borderBottom: "1px solid var(--bg-hover)", whiteSpace: "nowrap", position: "relative" }}
                          onClick={e => e.stopPropagation()}>
                          <div className="flex items-center justify-end gap-2">
                            {v.status !== "SOLD" && (
                              <button onClick={() => setMarkSoldFor(v)} style={{ ...S.btn, fontSize: 11, padding: "5px 10px" }}>Mark Sold</button>
                            )}
                            <button
                              onClick={e => { e.stopPropagation(); setVehicleMenuOpenId(vehicleMenuOpenId === v.id ? null : v.id); }}
                              style={{ ...S.ghost, padding: "5px 7px" }} title="More actions">
                              <MoreVertical size={14} />
                            </button>
                            {vehicleMenuOpenId === v.id && (
                              <div onClick={e => e.stopPropagation()} style={{
                                position: "absolute", top: "100%", right: 12, marginTop: 4, zIndex: 20,
                                background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 10,
                                boxShadow: "0 8px 24px rgba(0,0,0,0.25)", minWidth: 180, padding: 4,
                              }}>
                                {[
                                  { label: "Edit Vehicle", icon: <Pencil size={12} />, onClick: () => { setEditVehicle(v); setVehicleMenuOpenId(null); } },
                                  { label: currentInsurance ? "Edit Insurance" : "Add Insurance", icon: <ShieldAlert size={12} />, onClick: () => { setInsuranceFor(v); setEditInsuranceRecord(currentInsurance ?? null); setVehicleMenuOpenId(null); } },
                                  { label: "View Details", icon: <Car size={12} />, onClick: () => { setDetailVehicle(v); setVehicleMenuOpenId(null); } },
                                  { label: "Documents", icon: <FileText size={12} />, onClick: () => { setDetailVehicle(v); setVehicleMenuOpenId(null); } },
                                  { label: "Mark as Buyer", icon: <Tag size={12} />, onClick: () => { setVehicleOrigin(v, "BUYER"); setVehicleMenuOpenId(null); } },
                                  { label: "Mark as Seller", icon: <Tag size={12} />, onClick: () => { setVehicleOrigin(v, "SELLER"); setVehicleMenuOpenId(null); } },
                                  { label: "Mark as New", icon: <Tag size={12} />, onClick: () => { setVehicleOrigin(v, "NEW"); setVehicleMenuOpenId(null); } },
                                ].map(item => (
                                  <button key={item.label} onClick={item.onClick} style={{
                                    display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "8px 10px",
                                    background: "none", border: "none", borderRadius: 6, cursor: "pointer",
                                    fontSize: 12, color: "var(--text-secondary)", textAlign: "left",
                                  }}
                                  onMouseEnter={e => (e.currentTarget.style.background = "var(--bg-hover)")}
                                  onMouseLeave={e => (e.currentTarget.style.background = "none")}>
                                    {item.icon} {item.label}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : tab === "warranty" ? (
        warrantyVehicles.length === 0 ? (
          <div style={{ ...S.card, textAlign: "center", padding: 40, color: "var(--text-ghost)" }}>No warranty-tracked vehicles yet — set a warranty period when marking a vehicle sold.</div>
        ) : (
          <>
          {warrantyTotals.truncated && (
            <p style={{ fontSize: 11, color: "#fbbf24", marginBottom: 10 }}>
              Showing the {warrantyVehicles.length} soonest-expiring of {warrantyTotals.total} warranty-tracked vehicles.
            </p>
          )}
          <div className="table-wrap">
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  {["Vehicle", "Registration", "Buyer", "Sold On", "Warranty"].map(h => (
                    <th key={h} style={{ textAlign: "left", padding: "10px 12px", fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border)" }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {warrantyVehicles.map(v => {
                  const badge = warrantyBadge(v);
                  return (
                    <tr key={v.id}>
                      <td style={{ padding: "10px 12px", fontSize: 13, color: "var(--text-primary)", fontWeight: 600, borderBottom: "1px solid var(--bg-hover)" }}>
                        {v.make} {v.model} {v.variant ? <span style={{ color: "var(--text-ghost)", fontWeight: 400 }}>({v.variant})</span> : null}
                      </td>
                      <td style={{ padding: "10px 12px", fontSize: 12, color: "var(--text-secondary)", borderBottom: "1px solid var(--bg-hover)" }}>{v.registrationNo || "—"}</td>
                      <td style={{ padding: "10px 12px", fontSize: 12, color: "var(--text-secondary)", borderBottom: "1px solid var(--bg-hover)" }}>
                        <div>{v.ownerName || v.sellerName || "—"}</div>
                        {(v.ownerPhone || v.sellerPhone) && <div style={{ fontSize: 11, color: "var(--text-ghost)" }}>{v.ownerPhone || v.sellerPhone}</div>}
                      </td>
                      <td style={{ padding: "10px 12px", fontSize: 12, color: "var(--text-secondary)", borderBottom: "1px solid var(--bg-hover)" }}>
                        {v.soldAt ? new Date(v.soldAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—"}
                        {v.warrantyMonths ? <div style={{ fontSize: 11, color: "var(--text-ghost)" }}>{v.warrantyMonths} month{v.warrantyMonths !== 1 ? "s" : ""}</div> : null}
                      </td>
                      <td style={{ padding: "10px 12px", borderBottom: "1px solid var(--bg-hover)" }}>
                        {badge && (
                          <span style={{ fontSize: 11, fontWeight: 700, color: badge.color, display: "flex", alignItems: "center", gap: 4 }}>
                            {badge.color === "#f87171" ? <AlertTriangle size={11} /> : <CheckCircle size={11} />} {badge.text}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
        )
      ) : tab === "followups" ? (
        <>
          {/* Section + date filters — slices the merged Buyer/Seller/Vehicles
              & Insurance worklist below without a re-fetch. */}
          <div className="flex items-center gap-2 mb-4 flex-wrap">
            {(["ALL", "BUYER", "SELLER", "VEHICLE_INSURANCE"] as const).map(sec => (
              <button key={sec} onClick={() => setFollowUpSection(sec)}
                style={{
                  ...S.ghost, padding: "6px 12px",
                  ...(followUpSection === sec ? { background: "#38bdf8", color: "#06273a", borderColor: "#38bdf8" } : {}),
                }}>
                {sec === "ALL" ? "All Sections" : FOLLOWUP_SECTION_LABEL[sec]}
              </button>
            ))}
            <div className="flex items-center gap-2 ml-auto">
              <label style={{ fontSize: 11, color: "var(--text-ghost)" }}>From</label>
              <input type="date" style={S.inp} value={followUpDateFrom} onChange={e => setFollowUpDateFrom(e.target.value)} />
              <label style={{ fontSize: 11, color: "var(--text-ghost)" }}>To</label>
              <input type="date" style={S.inp} value={followUpDateTo} onChange={e => setFollowUpDateTo(e.target.value)} />
              {(followUpDateFrom || followUpDateTo) && (
                <button onClick={() => { setFollowUpDateFrom(""); setFollowUpDateTo(""); }} style={S.ghost}>Clear dates</button>
              )}
            </div>
          </div>
          {filteredFollowUps.length === 0 ? (
            <div style={{ ...S.card, textAlign: "center", padding: 40, color: "var(--text-ghost)" }}>No follow-ups match this filter.</div>
          ) : (
            <div className="space-y-4">
              {(["overdue", "today", "upcoming"] as const).map(group => {
                const groupItems = filteredFollowUps.filter(f => dueLabel(f.nextFollowUpDate).group === group);
                if (groupItems.length === 0) return null;
                const groupLabel = group === "overdue" ? "Overdue" : group === "today" ? "Due Today" : "Upcoming";
                const groupColor = group === "overdue" ? "#f87171" : group === "today" ? "#fbbf24" : "var(--text-ghost)";
                return (
                  <div key={group}>
                    <p style={{ fontSize: 11, fontWeight: 700, color: groupColor, textTransform: "uppercase", letterSpacing: "0.05em", margin: "0 0 8px" }}>{groupLabel} ({groupItems.length})</p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      {groupItems.map(f => {
                        const due = dueLabel(f.nextFollowUpDate);
                        const sectionBadge = FOLLOWUP_SECTION_BADGE[f.section];
                        if (f.kind === "lead") {
                          const l = f.lead;
                          const st = LEAD_STATUS[l.status] || LEAD_STATUS.NEW;
                          return (
                            <div key={`lead-${f.id}`} style={S.card}>
                              <div className="flex items-start justify-between mb-2">
                                <div style={{ fontSize: 14, fontWeight: 700, color: "var(--text-primary)" }}>{l.name}</div>
                                <span style={{ fontSize: 9, padding: "2px 7px", borderRadius: 5, background: sectionBadge.bg, color: sectionBadge.color, fontWeight: 700 }}>
                                  {FOLLOWUP_SECTION_LABEL[f.section]}
                                </span>
                              </div>
                              {(l.interestedMake || l.interestedModel) && (
                                <div style={{ fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
                                  {[l.interestedMake, l.interestedModel].filter(Boolean).join(" ")}
                                </div>
                              )}
                              <div className="flex items-center gap-3 mb-2" style={{ fontSize: 12, color: "var(--text-ghost)" }}>
                                {l.phone && <span className="flex items-center gap-1"><Phone size={11} /> {l.phone}</span>}
                                <WhatsAppChip lead={l} onClick={setWhatsAppFor} />
                              </div>
                              <div className="flex items-center justify-between">
                                <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 5, background: st.bg, color: st.color, fontWeight: 700 }}>{st.label}</span>
                                <span style={{ fontSize: 11, fontWeight: 700, color: due.color }}>{due.text}</span>
                              </div>
                              {(l.assignedToLabel || l.assignedTo?.name) && <div style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 6 }}>Assigned to: <strong style={{ color: "var(--text-secondary)" }}>{l.assignedToLabel || l.assignedTo?.name}</strong></div>}
                              <EnquiryLine at={l.createdAt} style={{ marginTop: 6 }} />
                              {!!l.linkedLeads?.length && <div style={{ marginTop: 8 }}><LinkedLeadChips lead={l} onOpen={openLeadById} /></div>}
                              <div className="flex items-center gap-2" style={{ marginTop: 8 }}>
                                <button onClick={() => { setEditLead(l); setShowLeadModal(true); }} style={{ ...S.ghost, flex: 1, justifyContent: "center" }}><Pencil size={11} /> Edit</button>
                                <button onClick={() => setFollowUpHistoryFor({ kind: "lead", id: l.id, name: l.name, nextFollowUpDate: l.nextFollowUpDate })} style={{ ...S.btn, flex: 1, justifyContent: "center" }}>Follow Up</button>
                              </div>
                            </div>
                          );
                        }
                        const p = f.policy;
                        const v = p.vehicle;
                        const customerName = v?.ownerName || v?.sellerName || "";
                        const customerPhone = v?.ownerPhone || v?.sellerPhone || "";
                        return (
                          <div key={`ins-${f.id}`} style={S.card}>
                            <div className="flex items-start justify-between mb-2">
                              <div style={{ fontSize: 14, fontWeight: 700, color: "var(--text-primary)" }}>
                                {v ? `${v.make ?? ""} ${v.model ?? ""}`.trim() : "Vehicle"}{v?.registrationNo ? ` · ${v.registrationNo}` : ""}
                              </div>
                              <span style={{ fontSize: 9, padding: "2px 7px", borderRadius: 5, background: sectionBadge.bg, color: sectionBadge.color, fontWeight: 700 }}>
                                {FOLLOWUP_SECTION_LABEL[f.section]}
                              </span>
                            </div>
                            <div style={{ fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>{p.provider}</div>
                            <div className="flex items-center gap-3 mb-2" style={{ fontSize: 12, color: "var(--text-ghost)" }}>
                              {customerName && <span>{customerName}</span>}
                              {customerPhone && <span className="flex items-center gap-1"><Phone size={11} /> {customerPhone}</span>}
                            </div>
                            <div className="flex items-center justify-between">
                              <span style={{ fontSize: 11, fontWeight: 700, color: due.color }}>{due.text || "Due"}</span>
                            </div>
                            {(v?.assignedToLabel || employeeName(v?.assignedToId)) && <div style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 6 }}>Assigned to: <strong style={{ color: "var(--text-secondary)" }}>{v?.assignedToLabel || employeeName(v?.assignedToId)}</strong></div>}
                            <div className="flex items-center gap-2" style={{ marginTop: 8 }}>
                              <button
                                onClick={() => { if (!v) return; setInsuranceFor({ id: v.id, make: v.make ?? "", model: v.model ?? "", status: "IN_STOCK", insurances: [] } as Vehicle); setEditInsuranceRecord(p); }}
                                style={{ ...S.ghost, flex: 1, justifyContent: "center" }}><Pencil size={11} /> Edit</button>
                              <button
                                onClick={() => setFollowUpHistoryFor({ kind: "insurance", id: p.id, name: v ? `${v.make ?? ""} ${v.model ?? ""}`.trim() : "Policy", nextFollowUpDate: p.nextFollowUpDate })}
                                style={{ ...S.btn, flex: 1, justifyContent: "center" }}>Follow Up</button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <div>
          {/* Reports filters — the tab's own, independent of the lead tabs */}
          <div style={{ ...S.card, marginBottom: 16 }}>
            <div className="flex items-center gap-2 flex-wrap">
              <span style={{ fontSize: 11, color: "var(--text-ghost)", fontWeight: 700 }}>Period</span>
              <select style={S.inp} value={reportDateMode}
                onChange={e => {
                  const mode = e.target.value as LeadDateMode;
                  const today = new Date();
                  if (mode === "month" && !reportMonth) setReportMonth(localYmd(today).slice(0, 7));
                  if (mode === "custom" && !reportFrom && !reportTo) {
                    setReportFrom(localYmd(new Date(today.getFullYear(), today.getMonth(), 1)));
                    setReportTo(localYmd(today));
                  }
                  setReportDateMode(mode);
                }}>
                <option value="">All time</option>
                <option value="today">Today</option>
                <option value="last7">Last 7 days</option>
                <option value="this_month">This month</option>
                <option value="last_month">Last month</option>
                <option value="this_year">This year</option>
                <option value="month">Choose month…</option>
                <option value="custom">Custom range…</option>
              </select>
              {reportDateMode === "month" && <input type="month" style={S.inp} value={reportMonth} onChange={e => setReportMonth(e.target.value)} />}
              {reportDateMode === "custom" && (
                <>
                  <input type="date" style={S.inp} value={reportFrom} max={reportTo || undefined} onChange={e => setReportFrom(e.target.value)} aria-label="From date" />
                  <span style={{ fontSize: 11, color: "var(--text-ghost)" }}>to</span>
                  <input type="date" style={S.inp} value={reportTo} min={reportFrom || undefined} onChange={e => setReportTo(e.target.value)} aria-label="To date" />
                </>
              )}
              {canSeeBuyer && canSeeSeller && (
                <select style={S.inp} value={reportSection} onChange={e => { setReportSection(e.target.value as "BUYER" | "SELLER"); setReportStatus(""); }}>
                  <option value="BUYER">Buyer leads</option>
                  <option value="SELLER">Seller leads</option>
                </select>
              )}
              <select style={S.inp} value={reportSalesperson} onChange={e => setReportSalesperson(e.target.value)}>
                <option value="">All salespeople</option>
                {employees.map(emp => <option key={emp.id} value={emp.id}>{emp.name}</option>)}
              </select>
            </div>
            <p style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 8 }}>
              Showing {reportSection === "SELLER" ? "seller" : "buyer"} leads enquired {reportPeriodLabel}
              {reportSalesperson ? ` · ${employeeName(reportSalesperson) ?? "selected salesperson"}` : " · all salespeople"}
            </p>
          </div>

          {/* Leads in the period — click a card to choose what "Download leads" downloads */}
          {(() => {
            const cat = reportSection === "SELLER" ? reportStats?.seller : reportStats?.buyer;
            const cards = [
              { key: "", label: `All ${reportSection === "SELLER" ? "seller" : "buyer"} leads`, value: cat?.total ?? 0, color: "#818cf8" },
              ...LEAD_STATUSES.map(s => ({ key: s, label: LEAD_STATUS[s].label, value: cat?.byStatus?.find(row => row.status === s)?._count ?? 0, color: LEAD_STATUS[s].color })),
            ];
            return (
              <div style={{ ...S.card, marginBottom: 16 }}>
                <div className="flex items-center justify-between gap-2 flex-wrap mb-3">
                  <div style={{ fontWeight: 700, fontSize: 13, color: "var(--text-primary)" }}>Leads</div>
                  <button onClick={downloadReportLeads} disabled={!!reportDownloading} style={{ ...S.ghost, opacity: reportDownloading ? 0.6 : 1 }}>
                    <FileSpreadsheet style={{ width: 13, height: 13 }} />
                    {reportDownloading === "leads" ? "Preparing…" : `Download ${reportStatus ? LEAD_STATUS[reportStatus].label.toLowerCase() : "all"} leads`}
                  </button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-5 lg:grid-cols-10 gap-2">
                  {cards.map(c => (
                    <button key={c.key || "all"} onClick={() => setReportStatus(c.key)}
                      style={{ ...S.card, padding: "10px 12px", textAlign: "left", cursor: "pointer", border: `1px solid ${reportStatus === c.key ? c.color : "var(--border)"}` }}>
                      <div className="text-lg font-bold" style={{ color: c.color }}>{c.value}</div>
                      <div className="text-[11px] leading-tight" style={{ color: "var(--text-ghost)" }}>{c.label}</div>
                    </button>
                  ))}
                </div>
                <p style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 8 }}>Click a card to choose which leads to download. Do-not-call leads are left out, as on the lead tabs.</p>
              </div>
            );
          })()}

          {/* Insurance and sales in the period */}
          {canSeeInsurance && reportSummary && (
            <div style={{ ...S.card, marginBottom: 16 }}>
              <div style={{ fontWeight: 700, fontSize: 13, color: "var(--text-primary)", marginBottom: 12 }}>Insurance & sales</div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div style={{ ...S.card, padding: "12px 14px" }}>
                  <div className="text-xl font-bold" style={{ color: "#4ade80" }}>{reportSummary.renewals.count.toLocaleString("en-IN")}</div>
                  <div className="text-[11px]" style={{ color: "var(--text-ghost)" }}>Insurance renewed{reportSummary.renewals.premium > 0 ? ` · ₹${reportSummary.renewals.premium.toLocaleString("en-IN")} premium` : ""}</div>
                  <button onClick={downloadRenewals} disabled={!!reportDownloading} style={{ ...S.ghost, marginTop: 8, fontSize: 11, opacity: reportDownloading ? 0.6 : 1 }}>
                    <FileSpreadsheet style={{ width: 12, height: 12 }} /> {reportDownloading === "renewals" ? "Preparing…" : "Download list"}
                  </button>
                </div>
                <div style={{ ...S.card, padding: "12px 14px" }}>
                  <div className="text-xl font-bold" style={{ color: "#f87171" }}>{reportSummary.expiring.count.toLocaleString("en-IN")}</div>
                  <div className="text-[11px]" style={{ color: "var(--text-ghost)" }}>Expiring in this period, not renewed yet</div>
                  <button onClick={downloadExpiring} disabled={!!reportDownloading} style={{ ...S.ghost, marginTop: 8, fontSize: 11, opacity: reportDownloading ? 0.6 : 1 }}>
                    <FileSpreadsheet style={{ width: 12, height: 12 }} /> {reportDownloading === "expiring" ? "Preparing…" : "Download list"}
                  </button>
                </div>
                <div style={{ ...S.card, padding: "12px 14px" }}>
                  <div className="text-xl font-bold" style={{ color: "#38bdf8" }}>{reportSummary.sold.count.toLocaleString("en-IN")}</div>
                  <div className="text-[11px]" style={{ color: "var(--text-ghost)" }}>Vehicles sold{reportSummary.sold.revenue > 0 ? ` · ₹${reportSummary.sold.revenue.toLocaleString("en-IN")}` : ""}</div>
                </div>
              </div>
              <p style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 8 }}>
                Renewed = a policy staff added in this period, or an imported record staff updated to a new insurer and expiry in this period, running at least 6 months past that date. Each renewal counts once; edits that only add a reminder don't count.
                Insurance figures cover all salespeople.
                {(reportSummary.renewals.truncated || reportSummary.expiring.truncated) && " Lists are capped at 5,000 rows — narrow the period to download the rest."}
              </p>
            </div>
          )}

          {/* Month by month */}
          <div style={S.card}>
            <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
              <div style={{ fontWeight: 700, fontSize: 13, color: "var(--text-primary)" }}>Month by month — {reportSection === "SELLER" ? "seller" : "buyer"} leads</div>
              <button onClick={downloadMonthly} disabled={!!reportDownloading || !monthlyReport.length} style={{ ...S.ghost, opacity: reportDownloading || !monthlyReport.length ? 0.6 : 1 }}>
                <FileSpreadsheet style={{ width: 13, height: 13 }} /> {reportDownloading === "monthly" ? "Preparing…" : "Download table"}
              </button>
            </div>
            <div className="table-wrap">
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <thead>
                  <tr>
                    {["Month", "Total Enq.", ...LEAD_STATUSES.map(s => LEAD_STATUS[s].label), "TD Done", "Conv %"].map(h => (
                      <th key={h} style={{ textAlign: "left", padding: "10px 12px", fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border)", whiteSpace: "nowrap" }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {monthlyReport.map((m) => (
                    <tr key={m.month}>
                      <td style={{ padding: "10px 12px", fontSize: 13, color: "var(--text-primary)", fontWeight: 600, borderBottom: "1px solid var(--bg-hover)", whiteSpace: "nowrap" }}>
                        {new Date(Number(m.month.slice(0, 4)), Number(m.month.slice(5, 7)) - 1, 1).toLocaleDateString("en-IN", { month: "short", year: "2-digit" })}
                        {m.isHistorical && <span style={{ marginLeft: 6, fontSize: 9, padding: "1px 6px", borderRadius: 4, background: "var(--bg-hover)", color: "var(--text-ghost)", fontWeight: 700 }}>IMPORTED</span>}
                      </td>
                      <td style={{ padding: "10px 12px", fontSize: 13, color: "var(--text-primary)", fontWeight: 700, borderBottom: "1px solid var(--bg-hover)" }}>{m.totalEnquiries}</td>
                      {LEAD_STATUSES.map(s => (
                        <td key={s} style={{ padding: "10px 12px", fontSize: 12, color: LEAD_STATUS[s].color, borderBottom: "1px solid var(--bg-hover)" }}>{m.byStatus?.[s] ?? 0}</td>
                      ))}
                      <td style={{ padding: "10px 12px", fontSize: 12, color: "#4ade80", borderBottom: "1px solid var(--bg-hover)" }}>{m.testDrivesDone}</td>
                      <td style={{ padding: "10px 12px", fontSize: 12, color: m.conversionRate > 20 ? "#4ade80" : "var(--text-ghost)", fontWeight: 700, borderBottom: "1px solid var(--bg-hover)" }}>{m.conversionRate}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p style={{ fontSize: 11, color: "var(--text-ghost)", marginTop: 8 }}>
              Each row adds up: Total = the status columns. TD Done counts the "Test Drive Done" tick-box or the "TD Done" stage. Months follow your local time.
            </p>
            {monthlyReport.length > 0 && (
              <div style={{ paddingTop: 12 }}>
                <p style={{ fontSize: 11, color: "var(--text-ghost)", marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.05em", fontWeight: 700 }}>By Source (all months shown)</p>
                <div className="flex flex-wrap gap-2">
                  {Object.entries(
                    monthlyReport.reduce((acc: Record<string, number>, m) => {
                      for (const [k, v] of Object.entries(m.bySource as Record<string, number>)) acc[k] = (acc[k] ?? 0) + v;
                      return acc;
                    }, {})
                  ).map(([src, count]) => (
                    <span key={src} style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text-secondary)" }}>
                      {SOURCES[src] || src}: <strong style={{ color: "var(--text-primary)" }}>{count as number}</strong>
                    </span>
                  ))}
                </div>
              </div>
            )}
            {monthlyReport.some((m) => m.salesBySource) && (
              <div style={{ paddingTop: 12 }}>
                <p style={{ fontSize: 11, color: "var(--text-ghost)", marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.05em", fontWeight: 700 }}>Sales by Source (imported months)</p>
                <div className="flex flex-wrap gap-2">
                  {Object.entries(
                    monthlyReport.reduce((acc: Record<string, number>, m) => {
                      for (const [k, v] of Object.entries((m.salesBySource ?? {}) as Record<string, number>)) acc[k] = (acc[k] ?? 0) + v;
                      return acc;
                    }, {})
                  ).filter(([, count]) => (count as number) > 0).map(([src, count]) => (
                    <span key={src} style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text-secondary)" }}>
                      {SOURCES[src] || src}: <strong style={{ color: "#4ade80" }}>{count as number}</strong>
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {showLeadModal && (
        <LeadModal
          key={editLead?.id ?? "new"}
          lead={editLead}
          defaultLeadType={tab === "sellerleads" ? "SELLER" : "BUYER"}
          onClose={() => setShowLeadModal(false)}
          onSaved={load}
          onConvert={(l) => { setShowLeadModal(false); if (l.leadType === "SELLER") setAcquireLead(l); else setConvertLead(l); }}
          onAddCounterpart={(seed) => { setShowLeadModal(false); setCounterpartSeed(seed); }}
          onOpenLead={openLeadById}
        />
      )}
      {counterpartSeed && (
        <LeadModal
          lead={null}
          defaultLeadType={counterpartSeed.leadType}
          seedValues={counterpartSeed.values}
          onClose={() => setCounterpartSeed(null)}
          onSaved={load}
          onOpenLead={openLeadById}
        />
      )}
      {showImport && <ImportModal leadType={tab === "sellerleads" ? "SELLER" : "BUYER"} onClose={() => setShowImport(false)} onImported={load} />}
      {showPreOrderModal && (
        <PreOrderModal lead={editPreOrder} onClose={() => setShowPreOrderModal(false)} onSaved={load} />
      )}
      {convertLead && <ConvertModal lead={convertLead} onClose={() => setConvertLead(null)} onConverted={() => { load(); setTab("vehicles"); }} />}
      {insuranceFor && (
        <InsuranceModal vehicle={insuranceFor} existing={editInsuranceRecord ?? undefined}
          onClose={() => { setInsuranceFor(null); setEditInsuranceRecord(null); }} onSaved={load} />
      )}
      {followUpHistoryFor && (
        <FollowUpHistoryModal
          title={followUpHistoryFor.name}
          listUrl={followUpHistoryFor.kind === "lead" ? `/cars/leads/${followUpHistoryFor.id}/activities` : `/cars/insurance/${followUpHistoryFor.id}/activities`}
          postUrl={followUpHistoryFor.kind === "lead" ? `/cars/leads/${followUpHistoryFor.id}/activities` : `/cars/insurance/${followUpHistoryFor.id}/activities`}
          currentFollowUpDate={followUpHistoryFor.nextFollowUpDate}
          onClose={() => setFollowUpHistoryFor(null)}
          onLogged={load}
        />
      )}
      {whatsAppFor && (
        <WhatsAppModal lead={whatsAppFor} onClose={() => setWhatsAppFor(null)} onLogged={load} />
      )}
      {detailVehicle && (
        <VehicleDetailModal vehicle={detailVehicle} onClose={() => setDetailVehicle(null)}
          onEdit={() => { setEditVehicle(detailVehicle); setDetailVehicle(null); }}
          onEditInsurance={() => { setInsuranceFor(detailVehicle); setEditInsuranceRecord(detailVehicle.insurances?.[0] ?? null); setDetailVehicle(null); }}
          onSaveNotes={async notes => {
            const response = await api.patch(`/cars/vehicles/${detailVehicle.id}`, { notes });
            setDetailVehicle(response.data.data);
            await load();
          }}
          onToggleDnd={setVehicleDnd}
          actionError={actionError} />
      )}
      {(showAddVehicle || acquireLead || editVehicle) && (
        <AddVehicleModal employees={employees} lead={acquireLead} vehicle={editVehicle}
          onClose={() => { setShowAddVehicle(false); setAcquireLead(null); setEditVehicle(null); }}
          onSaved={() => { load(); if (acquireLead) setTab("vehicles"); }} />
      )}
      {showVehicleImport && <VehicleImportModal onClose={() => setShowVehicleImport(false)} onImported={load} />}
      {showHistoricalImport && <HistoricalStatsModal onClose={() => setShowHistoricalImport(false)} onImported={load} />}
      {markSoldFor && <MarkSoldModal vehicle={markSoldFor} onClose={() => setMarkSoldFor(null)} onSold={load} />}
    </div>
  );
}
