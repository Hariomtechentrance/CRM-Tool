import { useCallback, useEffect, useState } from "react";
import { X, RefreshCw, ListChecks, User } from "lucide-react";
import api from "@/lib/api";
import { ACTIVITY_LABEL, ACTIVITY_COLOR, STATUS_CONFIG, fmtDateTime, istToday } from "./leadsShared";

interface TeamRow {
  employeeId: string | null; userId: string | null; name: string; designation?: string | null; active: boolean; hasLogin: boolean;
  lastLoginAt: string | null; openLeads: number; dueToday: number; overdue: number; won: number;
  calls: number; answeredCalls: number; otherActivities: number; stageChanges: number; leadsAdded: number; lastActivityAt: string | null;
}
interface TeamData { from: string; to: string; rows: TeamRow[]; unassigned: { openLeads: number; dueToday: number; overdue: number } }
interface FeedItem {
  id: string; type: string; subject?: string | null; description: string; callOutcome?: string | null; duration?: number | null;
  followUpDate?: string | null; createdAt: string; createdByName?: string | null;
  lead: { id: string; name: string; company?: string | null; status: string; phone?: string | null };
}

const S = {
  inp: { background: "var(--bg-hover)", border: "1px solid var(--border-input)", borderRadius: 8, padding: "7px 10px", color: "var(--text-primary)", fontSize: 12, outline: "none" } as React.CSSProperties,
  ghost: { background: "var(--bg-hover)", border: "1px solid var(--border)", color: "var(--text-secondary)", padding: "7px 12px", borderRadius: 8, cursor: "pointer", fontSize: 12, display: "flex", alignItems: "center", gap: 5 } as React.CSSProperties,
  th: { textAlign: "left" as const, padding: "8px 10px", fontSize: 10, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase" as const, letterSpacing: "0.04em", whiteSpace: "nowrap" as const },
  td: { padding: "9px 10px", fontSize: 12, color: "var(--text-secondary)", borderTop: "1px solid var(--border)", whiteSpace: "nowrap" as const },
};

type Preset = "today" | "yesterday" | "week" | "month" | "custom";
function presetRange(p: Preset): { from: string; to: string } {
  const today = istToday();
  if (p === "yesterday") { const y = istToday(-1); return { from: y, to: y }; }
  if (p === "week") {
    const d = new Date(`${today}T00:00:00Z`);
    const back = (d.getUTCDay() + 6) % 7; // Monday = start of week
    return { from: istToday(-back), to: today };
  }
  if (p === "month") return { from: `${today.slice(0, 8)}01`, to: today };
  return { from: today, to: today };
}

const ago = (d: string | null) => {
  if (!d) return "Never";
  const mins = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  if (mins < 60) return `${Math.max(mins, 0)} min ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h ago`;
  return `${Math.round(mins / 1440)} days ago`;
};

// One person's (or the whole team's) logged work in a period, newest first.
function WorkLogModal({ userId, name, from, to, onClose }: { userId: string | null; name: string; from: string; to: string; onClose: () => void }) {
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api.get("/leads/activity-feed", { params: { from, to, ...(userId && { userId }), limit: 1000 } })
      .then(r => setItems(r.data.data.activities ?? []))
      .catch(e => setError(e.response?.data?.message ?? "Could not load the work log"));
  }, [userId, from, to]);

  const byDay = new Map<string, FeedItem[]>();
  for (const it of items ?? []) {
    const day = new Date(it.createdAt).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    byDay.set(day, [...(byDay.get(day) ?? []), it]);
  }
  const calls = (items ?? []).filter(i => i.type === "CALL").length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,0.75)" }} onClick={onClose}>
      <div className="rounded-2xl w-full max-w-3xl" onClick={e => e.stopPropagation()}
        style={{ background: "var(--bg-card)", border: "1px solid var(--border)", maxHeight: "88vh", display: "flex", flexDirection: "column" }}>
        <div className="flex items-start justify-between p-5 pb-3">
          <div>
            <h3 className="text-sm font-bold" style={{ color: "var(--text-primary)" }}>Work log — {name}</h3>
            <p className="text-xs" style={{ color: "var(--text-ghost)" }}>
              {from === to ? from : `${from} to ${to}`}{items ? ` · ${items.length} entries · ${calls} calls` : ""}
            </p>
          </div>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-ghost)" }}><X style={{ width: 16, height: 16 }} /></button>
        </div>
        <div className="px-5 pb-5 overflow-y-auto" style={{ flex: 1 }}>
          {error ? <p className="text-xs" style={{ color: "#f87171" }}>{error}</p>
          : !items ? <p className="text-center py-10 text-xs" style={{ color: "var(--text-ghost)" }}>Loading…</p>
          : items.length === 0 ? <p className="text-center py-10 text-xs" style={{ color: "var(--text-ghost)" }}>Nothing logged in this period.</p>
          : [...byDay.entries()].map(([day, list]) => (
            <div key={day} className="mb-4">
              <p style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", margin: "0 0 6px" }}>{day} ({list.length})</p>
              <div className="space-y-1.5">
                {list.map(it => {
                  const st = STATUS_CONFIG[it.lead.status];
                  return (
                    <div key={it.id} className="rounded-lg p-2.5 text-xs" style={{ background: "var(--bg-hover)" }}>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span style={{ color: "var(--text-ghost)", minWidth: 54 }}>{new Date(it.createdAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}</span>
                        <span style={{ fontWeight: 700, color: ACTIVITY_COLOR[it.type] ?? "#94a3b8" }}>{ACTIVITY_LABEL[it.type] ?? it.type}</span>
                        {it.callOutcome && <span style={{ fontSize: 10, padding: "1px 6px", borderRadius: 4, background: "var(--bg-card)" }}>{it.callOutcome.replace(/_/g, " ").toLowerCase()}</span>}
                        {it.duration ? <span style={{ color: "var(--text-ghost)" }}>{it.duration} min</span> : null}
                        <span style={{ color: "var(--text-primary)", fontWeight: 600 }}>{it.lead.name}</span>
                        {it.lead.company && <span style={{ color: "var(--text-ghost)" }}>{it.lead.company}</span>}
                        {st && <span style={{ fontSize: 10, padding: "1px 6px", borderRadius: 99, fontWeight: 700, background: st.bg, color: st.color }}>{st.label}</span>}
                        {!userId && it.createdByName && <span className="ml-auto flex items-center gap-1" style={{ color: "var(--text-ghost)" }}><User style={{ width: 10, height: 10 }} />{it.createdByName}</span>}
                      </div>
                      <div style={{ color: "var(--text-secondary)", marginTop: 3, whiteSpace: "pre-wrap" }}>{it.subject ? `${it.subject} — ` : ""}{it.description}</div>
                      {it.followUpDate && <div style={{ color: "#fbbf24", marginTop: 2, fontSize: 11 }}>Follow-up set for {fmtDateTime(it.followUpDate)}</div>}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// Per-person summary for owners/admins/managers: what each person did in the
// chosen period, next to the leads they're holding right now.
export default function TeamReport({ onOpenLeads }: { onOpenLeads: (assignedToId: string) => void }) {
  const [preset, setPreset] = useState<Preset>("today");
  const [range, setRange] = useState(presetRange("today"));
  const [log, setLog] = useState<{ userId: string | null; name: string } | null>(null);
  // Each fetch is tagged with the request it answers; "loading" is simply
  // "the latest answer isn't for the current request yet" (the previous
  // table stays on screen meanwhile).
  const [refreshCount, setRefreshCount] = useState(0);
  const requestKey = `${range.from}|${range.to}|${refreshCount}`;
  const [result, setResult] = useState<{ key: string; data?: TeamData; error?: string } | null>(null);
  const [lastData, setLastData] = useState<TeamData | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.get("/leads/team", { params: { from: range.from, to: range.to } })
      .then(r => { if (!cancelled) { setResult({ key: requestKey, data: r.data.data }); setLastData(r.data.data); } })
      .catch(e => { if (!cancelled) setResult({ key: requestKey, error: e.response?.data?.message ?? "Could not load the team report" }); });
    return () => { cancelled = true; };
  }, [requestKey, range.from, range.to]);

  const loading = result?.key !== requestKey;
  const data = result?.key === requestKey && result.data ? result.data : lastData;
  const error = result?.key === requestKey ? result.error ?? "" : "";
  const load = useCallback(() => setRefreshCount(c => c + 1), []);

  const pick = (p: Preset) => { setPreset(p); if (p !== "custom") setRange(presetRange(p)); };
  const rows = data?.rows ?? [];
  const totals = rows.reduce((t, r) => ({ calls: t.calls + r.calls, answered: t.answered + r.answeredCalls, other: t.other + r.otherActivities, added: t.added + r.leadsAdded, won: t.won + r.won }), { calls: 0, answered: 0, other: 0, added: 0, won: 0 });

  const num = (n: number, color?: string) => <span style={{ fontWeight: 700, color: n > 0 ? (color ?? "var(--text-primary)") : "var(--text-ghost)" }}>{n}</span>;

  return (
    <div>
      <div className="flex items-center gap-2 mb-3 flex-wrap">
        {([["today", "Today"], ["yesterday", "Yesterday"], ["week", "This week"], ["month", "This month"], ["custom", "Custom"]] as [Preset, string][]).map(([p, label]) => (
          <button key={p} onClick={() => pick(p)}
            style={{ ...S.ghost, ...(preset === p ? { borderColor: "#6366f1", color: "#6366f1", fontWeight: 700, background: "rgba(99,102,241,0.12)" } : {}) }}>{label}</button>
        ))}
        {preset === "custom" && <>
          <input type="date" style={S.inp} value={range.from} max={range.to} onChange={e => setRange(r => ({ ...r, from: e.target.value }))} />
          <span className="text-xs" style={{ color: "var(--text-ghost)" }}>to</span>
          <input type="date" style={S.inp} value={range.to} min={range.from} onChange={e => setRange(r => ({ ...r, to: e.target.value }))} />
        </>}
        <button onClick={load} style={S.ghost} title="Refresh"><RefreshCw style={{ width: 13, height: 13 }} /></button>
        <button onClick={() => setLog({ userId: null, name: "Whole team" })} style={{ ...S.ghost, marginLeft: "auto" }}>
          <ListChecks style={{ width: 13, height: 13 }} /> Whole team's work log
        </button>
      </div>

      {data && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mb-3">
          {[["Calls", `${totals.calls}`, "#60a5fa"], ["Answered", `${totals.answered}`, "#4ade80"], ["Other activity", `${totals.other}`, "#a78bfa"], ["Leads added", `${totals.added}`, "#818cf8"], ["Won", `${totals.won}`, "#4ade80"]].map(([l, v, c]) => (
            <div key={l} style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, padding: "10px 12px" }}>
              <div className="text-lg font-bold" style={{ color: c }}>{v}</div>
              <div className="text-[11px]" style={{ color: "var(--text-ghost)" }}>{l} · {data.from === data.to ? data.from : `${data.from} → ${data.to}`}</div>
            </div>
          ))}
        </div>
      )}

      {error && <p className="text-xs mb-2" style={{ color: "#f87171" }}>{error}</p>}
      <div className="rounded-xl overflow-x-auto" style={{ background: "var(--bg-card)", border: "1px solid var(--border)" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={S.th}>Person</th>
              <th style={S.th} title="Open leads assigned to them right now">Open leads</th>
              <th style={S.th}>Due today</th>
              <th style={S.th}>Overdue</th>
              <th style={S.th} title="Calls logged in the period (answered)">Calls</th>
              <th style={S.th} title="Emails, WhatsApp, meetings and notes logged">Other activity</th>
              <th style={S.th} title="Pipeline stage changes they made">Stage moves</th>
              <th style={S.th}>Leads added</th>
              <th style={S.th}>Won</th>
              <th style={S.th}>Last activity</th>
              <th style={S.th}>Last login</th>
            </tr>
          </thead>
          <tbody>
            {loading && !data ? (
              <tr><td colSpan={11} style={{ ...S.td, textAlign: "center", padding: 24 }}>Loading…</td></tr>
            ) : rows.map(r => (
              <tr key={`${r.employeeId ?? ""}-${r.userId ?? ""}`}>
                <td style={S.td}>
                  <button disabled={!r.userId} onClick={() => r.userId && setLog({ userId: r.userId, name: r.name })}
                    title={r.userId ? "Open their work log" : "No login — nothing can be logged"}
                    style={{ background: "none", border: "none", padding: 0, cursor: r.userId ? "pointer" : "default", textAlign: "left" }}>
                    <div style={{ fontWeight: 700, color: r.userId ? "#a5b4fc" : "var(--text-primary)" }}>{r.name}</div>
                    <div style={{ fontSize: 10, color: "var(--text-ghost)" }}>
                      {[r.designation, !r.active && "left", !r.hasLogin && "no login"].filter(Boolean).join(" · ")}
                    </div>
                  </button>
                </td>
                <td style={S.td}>
                  {r.employeeId && r.openLeads > 0
                    ? <button onClick={() => onOpenLeads(r.employeeId!)} style={{ background: "none", border: "none", cursor: "pointer", color: "#60a5fa", fontWeight: 700, padding: 0 }} title="Show these leads">{r.openLeads}</button>
                    : num(r.openLeads)}
                </td>
                <td style={S.td}>{num(r.dueToday, "#fbbf24")}</td>
                <td style={S.td}>{num(r.overdue, "#f87171")}</td>
                <td style={S.td}>{num(r.calls, "#60a5fa")}{r.calls > 0 && <span style={{ color: "var(--text-ghost)" }}> ({r.answeredCalls})</span>}</td>
                <td style={S.td}>{num(r.otherActivities, "#a78bfa")}</td>
                <td style={S.td}>{num(r.stageChanges)}</td>
                <td style={S.td}>{num(r.leadsAdded, "#818cf8")}</td>
                <td style={S.td}>{num(r.won, "#4ade80")}</td>
                <td style={S.td} title={fmtDateTime(r.lastActivityAt)}>{r.hasLogin ? ago(r.lastActivityAt) : "—"}</td>
                <td style={S.td} title={fmtDateTime(r.lastLoginAt)}>{r.hasLogin ? ago(r.lastLoginAt) : "—"}</td>
              </tr>
            ))}
            {data && (
              <tr>
                <td style={{ ...S.td, fontWeight: 700, color: "var(--text-ghost)" }}>Unassigned leads</td>
                <td style={S.td}>
                  {data.unassigned.openLeads > 0
                    ? <button onClick={() => onOpenLeads("none")} style={{ background: "none", border: "none", cursor: "pointer", color: "#60a5fa", fontWeight: 700, padding: 0 }}>{data.unassigned.openLeads}</button>
                    : num(0)}
                </td>
                <td style={S.td}>{num(data.unassigned.dueToday, "#fbbf24")}</td>
                <td style={S.td}>{num(data.unassigned.overdue, "#f87171")}</td>
                <td style={S.td} colSpan={7} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] mt-2" style={{ color: "var(--text-ghost)" }}>
        Calls, activity, stage moves, leads added and won count only the chosen period; open leads, due today and overdue are as of now.
        Click a name for that person's full work log, or an open-leads number to see those leads.
      </p>

      {log && data && <WorkLogModal userId={log.userId} name={log.name} from={data.from} to={data.to} onClose={() => setLog(null)} />}
    </div>
  );
}
