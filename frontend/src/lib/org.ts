import type { OrganizationSummary } from "@/types";

/**
 * White Band Associates gets a few organisation-specific UI rules
 * (hidden nav sections, a fixed designation list, …).
 * Match is resilient: by seeded id, by slug prefix, or by exact name.
 */
export function isWBAOrg(org?: OrganizationSummary | null): boolean {
  if (!org) return false;
  return (
    org.id === "wba_org_prod_001" ||
    (org.slug ?? "").toLowerCase().startsWith("white-band-associates") ||
    (org.name ?? "").trim().toLowerCase() === "white band associates"
  );
}

/**
 * Shreya Cars — resilient id/slug/name match, same pattern as isWBAOrg.
 * See backend/src/utils/shreyaCarsOrg.ts for the server-side enforcement
 * this UI hint mirrors.
 */
export function isShreyaCarsOrg(org?: OrganizationSummary | null): boolean {
  if (!org) return false;
  return (
    org.id === "cmtwopdf700002tgratd6cymj" ||
    (org.slug ?? "").toLowerCase() === "shreya-cars" ||
    (org.name ?? "").trim().toLowerCase() === "shreya cars"
  );
}

// WBA: assigning a lead/project to an employee is restricted to this one
// person, not a role — matches the same check enforced server-side in
// backend/src/utils/wbaOrg.ts (the UI hint here is cosmetic; the API call
// is what actually rejects anyone else's attempt).
const WBA_ASSIGNMENT_MANAGER_EMAIL = "c.shubham@whitebandassociates.com";

export function isWBAAssignmentManager(email?: string | null): boolean {
  return (email ?? "").trim().toLowerCase() === WBA_ASSIGNMENT_MANAGER_EMAIL;
}

/** Who may assign WBA leads: Shubham, plus the org owner (mirrors the backend rule). */
export function canAssignWBALeads(email?: string | null, role?: string | null): boolean {
  return isWBAAssignmentManager(email) || role === "OWNER";
}

/** Designations offered strictly for White Band Associates (VAPT / GRC / training focused). */
export const WBA_DESIGNATIONS = [
  "VAPT Intern",
  "GRC Intern",
  "Sales Intern",
  "Cyber Security Analyst",
  "Sales Manager",
  "Sales Executive",
  "Networking Tutor",
  "Linux Tutor",
  "CS Tutor",
  "Ethical Hacking Tutor",
] as const;

/** Departments for White Band Associates. */
export const WBA_DEPARTMENTS = ["Training", "Services"] as const;

/** Salary types for White Band Associates (map to the SalaryType enum). */
export const WBA_SALARY_TYPES = [
  { value: "FIXED", label: "Fixed" },
  { value: "UNPAID", label: "Unpaid" },
  { value: "INCENTIVE", label: "Incentive" },
] as const;

/** Leave types for White Band Associates — adds Half Day to the standard list. */
export const WBA_LEAVE_TYPES = [
  "Half Day",
  "Annual",
  "Sick",
  "Casual",
  "Compensatory",
  "Unpaid",
  "Other",
] as const;

/**
 * Deployra Private Limited (our own org) — CRM only tracks Customers, no
 * Supplier concept. Matches the same resilient id/slug/name pattern as WBA.
 * Server-side enforcement is in backend/src/utils/deployraOrg.ts.
 */
export function isDeployraOrg(org?: OrganizationSummary | null): boolean {
  if (!org) return false;
  return (
    org.id === "cmtwpl9wt0000yojyu7he2z6n" ||
    (org.slug ?? "").toLowerCase() === "deployra-private-limited" ||
    (org.name ?? "").trim().toLowerCase() === "deployra private limited"
  );
}
