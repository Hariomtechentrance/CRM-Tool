import { useState, useEffect, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import api from "@/lib/api";
import CustomFieldRenderer from "@/components/CustomFieldRenderer";
import { useTranslation } from 'react-i18next';
import { kPhone, kAlpha } from "@/lib/fieldRules";
import { useAuthStore } from "@/stores/authStore";
import { isWBAOrg, canAssignWBALeads, isDeployraOrg } from "@/lib/org";
import { WBA_CATEGORIES } from "@/pages/wba/WBAPage";
import { STATUS_CONFIG, RATING_CONFIG, RATINGS, istToday, downloadLeadsExcel, type ExportedLead } from "./leadsShared";
import LeadHistoryModal from "./LeadHistoryModal";
import TeamReport from "./TeamReport";

const LEAD_FIELD_FILTER: Record<string, React.KeyboardEventHandler<HTMLInputElement>> = { phone: kPhone, phone2: kPhone, city: kAlpha };
const LEAD_FIELD_MAXLEN: Record<string, number> = { phone: 15, phone2: 15, city: 100 };
import {
  Phone, Mail, Plus, Search, X, Upload,
  User, Clock, CheckCircle, PhoneCall,
  MessageSquare, Calendar, RefreshCw, ArrowRight, Trash2, Download, History,
} from "lucide-react";
import ConfirmDialog from "@/components/ConfirmDialog";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";

const S = {
  inp: { background: "var(--bg-hover)", border: "1px solid var(--border-input)", borderRadius: 8, padding: "8px 12px", color: "var(--text-primary)", fontSize: 12, outline: "none" } as React.CSSProperties,
  btn: { background: "linear-gradient(135deg,#6366f1,#8b5cf6)", border: "none", color: "#fff", padding: "8px 16px", borderRadius: 8, cursor: "pointer", fontWeight: 600, fontSize: 12, display: "flex", alignItems: "center", gap: 6 } as React.CSSProperties,
  ghost: { background: "var(--bg-hover)", border: "1px solid var(--border)", color: "var(--text-secondary)", padding: "7px 12px", borderRadius: 8, cursor: "pointer", fontSize: 12, display: "flex", alignItems: "center", gap: 5 } as React.CSSProperties,
  card: { background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, padding: 16 } as React.CSSProperties,
};

const SOURCES = ["WEBSITE","REFERRAL","SOCIAL_MEDIA","EMAIL","PHONE","EXHIBITION","JUSTDIAL","INDIAMART","FACEBOOK","INSTAGRAM","WHATSAPP","OTHER"];
const CALL_OUTCOMES = ["ANSWERED","NO_ANSWER","BUSY","CALLBACK_REQUESTED","WRONG_NUMBER","VOICEMAIL"];
const GRADES = ["A","B","C","D"];
const GRADE_COLOR: Record<string,string> = { A:"#4ade80", B:"#60a5fa", C:"#fbbf24", D:"#f87171" };

interface Lead {
  id: string; name: string; company?: string; email?: string; website?: string; phone?: string; phone2?: string;
  city?: string; industry?: string; source: string; status: string; value?: number;
  score: number; leadGrade?: string; rating?: string | null; isDoNotCall: boolean; tags: string[]; notes?: string;
  nextFollowUpDate?: string; noFollowUp?: boolean; lastContactedAt?: string; assignedToId?: string;
  assignedTo?: { name: string } | null;
  createdAt: string; campaign?: { name: string } | null;
  _count?: { activities: number; appointments: number };
}

interface Employee { id: string; name: string; designation?: string; }

// ── Activity Log Modal ────────────────────────────────────────
function LogActivityModal({ lead, wbaOrg, onClose, onSaved }: { lead: Lead; wbaOrg: boolean; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({ type: "CALL", subject: "", description: "", outcome: "", callOutcome: "", duration: "", followUpDate: "", noFollowUp: false, status: lead.status });
  const [saving, setSaving] = useState(false);
  const f = (k: string) => (v: string | boolean) => setForm(p => ({
...p, [k]: v }));

  // WBA: for an Answered call or a Wrong Number, offer "no follow-up needed"
  const canSkipFollowUp = wbaOrg && form.type === "CALL" && (form.callOutcome === "ANSWERED" || form.callOutcome === "WRONG_NUMBER");
  const skipFollowUp = canSkipFollowUp && form.noFollowUp;
  // WBA: a logged call isn't saved until it's paired with a status decision —
  // same rule as the Cars module's lead editor, so a call never gets logged
  // with the lead's stage left stale.
  const statusUnchanged = wbaOrg && form.status === lead.status;

  async function save() {
    if (!form.description.trim()) return;
    if (statusUnchanged) return;
    setSaving(true);
    try {
      await api.post(`/leads/${lead.id}/activities`, {
        type: form.type, subject: form.subject || undefined,
        description: form.description,
        outcome: form.outcome || undefined,
        callOutcome: form.callOutcome || undefined,
        duration: form.duration ? parseInt(form.duration) : undefined,
        followUpDate: skipFollowUp ? undefined : (form.followUpDate || undefined),
        noFollowUp: skipFollowUp || undefined,
        status: wbaOrg ? form.status : undefined,
      });
      onSaved(); onClose();
    } finally { setSaving(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: "rgba(0,0,0,0.75)" }}>
      <div className="rounded-2xl p-5 w-full max-w-md mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Log Activity — {lead.name}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Type</label>
              <select style={{ ...S.inp, width: "100%" }} value={form.type} onChange={e => f("type")(e.target.value)}>
                {["CALL","EMAIL","WHATSAPP","MEETING","NOTE"].map(t => <option key={t}>{t}</option>)}
              </select>
            </div>
            {form.type === "CALL" && (
              <div>
                <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Call Result</label>
                <select style={{ ...S.inp, width: "100%" }} value={form.callOutcome} onChange={e => f("callOutcome")(e.target.value)}>
                  <option value="">Select…</option>
                  {CALL_OUTCOMES.map(o => <option key={o} value={o}>{o.replace(/_/g," ")}</option>)}
                </select>
              </div>
            )}
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Subject</label>
            <input style={{ ...S.inp, width: "100%" }} value={form.subject} onChange={e => f("subject")(e.target.value)} placeholder="Brief summary" />
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Notes *</label>
            <textarea style={{ ...S.inp, width: "100%", resize: "vertical", minHeight: 80 } as React.CSSProperties} value={form.description} onChange={e => f("description")(e.target.value)} placeholder="What was discussed? Next steps?" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {form.type === "CALL" && (
              <div>
                <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Duration (min)</label>
                <input style={{ ...S.inp, width: "100%" }} type="number" value={form.duration} onChange={e => f("duration")(e.target.value)} placeholder="5" />
              </div>
            )}
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Schedule Follow-up</label>
              {skipFollowUp
                ? <div className="text-xs" style={{ color: "var(--text-ghost)", padding: "9px 0" }}>No follow-up scheduled</div>
                : <input style={{ ...S.inp, width: "100%" }} type="datetime-local" value={form.followUpDate} onChange={e => f("followUpDate")(e.target.value)} />}
            </div>
          </div>
          {canSkipFollowUp && (
            <label className="flex items-center gap-2 text-xs cursor-pointer" style={{ color: "var(--text-secondary)" }}>
              <input type="checkbox" checked={form.noFollowUp} onChange={e => f("noFollowUp")(e.target.checked)} />
              No follow-up needed for this lead
            </label>
          )}
          {wbaOrg && (
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: statusUnchanged ? "#f87171" : "#4ade80" }}>
                Status {statusUnchanged ? "— update this before saving" : "✓ updated"}
              </label>
              <select style={{ ...S.inp, width: "100%", border: statusUnchanged ? "1px solid #f87171" : undefined }} value={form.status} onChange={e => f("status")(e.target.value)}>
                {Object.entries(STATUS_CONFIG).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
              </select>
            </div>
          )}
        </div>
        <div className="flex justify-end gap-3 mt-4">
          <button onClick={onClose} style={S.ghost}>Cancel</button>
          <button onClick={save} disabled={saving || !form.description.trim() || statusUnchanged}
            style={{ ...S.btn, opacity: (statusUnchanged) ? 0.5 : 1, cursor: statusUnchanged ? "not-allowed" : "pointer" }}>
            {saving ? "Saving…" : "Log Activity"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Book Appointment Modal ────────────────────────────────────
function BookAppointmentModal({ lead, onClose, onSaved }: { lead: Lead; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({ title: `Meeting with ${lead.name}`, scheduledAt: "", duration: "30", location: "", meetingLink: "" });
  const [saving, setSaving] = useState(false);
  const f = (k: string) => (v: string) => setForm(p => ({ ...p, [k]: v }));

  async function save() {
    if (!form.scheduledAt) return;
    setSaving(true);
    try {
      await api.post("/appointments", { leadId: lead.id, title: form.title, scheduledAt: form.scheduledAt, duration: parseInt(form.duration), location: form.location || undefined, meetingLink: form.meetingLink || undefined });
      onSaved(); onClose();
    } finally { setSaving(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: "rgba(0,0,0,0.75)" }}>
      <div className="rounded-2xl p-5 w-full max-w-sm mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Book Appointment</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        <div className="space-y-3">
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Title</label>
            <input style={{ ...S.inp, width: "100%" }} value={form.title} onChange={e => f("title")(e.target.value)} />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Date & Time</label>
              <input style={{ ...S.inp, width: "100%" }} type="datetime-local" value={form.scheduledAt} onChange={e => f("scheduledAt")(e.target.value)} />
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Duration</label>
              <select style={{ ...S.inp, width: "100%" }} value={form.duration} onChange={e => f("duration")(e.target.value)}>
                {["15","30","45","60","90","120"].map(d => <option key={d} value={d}>{d} min</option>)}
              </select>
            </div>
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Location</label>
            <input style={{ ...S.inp, width: "100%" }} value={form.location} onChange={e => f("location")(e.target.value)} placeholder="Office / Zoom / Phone call" />
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Meeting Link</label>
            <input style={{ ...S.inp, width: "100%" }} value={form.meetingLink} onChange={e => f("meetingLink")(e.target.value)} placeholder="https://meet.google.com/..." />
          </div>
        </div>
        <div className="flex justify-end gap-3 mt-4">
          <button onClick={onClose} style={S.ghost}>Cancel</button>
          <button onClick={save} disabled={saving || !form.scheduledAt} style={S.btn}><Calendar style={{ width: 12, height: 12 }} />{saving ? "Booking…" : "Book"}</button>
        </div>
      </div>
    </div>
  );
}

// ── Lead Form Modal ───────────────────────────────────────────
export function LeadFormModal({ lead, employees, campaigns, onClose, onSaved }: { lead?: Lead | null; employees: Employee[]; campaigns?: any[]; onClose: () => void; onSaved: () => void }) {
  const { activeOrg, user } = useAuthStore();
  // WBA: everyone can add/edit a lead, but only Shubham (or the owner) may
  // assign it to an employee — enforced server-side too, this just keeps the
  // control from inviting a rejected request from anyone else.
  const wbaOrg = isWBAOrg(activeOrg);
  const deployraOrg = isDeployraOrg(activeOrg);
  const canAssign = !wbaOrg || canAssignWBALeads(user?.email, activeOrg?.role);
  const [showHistory, setShowHistory] = useState(false);
  const [form, setForm] = useState({
    name: lead?.name ?? "", company: lead?.company ?? "", email: lead?.email ?? "",
    website: lead?.website ?? "",
    phone: lead?.phone ?? "", phone2: lead?.phone2 ?? "", city: lead?.city ?? "",
    industry: lead?.industry ?? "", source: lead?.source ?? "OTHER", status: lead?.status ?? "NEW",
    value: lead?.value?.toString() ?? "", assignedToId: lead?.assignedToId ?? "",
    notes: lead?.notes ?? "", leadGrade: lead?.leadGrade ?? "", rating: lead?.rating ?? "", isDoNotCall: lead?.isDoNotCall ?? false,
    nextFollowUpDate: lead?.nextFollowUpDate ? lead.nextFollowUpDate.substring(0, 16) : "",
    tags: lead?.tags?.join(", ") ?? "",
  });
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const f = (k: string) => (v: any) => setForm(p => ({ ...p, [k]: v }));
  const role = activeOrg?.role;
  const canDelete = !!lead && role && !["STAFF", "VIEWER"].includes(role);

  async function save() {
    if (!form.name.trim()) return;
    setSaving(true);
    try {
      // On edit, a blank field is sent as null so clearing it actually
      // clears it (before, a blanked company/phone/follow-up silently kept
      // its old value). On add, blanks are simply left out.
      const blank = lead ? null : undefined;
      const txt = (v: string) => (v.trim() ? v.trim() : blank);
      const payload = {
        name: form.name.trim(), company: txt(form.company), email: txt(form.email),
        website: txt(form.website),
        phone: txt(form.phone), phone2: txt(form.phone2), city: txt(form.city),
        industry: txt(form.industry), source: form.source, status: form.status,
        value: form.value ? parseFloat(form.value) : blank,
        // Only someone allowed to assign sends a change; everyone else leaves it as it was.
        ...(canAssign && { assignedToId: form.assignedToId || blank }),
        notes: txt(form.notes),
        leadGrade: form.leadGrade || blank, rating: form.rating || blank, isDoNotCall: form.isDoNotCall,
        nextFollowUpDate: form.nextFollowUpDate || blank,
        tags: form.tags ? form.tags.split(",").map((t: string) => t.trim()).filter(Boolean) : [],
      };
      if (lead) await api.patch(`/leads/${lead.id}`, payload);
      else await api.post("/leads", payload);
      onSaved(); onClose();
    } finally { setSaving(false); }
  }

  async function doDelete() {
    if (!lead) return;
    await api.delete(`/leads/${lead.id}`);
    onSaved(); onClose();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center py-4" style={{ background: "rgba(0,0,0,0.75)" }}>
      <div className="rounded-2xl p-5 w-full max-w-xl mx-4 max-h-[88vh] overflow-y-auto" style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>{lead ? "Edit Lead" : "Add Lead"}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {[
              [deployraOrg ? "Agency Name *" : "Name *", "name", "text", deployraOrg ? "Agency / business name" : "Full name"],
              ["Company", "company", "text", "Company"],
              [deployraOrg ? "Contact *" : "Phone", "phone", "text", "+91 98765"],
              ["Alt Phone", "phone2", "text", "Alternate"],
              [deployraOrg ? "Email *" : "Email", "email", "email", "email@..."],
              [deployraOrg ? "Website *" : "Website", "website", "text", "https://..."],
              ["City", "city", "text", "Mumbai"],
            ].map(([l,k,t,ph]) => (
              <div key={String(k)}>
                <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>{l}</label>
                <input
                  style={{ ...S.inp, width: "100%" }} type={String(t)} value={(form as any)[k as string]} onChange={e => f(k as string)(e.target.value)} placeholder={String(ph)}
                  onKeyDown={LEAD_FIELD_FILTER[k as string]} maxLength={LEAD_FIELD_MAXLEN[k as string]}
                />
              </div>
            ))}
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Source</label>
              <select style={{ ...S.inp, width: "100%" }} value={form.source} onChange={e => f("source")(e.target.value)}>
                {SOURCES.map(s => <option key={s} value={s}>{s.replace(/_/g," ")}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Status</label>
              <select style={{ ...S.inp, width: "100%" }} value={form.status} onChange={e => f("status")(e.target.value)}>
                {Object.entries(STATUS_CONFIG).map(([k,v]) => <option key={k} value={k}>{v.label}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Rating</label>
              <select style={{ ...S.inp, width: "100%" }} value={form.rating} onChange={e => f("rating")(e.target.value)}>
                <option value="">Not rated</option>
                {RATINGS.map(r => <option key={r} value={r}>{RATING_CONFIG[r].icon} {RATING_CONFIG[r].label}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Grade</label>
              <select style={{ ...S.inp, width: "100%" }} value={form.leadGrade} onChange={e => f("leadGrade")(e.target.value)}>
                <option value="">Not rated</option>
                {GRADES.map(g => <option key={g} value={g}>Grade {g}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Deal Value (₹)</label>
              <input style={{ ...S.inp, width: "100%" }} type="number" value={form.value} onChange={e => f("value")(e.target.value)} />
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>
                Assign To {!canAssign && <span style={{ fontWeight: 400, textTransform: "none" }}>(Shubham or owner only)</span>}
              </label>
              <select style={{ ...S.inp, width: "100%", opacity: canAssign ? 1 : 0.6, cursor: canAssign ? "auto" : "not-allowed" }}
                value={form.assignedToId} onChange={e => f("assignedToId")(e.target.value)} disabled={!canAssign}>
                <option value="">Unassigned</option>
                {employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Next Follow-up</label>
              <input style={{ ...S.inp, width: "100%" }} type="datetime-local" value={form.nextFollowUpDate} onChange={e => f("nextFollowUpDate")(e.target.value)} />
            </div>
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>{deployraOrg ? "Domain" : "Industry"}</label>
            <input style={{ ...S.inp, width: "100%" }} value={form.industry} onChange={e => f("industry")(e.target.value)}
              placeholder={deployraOrg ? "Barber, Clinic, Cafe, Resale Car Shop..." : "Real Estate, IT, Manufacturing..."} />
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Tags</label>
            <input style={{ ...S.inp, width: "100%" }} value={form.tags} onChange={e => f("tags")(e.target.value)} placeholder="hot, vip, enterprise" />
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Notes</label>
            <textarea style={{ ...S.inp, width: "100%", resize: "vertical", minHeight: 60 } as React.CSSProperties} value={form.notes} onChange={e => f("notes")(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={form.isDoNotCall} onChange={e => f("isDoNotCall")(e.target.checked)} />
            <span className="text-xs" style={{ color: "#f87171" }}>Do Not Call (DNC)</span>
          </label>
        </div>
        {lead?.id && <CustomFieldRenderer entity="LEAD" entityId={lead.id} />}
        <div className="flex justify-between items-center gap-3 mt-4">
          <div className="flex gap-2">
            {canDelete && <button onClick={() => setConfirmDelete(true)} style={{ ...S.ghost, color: "#f87171", display: "flex", alignItems: "center", gap: 5 }}><Trash2 style={{ width: 13, height: 13 }} /> Delete</button>}
            {lead && <button onClick={() => setShowHistory(true)} style={S.ghost}><History style={{ width: 13, height: 13 }} /> History</button>}
          </div>
          <div className="flex gap-3">
            <button onClick={onClose} style={S.ghost}>Cancel</button>
            <button onClick={save} disabled={saving || !form.name.trim()} style={S.btn}>{saving ? "Saving…" : lead ? "Update" : "Add Lead"}</button>
          </div>
        </div>
      </div>
      {showHistory && lead && <LeadHistoryModal leadId={lead.id} onClose={() => setShowHistory(false)} />}
      {confirmDelete && (
        <ConfirmDialog
          title="Delete Lead"
          message={`"${lead?.name}" will be removed from your active leads. This can be restored by support if it was a mistake.`}
          confirmLabel="Delete"
          onConfirm={doDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  );
}

// ── Bulk Import Modal ─────────────────────────────────────────
// Quote-aware — real exports (HubSpot included) routinely quote fields that
// contain commas (e.g. a company name like "Janata Sahakari Bank, Yeola"), and
// a plain line.split(",") would silently shift every column after it.
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') { inQuotes = false; }
      else { cur += c; }
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ",") { out.push(cur.trim()); cur = ""; }
      else cur += c;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseLeadCsvText(csvText: string): Record<string, string>[] {
  const lines = csvText.trim().split("\n");
  const headers = parseCsvLine(lines[0]).map(h => h.toLowerCase());
  return lines.slice(1).map(line => {
    const vals = parseCsvLine(line);
    // Object.create(null): a CSV header literally named "__proto__" must not
    // be able to pollute Object.prototype via obj[h] = ... below.
    const obj: Record<string, string> = Object.create(null);
    headers.forEach((h, i) => { obj[h] = vals[i] ?? ""; });
    return obj;
  });
}

function ImportModal({ campaigns, employees, onClose, onImported }: { campaigns: any[]; employees: Employee[]; onClose: () => void; onImported: () => void }) {
  const { activeOrg, user } = useAuthStore();
  const deployraOrg = isDeployraOrg(activeOrg);
  const canAssign = !isWBAOrg(activeOrg) || canAssignWBALeads(user?.email, activeOrg?.role);
  const [assignedToId, setAssignedToId] = useState("");
  const [csvText, setCsvText] = useState("");
  const [fileName, setFileName] = useState("");
  const [fileRows, setFileRows] = useState<Record<string, any>[] | null>(null);
  const [fileError, setFileError] = useState("");
  const [source, setSource] = useState("OTHER");
  const [campaignId, setCampaignId] = useState("");
  const [result, setResult] = useState<{ created: number; skipped: number; errors: string[] } | null>(null);
  const [importing, setImporting] = useState(false);

  const sample = deployraOrg
    ? `name,phone,website,email,domain,notes\nRaj Hair Studio,9876543210,https://rajhairstudio.in,raj@rajhairstudio.in,Barber,Interested in a CRM demo\nCity Clinic,9123456789,,,Clinic,Called once no answer`
    : `name,phone,email,company,city\nRaj Patel,9876543210,raj@abc.com,ABC Corp,Mumbai\nPriya Singh,9123456789,,XYZ Ltd,Delhi`;

  async function handleFile(file: File) {
    setFileError(""); setFileName(file.name); setFileRows(null);
    try {
      if (file.name.toLowerCase().endsWith(".csv")) {
        const text = await file.text();
        setFileRows(parseLeadCsvText(text));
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
    const rows = fileRows ?? (csvText.trim() ? parseLeadCsvText(csvText) : null);
    if (!rows || rows.length === 0) return;
    setImporting(true);
    try {
      const r = await api.post("/leads/bulk-import", { leads: rows, source, campaignId: campaignId || undefined, assignedToId: assignedToId || undefined });
      setResult(r.data.data);
      if (r.data.data.created > 0) onImported();
    } catch (e: any) {
      setResult({ created: 0, skipped: 0, errors: [e.response?.data?.message ?? "Import failed"] });
    }
    setImporting(false);
  }

  const canImport = !!fileRows?.length || !!csvText.trim();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: "rgba(0,0,0,0.75)" }}>
      <div className="rounded-2xl p-5 w-full max-w-lg mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Import Leads (CSV)</h3>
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
            {result.errors.length > 0 && (
              <div className="text-xs text-red-400 space-y-0.5 max-h-32 overflow-y-auto">
                {result.errors.map((e, i) => <p key={i}>{e}</p>)}
              </div>
            )}
            <button onClick={onClose} style={{ ...S.btn, width: "100%", justifyContent: "center" }}>Done</button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-[11px]" style={{ color: "var(--text-ghost)" }}>
              {deployraOrg
                ? "Required for every row: Agency Name and Contact (phone) — rows missing either are skipped and listed below after import. Website, Email and Domain (e.g. Barber, Clinic, Cafe, Resale Car Shop) are optional — scraped lead sheets (Google Maps listings etc.) rarely have an email or real website, so these are no longer required. Status, Notes and Next Follow-up Date columns are picked up automatically if present."
                : "Works with your own template or a real CRM export — HubSpot's contacts export (First Name/Last Name, Phone Number, Associated Company, Lead Status, etc.) is recognized directly, along with JustDial, Facebook Leads, and IndiaMart exports. Any column that isn't recognized is still kept, added to that lead's notes instead of being dropped."}
            </p>
            <div>
              <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Upload a File (.csv or .xlsx)</label>
              <label style={{ ...S.ghost, width: "100%", justifyContent: "center", cursor: "pointer", padding: "14px" }}>
                <Upload style={{ width: 14, height: 14 }} />
                {fileName || "Choose a CSV or Excel file…"}
                <input type="file" accept=".csv,.xlsx,.xls" style={{ display: "none" }}
                  onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); }} />
              </label>
              {fileError && <p style={{ fontSize: 11, color: "#f87171", marginTop: 4 }}>{fileError}</p>}
              {fileRows && <p style={{ fontSize: 11, color: "#4ade80", marginTop: 4 }}>{fileRows.length} row{fileRows.length !== 1 ? "s" : ""} ready to import</p>}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Source</label>
                <select style={{ ...S.inp, width: "100%" }} value={source} onChange={e => setSource(e.target.value)}>
                  {SOURCES.map(s => <option key={s} value={s}>{s.replace(/_/g," ")}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Campaign</label>
                <select style={{ ...S.inp, width: "100%" }} value={campaignId} onChange={e => setCampaignId(e.target.value)}>
                  <option value="">None</option>
                  {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              {canAssign && (
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Assign all imported leads to</label>
                  <select style={{ ...S.inp, width: "100%" }} value={assignedToId} onChange={e => setAssignedToId(e.target.value)}>
                    <option value="">Leave unassigned</option>
                    {employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
                  </select>
                </div>
              )}
            </div>
            <div className="flex items-center gap-3">
              <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
              <span style={{ fontSize: 11, color: "var(--text-ghost)" }}>or paste CSV text</span>
              <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
            </div>
            <div className="rounded-lg p-3 font-mono text-[10px]" style={{ background: "#0f172a", color: "#4ade80" }}>{sample}</div>
            <textarea style={{ ...S.inp, width: "100%", resize: "vertical", minHeight: 100, fontFamily: "monospace", fontSize: 11 } as React.CSSProperties} value={csvText} onChange={e => { setCsvText(e.target.value); setFileRows(null); setFileName(""); }} placeholder={sample} />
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

// ── Lead Card ─────────────────────────────────────────────────
// ── Convert to Service Delivery project (WBA only) ─────────────
function ConvertToProjectModal({ lead, onClose, onConverted }: { lead: Lead; onClose: () => void; onConverted: () => void }) {
  const [category, setCategory] = useState("");
  const [clientDeadline, setClientDeadline] = useState("");
  const [resources, setResources] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  async function save() {
    if (!category) { setErr("Pick a service category"); return; }
    setSaving(true); setErr("");
    try {
      await api.post(`/leads/${lead.id}/convert`, { category, clientDeadline: clientDeadline || undefined, resources: resources || undefined });
      onConverted(); onClose();
    } catch (e: any) {
      setErr(e.response?.data?.message ?? "Conversion failed");
    }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: "rgba(0,0,0,0.75)" }}>
      <div className="rounded-2xl p-5 w-full max-w-sm mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Start Project — {lead.name}</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        {err && <p className="text-xs mb-3" style={{ color: "#f87171" }}>{err}</p>}
        <div className="space-y-3">
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Service Category *</label>
            <select style={{ ...S.inp, width: "100%" }} value={category} onChange={e => setCategory(e.target.value)}>
              <option value="">Select…</option>
              {Object.entries(WBA_CATEGORIES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Client Deadline</label>
            <input style={{ ...S.inp, width: "100%" }} type="date" value={clientDeadline} onChange={e => setClientDeadline(e.target.value)} />
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1" style={{ color: "var(--text-ghost)" }}>Resources</label>
            <input style={{ ...S.inp, width: "100%" }} value={resources} onChange={e => setResources(e.target.value)} placeholder="Tools, docs, scope notes…" />
          </div>
        </div>
        <div className="flex justify-end gap-3 mt-4">
          <button onClick={onClose} style={S.ghost}>Cancel</button>
          <button onClick={save} disabled={saving || !category} style={S.btn}>{saving ? "Starting…" : "Start Project"}</button>
        </div>
      </div>
    </div>
  );
}

function LeadCard({ lead, employees, wbaOrg, onLog, onBook, onEdit, onHistory, onRefresh }: {
  lead: Lead; employees: Employee[]; wbaOrg: boolean; onLog: () => void; onBook: () => void; onEdit: () => void; onHistory: () => void; onRefresh: () => void;
}) {
  const now = new Date();
  const closed = lead.status === "WON" || lead.status === "LOST";
  const explicitFollowUp = lead.nextFollowUpDate ? new Date(lead.nextFollowUpDate) : null;
  // WBA: with no follow-up date set, a lead is due 48h after last contact (or creation),
  // unless it's been explicitly marked "no follow-up needed".
  const implicitDue = (wbaOrg && !explicitFollowUp && !lead.noFollowUp && !closed)
    ? new Date(new Date(lead.lastContactedAt ?? lead.createdAt).getTime() + 48 * 3600 * 1000)
    : null;
  const followUpDate = explicitFollowUp ?? implicitDue;
  const isImplied = !explicitFollowUp && !!implicitDue;
  const isOverdue = !!followUpDate && followUpDate < now && !closed;
  const isDueToday = !!followUpDate && !isOverdue && followUpDate.toDateString() === now.toDateString();
  // The list carries the assignee's name — including someone who has since
  // left, whom the (current staff only) directory no longer lists.
  const assigneeName = lead.assignedTo?.name ?? employees.find(e => e.id === lead.assignedToId)?.name;
  const rating = lead.rating ? RATING_CONFIG[lead.rating] : null;
  const [showConvert, setShowConvert] = useState(false);

  async function convertToDeal() {
    if (!window.confirm(`Convert "${lead.name}" to a Deal?`)) return;
    await api.post(`/leads/${lead.id}/convert`);
    onRefresh();
  }

  return (
    <div className="rounded-xl p-4 transition-colors"
      style={{ background: "var(--bg-card)", border: `1px solid ${lead.isDoNotCall ? "#7f1d1d" : "var(--border)"}` }}>
      <div className="flex items-start gap-3 mb-2.5">
        <div className="w-9 h-9 rounded-full flex items-center justify-center text-white text-sm font-bold flex-shrink-0"
          style={{ background: "linear-gradient(135deg,#6366f1,#8b5cf6)" }}>
          {lead.name.charAt(0).toUpperCase()}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>{lead.name}</span>
            {rating && <span style={{ fontSize: 10, padding: "1px 6px", borderRadius: 99, fontWeight: 700, background: rating.bg, color: rating.color }}>{rating.icon} {rating.label}</span>}
            {lead.leadGrade && <span style={{ fontSize: 10, padding: "1px 5px", borderRadius: 99, fontWeight: 700, background: "#0f172a", color: GRADE_COLOR[lead.leadGrade] }}>G{lead.leadGrade}</span>}
            {lead.isDoNotCall && <span style={{ fontSize: 10, padding: "1px 5px", borderRadius: 99, background: "#450a0a", color: "#f87171", fontWeight: 700 }}>DNC</span>}
          </div>
          {lead.company && <p className="text-xs" style={{ color: "var(--text-ghost)" }}>{lead.company}{lead.city ? ` · ${lead.city}` : ""}</p>}
        </div>
        <span style={{ fontSize: 10, padding: "2px 7px", borderRadius: 99, fontWeight: 700, background: STATUS_CONFIG[lead.status]?.bg, color: STATUS_CONFIG[lead.status]?.color, flexShrink: 0 }}>
          {STATUS_CONFIG[lead.status]?.label}
        </span>
      </div>

      <div className="flex items-center gap-3 mb-2.5 flex-wrap">
        {lead.phone && <a href={`tel:${lead.phone}`} className="flex items-center gap-1 text-xs" style={{ color: "#60a5fa", textDecoration: "none" }}><Phone style={{ width: 10, height: 10 }} />{lead.phone}</a>}
        {lead.email && <a href={`mailto:${lead.email}`} className="flex items-center gap-1 text-xs" style={{ color: "#818cf8", textDecoration: "none" }}><Mail style={{ width: 10, height: 10 }} />{lead.email}</a>}
        {lead.value ? <span className="text-xs font-semibold ml-auto" style={{ color: "#4ade80" }}>₹{lead.value.toLocaleString("en-IN")}</span> : null}
      </div>

      {followUpDate && (
        <div className="flex items-center gap-1.5 mb-2.5 text-xs px-2 py-1.5 rounded-lg" style={{ background: isOverdue ? "#450a0a" : isDueToday ? "#451a03" : "#1e1b4b", color: isOverdue ? "#f87171" : isDueToday ? "#fbbf24" : "#818cf8" }}>
          <Clock style={{ width: 10, height: 10 }} />
          {isOverdue ? "⚠ Overdue: " : isDueToday ? "Today: " : isImplied ? "Follow-up by: " : "Follow-up: "}
          {followUpDate.toLocaleDateString("en-IN", { day: "numeric", month: "short" })} {followUpDate.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}
          {isImplied && <span style={{ opacity: 0.7, marginLeft: 4 }}>(auto)</span>}
        </div>
      )}

      <div className="flex items-center gap-1.5 mb-3 flex-wrap">
        <span style={{ fontSize: 10, padding: "1px 5px", borderRadius: 4, background: "var(--bg-hover)", color: "var(--text-ghost)" }}>{lead.source.replace(/_/g," ")}</span>
        {lead.tags.slice(0,2).map(t => <span key={t} style={{ fontSize: 10, padding: "1px 5px", borderRadius: 4, background: "#1e1b4b", color: "#a5b4fc" }}>{t}</span>)}
        {assigneeName && <span className="ml-auto flex items-center gap-1 text-[10px]" style={{ color: "var(--text-ghost)" }}><User style={{ width: 9, height: 9 }} />{assigneeName}</span>}
      </div>

      <div className="flex items-center gap-1.5 flex-wrap">
        {!lead.isDoNotCall && lead.phone && (
          <a href={`tel:${lead.phone}`} style={{ ...S.ghost, padding: "5px 9px", fontSize: 11, textDecoration: "none" }}><PhoneCall style={{ width: 10, height: 10 }} /> Call</a>
        )}
        {!lead.isDoNotCall && lead.phone && (
          <a href={`https://wa.me/${lead.phone.replace(/\D/g,"")}`} target="_blank" rel="noopener noreferrer"
            style={{ ...S.ghost, padding: "5px 9px", fontSize: 11, color: "#4ade80", textDecoration: "none" }}>
            <MessageSquare style={{ width: 10, height: 10 }} /> WA
          </a>
        )}
        <button onClick={onLog} style={{ ...S.ghost, padding: "5px 9px", fontSize: 11 }}><CheckCircle style={{ width: 10, height: 10 }} /> Log</button>
        <button onClick={onBook} style={{ ...S.ghost, padding: "5px 9px", fontSize: 11 }}><Calendar style={{ width: 10, height: 10 }} /> Book</button>
        <button onClick={onEdit} style={{ ...S.ghost, padding: "5px 9px", fontSize: 11 }}>Edit</button>
        <button onClick={onHistory} title="Everything logged on this lead" style={{ ...S.ghost, padding: "5px 9px", fontSize: 11 }}>
          <History style={{ width: 10, height: 10 }} /> History{lead._count?.activities ? ` (${lead._count.activities})` : ""}
        </button>
        {(lead.status === "QUALIFIED" || lead.status === "PROPOSAL") && (
          <button onClick={wbaOrg ? () => setShowConvert(true) : convertToDeal} style={{ ...S.btn, padding: "5px 9px", fontSize: 11, marginLeft: "auto" }}>
            <ArrowRight style={{ width: 10, height: 10 }} /> {wbaOrg ? "Start Project" : "Deal"}
          </button>
        )}
      </div>
      {showConvert && <ConvertToProjectModal lead={lead} onClose={() => setShowConvert(false)} onConverted={onRefresh} />}
    </div>
  );
}

// ── Due / Overdue leads worklist (WBA) — opened from the clickable
// "Follow-ups Today" / "Overdue" stat tiles ────────────────────
function DueLeadsModal({ employees, onClose, onChanged }: { employees: Employee[]; onClose: () => void; onChanged: () => void }) {
  const [items, setItems] = useState<Lead[]>([]);
  const [loading, setLoading] = useState(true);
  const [logLead, setLogLead] = useState<Lead | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.get("/leads?followUp=due&limit=200");
      setItems(r.data.data.leads ?? []);
    } catch { /* ignore */ }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const now = new Date();
  const withDue = items.map(l => {
    const explicit = l.nextFollowUpDate ? new Date(l.nextFollowUpDate) : null;
    const implicit = !explicit ? new Date(new Date(l.lastContactedAt ?? l.createdAt).getTime() + 48 * 3600 * 1000) : null;
    const due = explicit ?? implicit!;
    return { lead: l, due, overdue: due < now };
  }).sort((a, b) => a.due.getTime() - b.due.getTime());

  const overdue = withDue.filter(x => x.overdue);
  const today = withDue.filter(x => !x.overdue);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,0.75)" }}>
      <div className="rounded-2xl w-full max-w-2xl mx-4" style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "85vh", display: "flex", flexDirection: "column" }}>
        <div className="flex items-center justify-between p-5 pb-4">
          <div>
            <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Follow-ups Due</h3>
            <p className="text-xs" style={{ color: "var(--text-ghost)" }}>{overdue.length} overdue · {today.length} due today</p>
          </div>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        <div className="px-5 pb-5 overflow-y-auto" style={{ flex: 1 }}>
          {loading ? (
            <div className="text-center py-10 text-xs" style={{ color: "var(--text-ghost)" }}>Loading…</div>
          ) : withDue.length === 0 ? (
            <div className="text-center py-10 text-xs" style={{ color: "var(--text-ghost)" }}>Nothing due — you're all caught up.</div>
          ) : (
            <div className="space-y-4">
              {[["Overdue", overdue, "#f87171"], ["Due Today", today, "#fbbf24"]].map(([label, group, color]: any) => group.length > 0 && (
                <div key={label}>
                  <p style={{ fontSize: 11, fontWeight: 700, color, textTransform: "uppercase", letterSpacing: "0.05em", margin: "0 0 8px" }}>{label} ({group.length})</p>
                  <div className="space-y-2">
                    {group.map(({ lead, due }: { lead: Lead; due: Date }) => {
                      const assigneeName = lead.assignedTo?.name ?? employees.find(e => e.id === lead.assignedToId)?.name;
                      return (
                        <div key={lead.id} className="flex items-center justify-between gap-3 rounded-lg p-3" style={{ background: "var(--bg-hover)" }}>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>{lead.name}</span>
                              <span style={{ fontSize: 10, padding: "1px 6px", borderRadius: 99, fontWeight: 700, background: STATUS_CONFIG[lead.status]?.bg, color: STATUS_CONFIG[lead.status]?.color }}>{STATUS_CONFIG[lead.status]?.label}</span>
                            </div>
                            <div className="text-xs" style={{ color: "var(--text-ghost)" }}>
                              {lead.company || lead.phone || "—"}{assigneeName ? ` · ${assigneeName}` : ""} · {due.toLocaleDateString("en-IN", { day: "numeric", month: "short" })}
                            </div>
                          </div>
                          <button onClick={() => setLogLead(lead)} style={{ ...S.ghost, flexShrink: 0 }}><CheckCircle style={{ width: 12, height: 12 }} /> Log</button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {logLead && <LogActivityModal lead={logLead} wbaOrg onClose={() => setLogLead(null)} onSaved={() => { setLogLead(null); load(); onChanged(); }} />}
    </div>
  );
}

// ── Main Page ─────────────────────────────────────────────────
type LeadsTab = "queue" | "all" | "kanban" | "team";

export default function LeadsPage() {
  const { t } = useTranslation();
  const { activeOrg } = useAuthStore();
  const wbaOrg = isWBAOrg(activeOrg);
  const deployraOrg = isDeployraOrg(activeOrg);
  // Owner / Admin / Manager: Excel download and the Team report.
  const isManager = ["OWNER", "ADMIN", "MANAGER"].includes(activeOrg?.role ?? "");
  // Deployra: same "follow-ups clickable + a logged call must be paired with
  // an updated status" cold-calling discipline WBA already has — just without
  // WBA's Convert-to-Project / Shubham-only-assignment rules, which stay WBA-only.
  const coldCallWorkflow = wbaOrg || deployraOrg;
  const [tab, setTab] = useState<LeadsTab>("queue");
  const [leads, setLeads] = useState<Lead[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [stats, setStats] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const searchQ = useDebouncedValue(search); // sent to the API once typing pauses
  const [filterStatus, setFilterStatus] = useState("");
  const [filterSource, setFilterSource] = useState("");
  const [filterGrade, setFilterGrade] = useState("");
  const [filterRating, setFilterRating] = useState("");
  const [filterAssignee, setFilterAssignee] = useState("");
  const [createdFrom, setCreatedFrom] = useState("");
  const [createdTo, setCreatedTo] = useState("");
  const [filterIndustry, setFilterIndustry] = useState("");
  const [filterCity, setFilterCity] = useState("");
  const [filterOptions, setFilterOptions] = useState<{ industries: string[]; cities: string[] }>({ industries: [], cities: [] });
  const [searchParams, setSearchParams] = useSearchParams();
  const [showAdd, setShowAdd] = useState(searchParams.get("quickAdd") === "lead");
  const [editLead, setEditLead] = useState<Lead | null>(null);
  const [logLead, setLogLead] = useState<Lead | null>(null);
  const [bookLead, setBookLead] = useState<Lead | null>(null);
  const [historyLeadId, setHistoryLeadId] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [showDueModal, setShowDueModal] = useState(false);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [downloadMsg, setDownloadMsg] = useState("");

  // The All Leads filters — shared by the list, the Pipeline board and the
  // Excel download, so a download always matches what's on screen.
  const filterParams = useCallback(() => {
    const params = new URLSearchParams();
    if (searchQ) params.set("search", searchQ);
    if (filterStatus) params.set("status", filterStatus);
    if (filterSource) params.set("source", filterSource);
    if (filterGrade) params.set("grade", filterGrade);
    if (filterRating) params.set("rating", filterRating);
    if (filterAssignee) params.set("assignedToId", filterAssignee);
    if (createdFrom) params.set("createdFrom", createdFrom);
    if (createdTo) params.set("createdTo", createdTo);
    if (filterIndustry) params.set("industry", filterIndustry);
    if (filterCity) params.set("city", filterCity);
    return params;
  }, [searchQ, filterStatus, filterSource, filterGrade, filterRating, filterAssignee, createdFrom, createdTo, filterIndustry, filterCity]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const statsReq = api.get("/leads/stats");
      if (tab === "team") {
        setStats((await statsReq).data.data);
      } else {
        // The Pipeline board shows up to 500 at once (it used to show only
        // the newest 30); the card views page through 30 at a time.
        const params = tab === "queue" ? new URLSearchParams() : filterParams();
        params.set("page", tab === "kanban" ? "1" : String(page));
        params.set("limit", tab === "kanban" ? "500" : "30");
        if (tab === "queue") params.set("myQueue", "true");
        const [lr, sr] = await Promise.all([api.get(`/leads?${params}`), statsReq]);
        setLeads(lr.data.data.leads ?? []);
        setTotal(lr.data.data.total ?? 0);
        setStats(sr.data.data);
      }
    } catch {}
    setLoading(false);
  }, [tab, filterParams, page]);

  useEffect(() => {
    load();
    // Directory (not /hr) — assignable to everyone regardless of HR module access,
    // so "Assign To" shows the same people list no matter who's opening this form.
    api.get("/organizations/current/directory").then(r => setEmployees(r.data.data ?? [])).catch(() => {});
    api.get("/leads/campaigns").then(r => setCampaigns(r.data.data ?? [])).catch(() => {});
    // Domain/City dropdown values — real distinct values already on existing
    // leads, not a fixed managed list, so a new value typed on any lead just
    // shows up here next load, nothing to configure separately.
    api.get("/leads/filter-options").then(r => setFilterOptions(r.data.data ?? { industries: [], cities: [] })).catch(() => {});
  }, [load]);

  // Deep link from the dashboard's "Today's Follow-ups" panel: ?open=<leadId>
  // opens that lead's Log Activity modal directly instead of making them hunt for it.
  useEffect(() => {
    const openId = searchParams.get("open");
    if (!openId) return;
    api.get(`/leads/${openId}`).then(r => setLogLead(r.data.data)).catch(() => {});
    const next = new URLSearchParams(searchParams);
    next.delete("open");
    setSearchParams(next, { replace: true });
  }, [searchParams]);

  const clearFilters = () => {
    setSearch(""); setFilterStatus(""); setFilterSource(""); setFilterGrade(""); setFilterRating("");
    setFilterAssignee(""); setCreatedFrom(""); setCreatedTo(""); setFilterIndustry(""); setFilterCity(""); setPage(1);
  };
  const anyFilter = !!(search || filterStatus || filterSource || filterGrade || filterRating || filterAssignee || createdFrom || createdTo || filterIndustry || filterCity);
  const showAll = (patch: () => void) => { clearFilters(); patch(); setTab("all"); };

  async function downloadExcel() {
    setDownloading(true); setDownloadMsg("");
    try {
      const r = await api.get(`/leads/export?${filterParams()}`);
      const d = r.data.data as { leads: ExportedLead[]; total: number; truncated: boolean; maxRows: number };
      if (!d.leads.length) { setDownloadMsg("No leads match these filters."); }
      else {
        await downloadLeadsExcel(d.leads, anyFilter ? `filtered-${istToday()}` : `all-${istToday()}`);
        setDownloadMsg(d.truncated ? `Downloaded the newest ${d.maxRows.toLocaleString("en-IN")} — narrow the filters for the rest.` : `Downloaded ${d.total.toLocaleString("en-IN")} lead${d.total === 1 ? "" : "s"}.`);
      }
    } catch (e) {
      setDownloadMsg((e as { response?: { data?: { message?: string } } }).response?.data?.message ?? "Download failed");
    }
    setDownloading(false);
  }

  const kanbanCols = Object.entries(STATUS_CONFIG).map(([s, cfg]) => ({ status: s, ...cfg, leads: leads.filter(l => l.status === s) }));
  const tabs: [LeadsTab, string][] = [["queue", "My Call Queue"], ["all", "All Leads"], ["kanban", "Pipeline"], ...(isManager ? [["team", "Team Report"] as [LeadsTab, string]] : [])];

  return (
    <div className="p-4">
      <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
        <div>
          <h1 className="text-lg font-bold" style={{ color: "var(--text-primary)" }}>Lead Management</h1>
          <p className="text-xs" style={{ color: "var(--text-ghost)" }}>Cold calling · Follow-ups · Appointments · Automation</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {isManager && (
            <button onClick={downloadExcel} disabled={downloading} style={S.ghost}
              title={anyFilter ? "Download every lead matching the current filters" : "Download all leads (set filters on All Leads to narrow it)"}>
              <Download style={{ width: 13, height: 13 }} /> {downloading ? "Preparing…" : anyFilter ? "Download Excel (filtered)" : "Download Excel"}
            </button>
          )}
          <button onClick={() => setShowImport(true)} style={S.ghost}><Upload style={{ width: 13, height: 13 }} /> Import CSV</button>
          <button onClick={() => setShowAdd(true)} style={S.btn}><Plus style={{ width: 13, height: 13 }} /> Add Lead</button>
        </div>
      </div>
      {downloadMsg && <p className="text-xs mb-3" style={{ color: /fail|only/i.test(downloadMsg) ? "#f87171" : "#4ade80" }}>{downloadMsg}</p>}

      {/* Stats */}
      {stats && (
        <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-7 gap-3 mb-3">
          {[
            { label: "Total", value: stats.total, color: "#818cf8", onClick: () => showAll(() => {}) },
            { label: "My Queue", value: stats.myQueue, color: "#60a5fa", onClick: () => setTab("queue") },
            { label: "Follow-ups Today", value: stats.todayFollowUps, color: "#fbbf24", onClick: () => setShowDueModal(true) },
            { label: "Overdue", value: stats.overdue, color: "#f87171", onClick: () => setShowDueModal(true) },
            { label: "Won", value: stats.won, color: "#4ade80", onClick: () => showAll(() => setFilterStatus("WON")) },
            { label: "Lost", value: stats.lost, color: "#94a3b8", onClick: () => showAll(() => setFilterStatus("LOST")) },
            { label: "Conv %", value: `${stats.convRate}%`, color: stats.convRate > 20 ? "#4ade80" : "#fbbf24", onClick: undefined },
          ].map(k => (
            <div key={k.label} onClick={coldCallWorkflow ? k.onClick : undefined}
              style={{ ...S.card, padding: "12px 14px", cursor: coldCallWorkflow && k.onClick ? "pointer" : "default" }}
              onMouseEnter={e => { if (coldCallWorkflow && k.onClick) e.currentTarget.style.borderColor = k.color; }}
              onMouseLeave={e => { e.currentTarget.style.borderColor = "var(--border)"; }}>
              <div className="text-xl font-bold" style={{ color: k.color }}>{k.value}</div>
              <div className="text-[11px] leading-tight" style={{ color: "var(--text-ghost)" }}>{k.label}</div>
            </div>
          ))}
        </div>
      )}
      {/* Hot / Warm / Normal / Cold — click to list them */}
      {stats?.ratings && (
        <div className="flex items-center gap-2 mb-4 flex-wrap">
          {RATINGS.map(r => (
            <button key={r} onClick={() => showAll(() => setFilterRating(r))}
              style={{ ...S.ghost, background: RATING_CONFIG[r].bg, borderColor: filterRating === r && tab === "all" ? RATING_CONFIG[r].color : "transparent", color: RATING_CONFIG[r].color, fontWeight: 700 }}>
              {RATING_CONFIG[r].icon} {RATING_CONFIG[r].label} <span style={{ fontSize: 14 }}>{stats.ratings[r] ?? 0}</span>
            </button>
          ))}
          <button onClick={() => showAll(() => setFilterRating("NONE"))} style={{ ...S.ghost, fontWeight: 600 }}>
            Not rated <span style={{ fontSize: 14 }}>{stats.ratings.NONE ?? 0}</span>
          </button>
        </div>
      )}

      {/* Tabs */}
      <div className="flex items-center gap-1 mb-4" style={{ borderBottom: "1px solid var(--border)" }}>
        {tabs.map(([key, label]) => (
          <button key={key} onClick={() => { setTab(key); setPage(1); }}
            className="px-4 py-2 text-xs font-semibold"
            style={{ background: "none", border: "none", cursor: "pointer", color: tab === key ? "#6366f1" : "var(--text-ghost)", borderBottom: tab === key ? "2px solid #6366f1" : "2px solid transparent" }}>
            {label}
          </button>
        ))}
      </div>

      {tab === "team" ? (
        <TeamReport onOpenLeads={id => showAll(() => setFilterAssignee(id))} />
      ) : <>
      {/* Filters (All Leads and Pipeline) */}
      <div className="flex items-center gap-2 mb-4 flex-wrap">
        {tab !== "queue" && <>
          <div className="relative">
            <Search style={{ position: "absolute", left: 9, top: "50%", transform: "translateY(-50%)", width: 13, height: 13, color: "var(--text-ghost)" }} />
            <input style={{ ...S.inp, paddingLeft: 30, width: 180 }} placeholder="Search…" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} />
          </div>
          {tab === "all" && (
            <select style={S.inp} value={filterStatus} onChange={e => { setFilterStatus(e.target.value); setPage(1); }}>
              <option value="">All Status</option>
              {Object.entries(STATUS_CONFIG).map(([k,v]) => <option key={k} value={k}>{v.label}</option>)}
            </select>
          )}
          <select style={S.inp} value={filterAssignee} onChange={e => { setFilterAssignee(e.target.value); setPage(1); }}>
            <option value="">Everyone</option>
            <option value="none">Unassigned</option>
            {employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            {filterAssignee && filterAssignee !== "none" && !employees.some(e => e.id === filterAssignee) && <option value={filterAssignee}>(former employee)</option>}
          </select>
          <select style={S.inp} value={filterRating} onChange={e => { setFilterRating(e.target.value); setPage(1); }}>
            <option value="">All Ratings</option>
            {RATINGS.map(r => <option key={r} value={r}>{RATING_CONFIG[r].icon} {RATING_CONFIG[r].label}</option>)}
            <option value="NONE">Not rated</option>
          </select>
          <select style={S.inp} value={filterSource} onChange={e => { setFilterSource(e.target.value); setPage(1); }}>
            <option value="">All Sources</option>
            {SOURCES.map(s => <option key={s} value={s}>{s.replace(/_/g," ")}</option>)}
          </select>
          <select style={S.inp} value={filterGrade} onChange={e => { setFilterGrade(e.target.value); setPage(1); }}>
            <option value="">All Grades</option>
            {GRADES.map(g => <option key={g} value={g}>Grade {g}</option>)}
          </select>
          {deployraOrg && (
            <select style={S.inp} value={filterIndustry} onChange={e => { setFilterIndustry(e.target.value); setPage(1); }}>
              <option value="">All Domains</option>
              {filterOptions.industries.map(i => <option key={i} value={i}>{i}</option>)}
            </select>
          )}
          {deployraOrg && (
            <select style={S.inp} value={filterCity} onChange={e => { setFilterCity(e.target.value); setPage(1); }}>
              <option value="">All Cities</option>
              {filterOptions.cities.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
          <span className="flex items-center gap-1 text-xs" style={{ color: "var(--text-ghost)" }} title="Date the lead was added">
            Added
            <input type="date" style={{ ...S.inp, padding: "6px 8px" }} value={createdFrom} max={createdTo || undefined} onChange={e => { setCreatedFrom(e.target.value); setPage(1); }} />
            to
            <input type="date" style={{ ...S.inp, padding: "6px 8px" }} value={createdTo} min={createdFrom || undefined} onChange={e => { setCreatedTo(e.target.value); setPage(1); }} />
          </span>
          {anyFilter && <button onClick={clearFilters} style={{ ...S.ghost, color: "#f87171" }}><X style={{ width: 12, height: 12 }} /> Clear</button>}
        </>}
        <button onClick={load} style={S.ghost}><RefreshCw style={{ width: 13, height: 13 }} /></button>
        <span className="text-xs ml-auto" style={{ color: "var(--text-ghost)" }}>
          {tab === "kanban" && total > leads.length ? `Showing newest ${leads.length} of ${total} leads` : `${total} leads`}
        </span>
      </div>

      {/* Content */}
      {tab === "kanban" ? (
        <div className="flex gap-3 overflow-x-auto pb-4">
          {kanbanCols.map(col => (
            <div key={col.status} className="flex-shrink-0 rounded-xl overflow-hidden" style={{ width: 230, background: "var(--bg-hover)", border: "1px solid var(--border)" }}>
              <div className="px-3 py-2.5 flex items-center justify-between" style={{ background: col.bg }}>
                <span className="text-xs font-bold" style={{ color: col.color }}>{col.label}</span>
                <span style={{ fontSize: 10, background: "rgba(0,0,0,0.3)", color: col.color, padding: "1px 6px", borderRadius: 99, fontWeight: 700 }}>{col.leads.length}</span>
              </div>
              <div className="p-2 space-y-2 overflow-y-auto" style={{ maxHeight: "calc(100vh - 320px)" }}>
                {col.leads.map(lead => (
                  <div key={lead.id} onClick={() => setEditLead(lead)} className="rounded-lg p-2.5 cursor-pointer"
                    style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
                    <p className="text-xs font-semibold mb-0.5" style={{ color: "var(--text-primary)" }}>{lead.name}</p>
                    {lead.company && <p className="text-[10px] mb-1" style={{ color: "var(--text-ghost)" }}>{lead.company}</p>}
                    {lead.phone && <p className="text-[10px] flex items-center gap-1" style={{ color: "#60a5fa" }}><Phone style={{ width: 9, height: 9 }} />{lead.phone}</p>}
                    <div className="flex items-center gap-1 mt-1.5">
                      {lead.rating && RATING_CONFIG[lead.rating] && <span style={{ fontSize: 9, padding: "1px 4px", borderRadius: 3, background: RATING_CONFIG[lead.rating].bg, color: RATING_CONFIG[lead.rating].color, fontWeight: 700 }}>{RATING_CONFIG[lead.rating].icon} {RATING_CONFIG[lead.rating].label}</span>}
                      {lead.leadGrade && <span style={{ fontSize: 9, padding: "1px 4px", borderRadius: 3, background: "#0f172a", color: GRADE_COLOR[lead.leadGrade], fontWeight: 700 }}>G{lead.leadGrade}</span>}
                      {lead.isDoNotCall && <span style={{ fontSize: 9, padding: "1px 4px", borderRadius: 3, background: "#450a0a", color: "#f87171", fontWeight: 700 }}>DNC</span>}
                      {lead.value ? <span className="ml-auto text-[10px] font-semibold" style={{ color: "#4ade80" }}>₹{lead.value.toLocaleString("en-IN")}</span> : null}
                    </div>
                    {lead.assignedTo?.name && <p className="text-[10px] flex items-center gap-1 mt-1" style={{ color: "var(--text-ghost)" }}><User style={{ width: 9, height: 9 }} />{lead.assignedTo.name}</p>}
                  </div>
                ))}
                {col.leads.length === 0 && <p className="text-center text-xs py-6" style={{ color: "var(--text-ghost)" }}>No leads</p>}
              </div>
            </div>
          ))}
        </div>
      ) : loading ? (
        <div className="text-center py-12" style={{ color: "var(--text-ghost)" }}>Loading leads…</div>
      ) : leads.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 gap-3">
          <User style={{ width: 36, height: 36, color: "var(--text-ghost)", opacity: 0.3 }} />
          <p className="text-sm" style={{ color: "var(--text-ghost)" }}>
            {tab === "queue" ? "No leads assigned to you" : "No leads found"}
          </p>
        </div>
      ) : (
        <>
          <div className="grid gap-3 grid-cols-1 lg:grid-cols-2 xl:grid-cols-3">
            {leads.map(lead => (
              <LeadCard key={lead.id} lead={lead} employees={employees} wbaOrg={wbaOrg}
                onLog={() => setLogLead(lead)} onBook={() => setBookLead(lead)}
                onEdit={() => setEditLead(lead)} onHistory={() => setHistoryLeadId(lead.id)} onRefresh={load} />
            ))}
          </div>
          {total > 30 && (
            <div className="flex items-center justify-center gap-3 mt-6">
              <button disabled={page <= 1} onClick={() => setPage(p => p - 1)} style={S.ghost}>← Prev</button>
              <span className="text-xs" style={{ color: "var(--text-ghost)" }}>Page {page} of {Math.ceil(total/30)}</span>
              <button disabled={page * 30 >= total} onClick={() => setPage(p => p + 1)} style={S.ghost}>Next →</button>
            </div>
          )}
        </>
      )}
      </>}

      {showAdd && <LeadFormModal employees={employees} campaigns={campaigns} onClose={() => { setShowAdd(false); if (searchParams.get("quickAdd")) { searchParams.delete("quickAdd"); setSearchParams(searchParams, { replace: true }); } }} onSaved={load} />}
      {editLead && <LeadFormModal lead={editLead} employees={employees} campaigns={campaigns} onClose={() => setEditLead(null)} onSaved={load} />}
      {logLead && <LogActivityModal lead={logLead} wbaOrg={coldCallWorkflow} onClose={() => setLogLead(null)} onSaved={load} />}
      {bookLead && <BookAppointmentModal lead={bookLead} onClose={() => setBookLead(null)} onSaved={load} />}
      {historyLeadId && <LeadHistoryModal leadId={historyLeadId} onClose={() => setHistoryLeadId(null)} />}
      {showImport && <ImportModal campaigns={campaigns} employees={employees} onClose={() => setShowImport(false)} onImported={load} />}
      {showDueModal && <DueLeadsModal employees={employees} onClose={() => setShowDueModal(false)} onChanged={load} />}
    </div>
  );
}
