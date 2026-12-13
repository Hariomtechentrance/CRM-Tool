// Shared Lead Management constants and helpers (kept out of the component
// files so those only export components).

export const STATUS_CONFIG: Record<string, { label: string; color: string; bg: string }> = {
  NEW:         { label: "New",         color: "#818cf8", bg: "#1e1b4b" },
  CONTACTED:   { label: "Contacted",   color: "#fbbf24", bg: "#451a03" },
  QUALIFIED:   { label: "Qualified",   color: "#34d399", bg: "#064e3b" },
  PROPOSAL:    { label: "Proposal",    color: "#60a5fa", bg: "#1e3a5f" },
  NEGOTIATION: { label: "Negotiation", color: "#f97316", bg: "#431407" },
  WON:         { label: "Won",         color: "#4ade80", bg: "#14532d" },
  LOST:        { label: "Lost",        color: "#f87171", bg: "#450a0a" },
};

// How keen the lead is — separate from the pipeline stage and the A–D grade.
export const RATING_CONFIG: Record<string, { label: string; color: string; bg: string; icon: string }> = {
  HOT:    { label: "Hot",    color: "#f87171", bg: "#450a0a", icon: "🔥" },
  WARM:   { label: "Warm",   color: "#fb923c", bg: "#431407", icon: "☀️" },
  NORMAL: { label: "Normal", color: "#94a3b8", bg: "#1e293b", icon: "•" },
  COLD:   { label: "Cold",   color: "#60a5fa", bg: "#172554", icon: "❄️" },
};
export const RATINGS = ["HOT", "WARM", "NORMAL", "COLD"] as const;

export const ACTIVITY_LABEL: Record<string, string> = {
  CALL: "Call", EMAIL: "Email", WHATSAPP: "WhatsApp", MEETING: "Meeting", NOTE: "Note",
  STATUS_CHANGE: "Stage changed", ASSIGNMENT: "Assignment", RATING: "Rating changed", CONVERTED: "Project started",
};
export const ACTIVITY_COLOR: Record<string, string> = {
  CALL: "#60a5fa", EMAIL: "#818cf8", WHATSAPP: "#4ade80", MEETING: "#f472b6", NOTE: "#fbbf24",
  STATUS_CHANGE: "#94a3b8", ASSIGNMENT: "#a78bfa", RATING: "#fb923c", CONVERTED: "#4ade80",
};
export const WORK_ACTIVITY_TYPES = ["CALL", "EMAIL", "WHATSAPP", "MEETING", "NOTE"];

export const fmtDateTime = (d?: string | null) =>
  d ? new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
export const fmtDate = (d?: string | null) =>
  d ? new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "";

/** Today's date in IST as YYYY-MM-DD (the backend's date filters are IST days). */
export function istToday(offsetDays = 0): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000 + offsetDays * 86400000).toISOString().slice(0, 10);
}

export interface ExportedLead {
  name: string; company: string | null; phone: string | null; phone2: string | null; email: string | null; website: string | null;
  city: string | null; industry: string | null; source: string; status: string; rating: string | null; leadGrade: string | null;
  value: number | null; tags: string[]; notes: string | null; isDoNotCall: boolean; campaign: string | null;
  assignedTo: string | null; createdBy: string | null; createdAt: string; nextFollowUpDate: string | null; noFollowUp: boolean;
  lastContactedAt: string | null; convertedAt: string | null; activityCount: number;
  lastActivity: { type: string; callOutcome: string | null; description: string; createdAt: string; by: string | null } | null;
}

/** Build and download the leads Excel file from /leads/export rows. */
export async function downloadLeadsExcel(rows: ExportedLead[], fileLabel: string): Promise<void> {
  const XLSX = await import("xlsx");
  const sheetRows = rows.map(l => ({
    "Name": l.name,
    "Company": l.company ?? "",
    "Phone": l.phone ?? "",
    "Alt Phone": l.phone2 ?? "",
    "Email": l.email ?? "",
    "City": l.city ?? "",
    "Industry": l.industry ?? "",
    "Source": l.source.replace(/_/g, " "),
    "Status": STATUS_CONFIG[l.status]?.label ?? l.status,
    "Rating": l.rating ? RATING_CONFIG[l.rating]?.label ?? l.rating : "",
    "Grade": l.leadGrade ?? "",
    "Deal Value (₹)": l.value ?? "",
    "Assigned To": l.assignedTo ?? "Unassigned",
    "Next Follow-up": l.noFollowUp ? "Not needed" : fmtDateTime(l.nextFollowUpDate),
    "Last Contacted": fmtDateTime(l.lastContactedAt),
    "Activities Logged": l.activityCount,
    "Last Activity": l.lastActivity
      ? `${ACTIVITY_LABEL[l.lastActivity.type] ?? l.lastActivity.type}${l.lastActivity.callOutcome ? ` (${l.lastActivity.callOutcome.replace(/_/g, " ").toLowerCase()})` : ""} — ${fmtDateTime(l.lastActivity.createdAt)}${l.lastActivity.by ? ` by ${l.lastActivity.by}` : ""}`
      : "",
    "Last Activity Notes": l.lastActivity?.description ?? "",
    "Tags": (l.tags ?? []).join(", "),
    "Notes": l.notes ?? "",
    "Do Not Call": l.isDoNotCall ? "Yes" : "",
    "Campaign": l.campaign ?? "",
    "Added By": l.createdBy ?? "",
    "Added On": fmtDateTime(l.createdAt),
    "Won On": fmtDate(l.convertedAt),
  }));
  const ws = XLSX.utils.json_to_sheet(sheetRows);
  ws["!cols"] = Object.keys(sheetRows[0] ?? { Name: "" }).map(k => ({ wch: Math.min(Math.max(k.length + 2, 12), k.includes("Notes") ? 50 : 28) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Leads");
  XLSX.writeFile(wb, `leads-${fileLabel}.xlsx`);
}
