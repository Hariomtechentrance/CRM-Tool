import { useEffect, useState } from "react";
import { X, Clock, User, Phone, Calendar } from "lucide-react";
import api from "@/lib/api";
import { STATUS_CONFIG, RATING_CONFIG, ACTIVITY_LABEL, ACTIVITY_COLOR, fmtDateTime } from "./leadsShared";

interface Activity {
  id: string; type: string; subject?: string | null; description: string; outcome?: string | null;
  callOutcome?: string | null; duration?: number | null; followUpDate?: string | null;
  createdAt: string; createdByName?: string | null;
}
interface Appointment { id: string; title: string; scheduledAt: string; duration?: number; location?: string | null; status: string }
interface LeadDetail {
  id: string; name: string; company?: string | null; phone?: string | null; email?: string | null; status: string;
  rating?: string | null; leadGrade?: string | null; source: string; notes?: string | null; createdAt: string;
  createdByName?: string | null; assignedTo?: { name: string } | null; nextFollowUpDate?: string | null;
  noFollowUp?: boolean; lastContactedAt?: string | null; activities: Activity[]; appointments?: Appointment[];
}

const card: React.CSSProperties = { background: "var(--bg-hover)", borderRadius: 10, padding: "10px 12px" };

// Everything that happened on one lead, newest first: calls and notes people
// logged, stage / owner / rating changes, and when and by whom it was added.
export default function LeadHistoryModal({ leadId, onClose }: { leadId: string; onClose: () => void }) {
  const [lead, setLead] = useState<LeadDetail | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api.get(`/leads/${leadId}`)
      .then(r => setLead(r.data.data))
      .catch(e => setError(e.response?.data?.message ?? "Could not load this lead's history"));
  }, [leadId]);

  const st = lead ? STATUS_CONFIG[lead.status] : null;
  const rt = lead?.rating ? RATING_CONFIG[lead.rating] : null;
  const upcoming = (lead?.appointments ?? []).filter(a => new Date(a.scheduledAt) >= new Date());

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,0.75)" }} onClick={onClose}>
      <div className="rounded-2xl w-full max-w-2xl" onClick={e => e.stopPropagation()}
        style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "88vh", display: "flex", flexDirection: "column" }}>
        <div className="flex items-start justify-between p-5 pb-3">
          <div className="min-w-0">
            <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>
              History — {lead?.name ?? "…"}
            </h3>
            {lead && (
              <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                {lead.company && <span className="text-xs" style={{ color: "var(--text-ghost)" }}>{lead.company}</span>}
                {st && <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 99, fontWeight: 700, background: st.bg, color: st.color }}>{st.label}</span>}
                {rt && <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 99, fontWeight: 700, background: rt.bg, color: rt.color }}>{rt.icon} {rt.label}</span>}
                {lead.leadGrade && <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 99, fontWeight: 700, background: "#0f172a", color: "#cbd5e1" }}>Grade {lead.leadGrade}</span>}
              </div>
            )}
          </div>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>

        <div className="px-5 pb-5 overflow-y-auto" style={{ flex: 1 }}>
          {error ? <p className="text-xs" style={{ color: "#f87171" }}>{error}</p>
          : !lead ? <p className="text-center py-10 text-xs" style={{ color: "var(--text-ghost)" }}>Loading…</p>
          : <>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mb-4 text-xs">
              <div style={card}><div style={{ color: "var(--text-ghost)", fontSize: 10 }}>Assigned to</div><div style={{ color: "var(--text-primary)", fontWeight: 600 }}>{lead.assignedTo?.name ?? "Unassigned"}</div></div>
              <div style={card}><div style={{ color: "var(--text-ghost)", fontSize: 10 }}>Next follow-up</div><div style={{ color: "var(--text-primary)", fontWeight: 600 }}>{lead.noFollowUp ? "Not needed" : (fmtDateTime(lead.nextFollowUpDate) || "Not set")}</div></div>
              <div style={card}><div style={{ color: "var(--text-ghost)", fontSize: 10 }}>Last contacted</div><div style={{ color: "var(--text-primary)", fontWeight: 600 }}>{fmtDateTime(lead.lastContactedAt) || "Never"}</div></div>
              <div style={card}><div style={{ color: "var(--text-ghost)", fontSize: 10 }}>Added</div><div style={{ color: "var(--text-primary)", fontWeight: 600 }}>{fmtDateTime(lead.createdAt)}</div></div>
              <div style={card}><div style={{ color: "var(--text-ghost)", fontSize: 10 }}>Added by</div><div style={{ color: "var(--text-primary)", fontWeight: 600 }}>{lead.createdByName ?? "Not recorded"}</div></div>
              <div style={card}><div style={{ color: "var(--text-ghost)", fontSize: 10 }}>Source</div><div style={{ color: "var(--text-primary)", fontWeight: 600 }}>{lead.source.replace(/_/g, " ")}</div></div>
            </div>

            {lead.notes && (
              <div className="mb-4">
                <p style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", margin: "0 0 6px" }}>Lead notes</p>
                <div className="text-xs" style={{ ...card, color: "var(--text-secondary)", whiteSpace: "pre-wrap" }}>{lead.notes}</div>
              </div>
            )}

            {upcoming.length > 0 && (
              <div className="mb-4">
                <p style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", margin: "0 0 6px" }}>Upcoming appointments</p>
                {upcoming.map(a => (
                  <div key={a.id} className="flex items-center gap-2 text-xs mb-1" style={{ ...card, color: "var(--text-secondary)" }}>
                    <Calendar style={{ width: 12, height: 12, color: "#f472b6" }} />
                    <span style={{ color: "var(--text-primary)", fontWeight: 600 }}>{a.title}</span> · {fmtDateTime(a.scheduledAt)}{a.location ? ` · ${a.location}` : ""}
                  </div>
                ))}
              </div>
            )}

            <p style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", margin: "0 0 8px" }}>
              Timeline ({lead.activities.length})
            </p>
            <div style={{ borderLeft: "2px solid var(--border)", marginLeft: 6, paddingLeft: 14 }} className="space-y-3">
              {lead.activities.map(a => {
                const color = ACTIVITY_COLOR[a.type] ?? "#94a3b8";
                const system = ["STATUS_CHANGE", "ASSIGNMENT", "RATING", "CONVERTED"].includes(a.type);
                return (
                  <div key={a.id} style={{ position: "relative" }}>
                    <span style={{ position: "absolute", left: -21, top: 4, width: 10, height: 10, borderRadius: 99, background: color }} />
                    <div className="flex items-center gap-2 flex-wrap text-xs">
                      <span style={{ fontWeight: 700, color }}>{ACTIVITY_LABEL[a.type] ?? a.type}</span>
                      {a.callOutcome && <span style={{ fontSize: 10, padding: "1px 6px", borderRadius: 4, background: "var(--bg-hover)", color: "var(--text-secondary)" }}>{a.callOutcome.replace(/_/g, " ").toLowerCase()}</span>}
                      {a.duration ? <span style={{ color: "var(--text-ghost)" }}>{a.duration} min</span> : null}
                      <span style={{ color: "var(--text-ghost)" }}>{fmtDateTime(a.createdAt)}</span>
                      <span className="flex items-center gap-1" style={{ color: "var(--text-ghost)" }}><User style={{ width: 10, height: 10 }} />{a.createdByName ?? (system ? "System" : "Automation")}</span>
                    </div>
                    {a.subject && <div className="text-xs" style={{ color: "var(--text-primary)", fontWeight: 600, marginTop: 2 }}>{a.subject}</div>}
                    <div className="text-xs" style={{ color: system ? "var(--text-ghost)" : "var(--text-secondary)", marginTop: 2, whiteSpace: "pre-wrap" }}>{a.description}</div>
                    {a.followUpDate && (
                      <div className="flex items-center gap-1 text-[11px]" style={{ color: "#fbbf24", marginTop: 2 }}>
                        <Clock style={{ width: 10, height: 10 }} /> Follow-up set for {fmtDateTime(a.followUpDate)}
                      </div>
                    )}
                  </div>
                );
              })}
              <div style={{ position: "relative" }}>
                <span style={{ position: "absolute", left: -21, top: 4, width: 10, height: 10, borderRadius: 99, background: "#6366f1" }} />
                <div className="flex items-center gap-2 flex-wrap text-xs">
                  <span style={{ fontWeight: 700, color: "#818cf8" }}>Lead added</span>
                  <span style={{ color: "var(--text-ghost)" }}>{fmtDateTime(lead.createdAt)}</span>
                  {lead.createdByName && <span className="flex items-center gap-1" style={{ color: "var(--text-ghost)" }}><User style={{ width: 10, height: 10 }} />{lead.createdByName}</span>}
                </div>
                {lead.phone && <div className="flex items-center gap-1 text-xs" style={{ color: "var(--text-ghost)", marginTop: 2 }}><Phone style={{ width: 10, height: 10 }} />{lead.phone}</div>}
              </div>
            </div>
            {lead.activities.length === 0 && (
              <p className="text-xs mt-3" style={{ color: "var(--text-ghost)" }}>No calls or notes logged on this lead yet.</p>
            )}
          </>}
        </div>
      </div>
    </div>
  );
}
