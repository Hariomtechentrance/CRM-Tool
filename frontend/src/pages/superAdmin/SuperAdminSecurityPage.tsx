import { useState, useEffect } from "react";
import api from "@/lib/api";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { isPushSupported, enablePushNotifications, isPushSubscribed } from "@/lib/pushNotifications";
import {
  ShieldAlert, Ban, Unlock, ShieldCheck, Lock, RefreshCw, Search, Globe, Clock, ChevronDown, ChevronUp, CheckCircle, Trash2, Bell, Mail,
} from "lucide-react";

// Super-admin "Security": who is attacking the website (forced logins,
// floods, scans, injection), what got blocked, and the controls to block /
// unblock / trust an address or unlock an account. Backend:
// controllers/securityMonitor.controller.ts, lib/securityMonitor.ts.

const S = {
  page: { padding: "24px 28px", background: "var(--bg-main)", minHeight: "100vh" } as React.CSSProperties,
  title: { fontSize: 22, fontWeight: 700, color: "var(--text-primary)", margin: 0 } as React.CSSProperties,
  subtitle: { fontSize: 13, color: "var(--text-ghost)", marginTop: 2, marginBottom: 20, maxWidth: 820, lineHeight: 1.5 } as React.CSSProperties,
  card: { background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, padding: 16 } as React.CSSProperties,
  inp: { background: "var(--bg-hover)", border: "1px solid var(--border-input, var(--border))", borderRadius: 7, padding: "7px 10px", fontSize: 12.5, color: "var(--text-primary)" } as React.CSSProperties,
  btn: { display: "inline-flex", alignItems: "center", gap: 5, padding: "7px 12px", borderRadius: 7, border: "none", background: "#4f46e5", color: "white", fontSize: 12.5, fontWeight: 600, cursor: "pointer" } as React.CSSProperties,
  ghost: { display: "inline-flex", alignItems: "center", gap: 5, padding: "6px 11px", borderRadius: 7, border: "1px solid var(--border)", background: "transparent", color: "var(--text-sec, var(--text-secondary))", fontSize: 12, fontWeight: 600, cursor: "pointer" } as React.CSSProperties,
  danger: { display: "inline-flex", alignItems: "center", gap: 5, padding: "6px 11px", borderRadius: 7, border: "none", background: "#dc2626", color: "white", fontSize: 12, fontWeight: 600, cursor: "pointer" } as React.CSSProperties,
  mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" } as React.CSSProperties,
};

type Tab = "attacks" | "blocked" | "locked" | "trusted";
interface KindInfo { label: string; severity: string; autoBlock: boolean; blockAt: number | null; windowMin: number }
interface Overview {
  incidents24h: number; high24h: number; activeBlocks: number; lockedAccounts: number; failedLoginAttempts24h: number;
  byKind: { kind: string; label: string; incidents: number; events: number }[];
  topSources: { ip: string; events: number; location: string | null; blocked: boolean }[];
  kinds: Record<string, KindInfo>;
  alerts: string;
}
interface Incident {
  id: string; ip: string; kind: string; label: string; severity: string; count: number;
  firstSeenAt: string; lastSeenAt: string; emails: string[]; samples: { at: string; method: string; path: string; detail?: string }[] | null;
  userAgent: string | null; forwardedFor: string | null; city: string | null; country: string | null;
  autoBlocked: boolean; note: string | null; resolvedAt: string | null; blockedNow: boolean; trusted: boolean;
}
interface Blocked {
  id: string; ip: string; reason: string; kind: string; label: string; autoBlocked: boolean; blockedUntil: string | null;
  unblockedAt: string | null; blockCount: number; blockedHits: number; city: string | null; country: string | null;
  createdAt: string; updatedAt: string; active: boolean; createdByName: string | null;
}

const SEVERITY_COLOR: Record<string, string> = { HIGH: "#ef4444", MEDIUM: "#f59e0b", LOW: "#94a3b8" };
const DURATIONS: [string, string][] = [["1h", "1 hour"], ["24h", "24 hours"], ["7d", "7 days"], ["30d", "30 days"], ["permanent", "Until I unblock"]];

function fmt(d: string | null | undefined) {
  if (!d) return "—";
  return new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}
function errText(e: unknown): string {
  const r = (e as { response?: { data?: { message?: string } } })?.response?.data?.message;
  return r || (e as Error)?.message || "Something went wrong";
}
const place = (city?: string | null, country?: string | null) => [city, country].filter(Boolean).join(", ");

function Badge({ text, color }: { text: string; color: string }) {
  return <span style={{ fontSize: 10.5, fontWeight: 700, color, background: `${color}1f`, padding: "2px 8px", borderRadius: 99, whiteSpace: "nowrap" }}>{text}</span>;
}

function Msg({ text, ok }: { text: string; ok?: boolean }) {
  if (!text) return null;
  return <div style={{ margin: "0 0 12px", padding: "8px 12px", borderRadius: 8, fontSize: 12.5, background: ok ? "#10b98118" : "#ef444418", color: ok ? "#10b981" : "#f87171" }}>{text}</div>;
}

export default function SuperAdminSecurityPage() {
  const [tab, setTab] = useState<Tab>("attacks");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [tick, setTick] = useState(0); // bump = reload everything

  useEffect(() => {
    let stale = false;
    api.get("/super-admin/security/overview")
      .then((r) => { if (!stale) setOverview(r.data.data); })
      .catch(() => { /* shown as empty cards */ });
    return () => { stale = true; };
  }, [tick]);
  useEffect(() => { const t = setInterval(() => setTick((x) => x + 1), 30_000); return () => clearInterval(t); }, []);
  const changed = () => setTick((x) => x + 1);

  const cards: [string, number | string, string, React.ElementType, string][] = [
    ["Attacks in the last 24 h", overview?.incidents24h ?? "–", overview ? `${overview.high24h} serious` : "", ShieldAlert, "#ef4444"],
    ["Blocked addresses now", overview?.activeBlocks ?? "–", "refused on every request", Ban, "#f97316"],
    ["Forced login attempts (24 h)", overview?.failedLoginAttempts24h ?? "–", "wrong passwords from attackers", Lock, "#a855f7"],
    ["Locked accounts", overview?.lockedAccounts ?? "–", "after too many wrong passwords", Clock, "#0ea5e9"],
  ];

  return (
    <div style={S.page}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h1 style={S.title}>Security</h1>
          <p style={S.subtitle}>
            Who is trying to break into the website. Forced logins, request floods, scans for weak spots and hacking attempts are
            blocked automatically — except from networks your users sign in from, which you get alerted about instead.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {overview && <span style={{ fontSize: 11.5, color: "var(--text-ghost)" }}>Alerts: {overview.alerts}</span>}
          <button onClick={changed} style={S.ghost}><RefreshCw size={13} /> Refresh</button>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12, marginBottom: 16 }}>
        {cards.map(([label, value, sub, Icon, color]) => (
          <div key={label} style={S.card}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, color, fontSize: 12, fontWeight: 600 }}><Icon size={15} /> {label}</div>
            <div style={{ fontSize: 28, fontWeight: 800, color: "var(--text-primary)", marginTop: 6 }}>{value}</div>
            <div style={{ fontSize: 11.5, color: "var(--text-ghost)" }}>{sub}</div>
          </div>
        ))}
      </div>

      <AlertsBox />

      {overview && (overview.topSources.length > 0 || overview.byKind.length > 0) && (
        <div style={{ ...S.card, marginBottom: 16, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 16 }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 700, color: "var(--text-sec, var(--text-secondary))", marginBottom: 8 }}>Top attacking addresses (7 days)</div>
            {overview.topSources.map((s) => (
              <div key={s.ip} style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, padding: "3px 0", color: "var(--text-primary)" }}>
                <span><span style={S.mono}>{s.ip}</span> <span style={{ color: "var(--text-ghost)" }}>{s.location || ""}</span></span>
                <span>{s.events} {s.blocked && <Badge text="Blocked" color="#ef4444" />}</span>
              </div>
            ))}
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 700, color: "var(--text-sec, var(--text-secondary))", marginBottom: 8 }}>By type (7 days)</div>
            {overview.byKind.map((k) => (
              <div key={k.kind} style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, padding: "3px 0", color: "var(--text-primary)" }}>
                <span>{k.label}</span><span style={{ color: "var(--text-ghost)" }}>{k.events} attempts · {k.incidents} attack{k.incidents === 1 ? "" : "s"}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
        {([["attacks", "Attacks"], ["blocked", `Blocked addresses${overview?.activeBlocks ? ` (${overview.activeBlocks})` : ""}`], ["locked", `Locked accounts${overview?.lockedAccounts ? ` (${overview.lockedAccounts})` : ""}`], ["trusted", "Trusted addresses"]] as [Tab, string][]).map(([t, label]) => (
          <button key={t} onClick={() => setTab(t)} style={{
            padding: "6px 14px", borderRadius: 99, fontSize: 12.5, fontWeight: 600, cursor: "pointer",
            border: tab === t ? "1px solid #6366f1" : "1px solid var(--border)", background: tab === t ? "#6366f118" : "var(--bg-card)",
            color: tab === t ? "#818cf8" : "var(--text-sec, var(--text-secondary))",
          }}>{label}</button>
        ))}
      </div>

      {tab === "attacks" && <AttacksTab kinds={overview?.kinds ?? {}} tick={tick} onChange={changed} />}
      {tab === "blocked" && <BlockedTab tick={tick} onChange={changed} />}
      {tab === "locked" && <LockedTab tick={tick} onChange={changed} />}
      {tab === "trusted" && <TrustedTab tick={tick} onChange={changed} />}
    </div>
  );
}

// ── Where alerts go ──────────────────────────────────────────────
// Email always (in production); a phone/desktop notification once this
// device is switched on here.

interface PushStatus { serverReady: boolean; devices: number; emailReady: boolean; alerts: string }

function AlertsBox() {
  const [st, setSt] = useState<PushStatus | null>(null);
  const [here, setHere] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok?: boolean }>({ text: "" });
  const [tick, setTick] = useState(0);
  const browserReady = isPushSupported();

  useEffect(() => {
    let stale = false;
    api.get("/super-admin/security/push").then((r) => { if (!stale) setSt(r.data.data); }).catch(() => {});
    isPushSubscribed().then((v) => { if (!stale) setHere(v); }).catch(() => {});
    return () => { stale = true; };
  }, [tick]);

  async function enable() {
    setBusy(true); setMsg({ text: "" });
    try {
      const r = await enablePushNotifications("/super-admin/security/push/subscribe");
      if (r.ok) { setMsg({ text: "This device will now get attack alerts.", ok: true }); setTick((x) => x + 1); }
      else setMsg({ text: r.reason === "Permission denied." ? "Notifications are blocked for this site in the browser settings — allow them and try again." : r.reason || "Could not switch on alerts." });
    } catch (e) { setMsg({ text: errText(e) }); }
    setBusy(false);
  }
  async function test() {
    setBusy(true); setMsg({ text: "" });
    try {
      const r = await api.post("/super-admin/security/test-alert");
      const { email, push } = r.data.data as { email: { sent: boolean; to?: string; reason?: string }; push: { sent: number; devices: number; reason?: string } };
      const parts = [
        email.sent ? `Test email sent to ${email.to} — check the inbox (and spam folder).` : `Email: ${email.reason}`,
        push.sent ? `Notification sent to ${push.sent} device${push.sent === 1 ? "" : "s"} — it should pop up in a few seconds.` : `Device notification: ${push.reason}`,
      ];
      setMsg({ text: parts.join(" "), ok: email.sent || push.sent > 0 });
      setTick((x) => x + 1);
    } catch (e) { setMsg({ text: errText(e) }); }
    setBusy(false);
  }

  const pushReady = browserReady && !!st?.serverReady;
  return (
    <div style={{ ...S.card, marginBottom: 16 }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: "var(--text-sec, var(--text-secondary))", marginBottom: 10 }}>Where attack alerts reach you</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 14 }}>
        <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
          <Mail size={16} style={{ color: "#0ea5e9", marginTop: 2, flexShrink: 0 }} />
          <div style={{ fontSize: 12.5, color: "var(--text-primary)", lineHeight: 1.5 }}>
            <b>Email</b> to every super admin's login address — subject starts with "Security alert".
            <div style={{ color: "var(--text-ghost)", fontSize: 11.5 }}>
              {st && (st.alerts === "off" ? "Switched off on the server (SECURITY_ALERTS=off)."
                : st.alerts.startsWith("development") ? "Local test copy — alerts are only written to the server log."
                : st.emailReady ? "On." : "Email isn't set up on the server.")}
            </div>
          </div>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
          <Bell size={16} style={{ color: "#a855f7", marginTop: 2, flexShrink: 0 }} />
          <div style={{ fontSize: 12.5, color: "var(--text-primary)", lineHeight: 1.5, flex: 1 }}>
            <b>Notification on this device</b> (phone or computer), even when the website is closed.
            {!pushReady ? (
              <div style={{ color: "var(--text-ghost)", fontSize: 11.5 }}>
                Not set up yet — the website needs its push keys (VAPID) added in Render first.
              </div>
            ) : (
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 6, flexWrap: "wrap" }}>
                {here
                  ? <Badge text="On for this device" color="#10b981" />
                  : <button disabled={busy} onClick={enable} style={S.btn}><Bell size={13} /> {busy ? "Setting up… (can take up to a minute)" : "Alert me on this device"}</button>}
                {st && st.devices > 0 && <span style={{ fontSize: 11.5, color: "var(--text-ghost)" }}>{st.devices} device{st.devices === 1 ? "" : "s"} set up</span>}
              </div>
            )}
          </div>
        </div>
      </div>
      <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <button disabled={busy} onClick={test} style={S.ghost}><ShieldAlert size={13} /> Send test alert</button>
        <span style={{ fontSize: 11.5, color: "var(--text-ghost)" }}>Sends one test email to you{pushReady ? " and a notification to your devices" : ""}. Nobody else gets it.</span>
      </div>
      {msg.text && <div style={{ marginTop: 10 }}><Msg {...msg} /></div>}
    </div>
  );
}

// ── Attacks ──────────────────────────────────────────────────────

function BlockControls({ ip, blockedNow, trusted, onDone, setMsg }: { ip: string; blockedNow: boolean; trusted: boolean; onDone: () => void; setMsg: (m: { text: string; ok?: boolean }) => void }) {
  const [duration, setDuration] = useState("24h");
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, okText: string) => {
    setBusy(true);
    try { await fn(); setMsg({ text: okText, ok: true }); onDone(); } catch (e) { setMsg({ text: errText(e) }); } finally { setBusy(false); }
  };
  if (blockedNow) {
    return <button disabled={busy} onClick={() => run(() => api.post("/super-admin/security/unblock", { ip }), `${ip} unblocked`)} style={S.ghost}><Unlock size={13} /> Unblock</button>;
  }
  return (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
      {!trusted && <>
        <select value={duration} onChange={(e) => setDuration(e.target.value)} style={{ ...S.inp, padding: "5px 8px" }}>
          {DURATIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <button disabled={busy} onClick={() => {
          if (duration === "permanent" && !window.confirm(`Block ${ip} until you unblock it?`)) return;
          run(() => api.post("/super-admin/security/block", { ip, duration }), `${ip} blocked`);
        }} style={S.danger}><Ban size={13} /> Block</button>
      </>}
      {!trusted && <button disabled={busy} title="Never block this address automatically (your office, VAPT testers…)" onClick={() => {
        if (!window.confirm(`Trust ${ip}? It will never be blocked automatically.`)) return;
        run(() => api.post("/super-admin/security/trusted", { ip, label: "Added from an attack" }), `${ip} is now trusted`);
      }} style={S.ghost}><ShieldCheck size={13} /> Trust</button>}
    </div>
  );
}

function AttacksTab({ kinds, tick, onChange }: { kinds: Record<string, KindInfo>; tick: number; onChange: () => void }) {
  const [range, setRange] = useState("7d");
  const [kind, setKind] = useState("");
  const [status, setStatus] = useState("all");
  const [q, setQ] = useState("");
  const qSettled = useDebouncedValue(q);
  const [rows, setRows] = useState<Incident[]>([]);
  const [total, setTotal] = useState(0);
  // Page number belongs to one set of filters — changing a filter starts at page 1 again.
  const sig = `${range}|${kind}|${status}|${qSettled}`;
  const [paging, setPaging] = useState({ sig, page: 1 });
  const page = paging.sig === sig ? paging.page : 1;
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok?: boolean }>({ text: "" });

  useEffect(() => {
    let stale = false;
    (async () => {
      setLoading(true);
      try {
        const r = await api.get("/super-admin/security/incidents", { params: { range, status, page, limit: 50, ...(kind ? { kind } : {}), ...(qSettled.trim() ? { q: qSettled.trim() } : {}) } });
        if (stale) return;
        setRows((prev) => page === 1 ? r.data.data.incidents : [...prev, ...r.data.data.incidents]);
        setTotal(r.data.data.total);
      } catch (e) { if (!stale) setMsg({ text: errText(e) }); } finally { if (!stale) setLoading(false); }
    })();
    return () => { stale = true; };
  }, [range, kind, status, qSettled, page, tick]);

  const review = async (inc: Incident) => {
    try { await api.patch(`/super-admin/security/incidents/${inc.id}/review`, { reviewed: !inc.resolvedAt }); onChange(); } catch (e) { setMsg({ text: errText(e) }); }
  };

  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap", alignItems: "center" }}>
        <div style={{ position: "relative" }}>
          <Search size={13} style={{ position: "absolute", left: 9, top: "50%", transform: "translateY(-50%)", color: "var(--text-ghost)" }} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search address, email, city…" style={{ ...S.inp, paddingLeft: 28, width: 230 }} />
        </div>
        <select value={range} onChange={(e) => setRange(e.target.value)} style={S.inp}>
          <option value="24h">Last 24 hours</option><option value="7d">Last 7 days</option><option value="30d">Last 30 days</option><option value="90d">Last 90 days</option>
        </select>
        <select value={kind} onChange={(e) => setKind(e.target.value)} style={{ ...S.inp, maxWidth: 260 }}>
          <option value="">All types</option>
          {Object.entries(kinds).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} style={S.inp}>
          <option value="all">Reviewed and not</option><option value="open">Not reviewed yet</option><option value="reviewed">Reviewed</option>
        </select>
        <span style={{ fontSize: 12, color: "var(--text-ghost)" }}>{total} attack{total === 1 ? "" : "s"}</span>
      </div>
      <Msg {...msg} />

      {loading && rows.length === 0 ? (
        <div style={{ padding: 50, textAlign: "center", color: "var(--text-ghost)" }}>Loading…</div>
      ) : rows.length === 0 ? (
        <div style={{ padding: 50, textAlign: "center", color: "var(--text-ghost)" }}>
          <CheckCircle size={28} style={{ opacity: 0.4, marginBottom: 8 }} />
          <p style={{ margin: 0 }}>No attacks in this period.</p>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {rows.map((inc) => {
            const where = place(inc.city, inc.country);
            const isOpen = open === inc.id;
            return (
              <div key={inc.id} style={{ ...S.card, opacity: inc.resolvedAt ? 0.75 : 1, borderLeft: `3px solid ${SEVERITY_COLOR[inc.severity] ?? "#94a3b8"}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 4 }}>
                      <span style={{ fontSize: 14, fontWeight: 700, color: "var(--text-primary)" }}>{inc.label}</span>
                      {inc.blockedNow ? <Badge text="Blocked now" color="#ef4444" />
                        : inc.trusted ? <Badge text="Trusted address" color="#10b981" />
                        : inc.autoBlocked ? <Badge text="Was blocked" color="#f97316" />
                        : <Badge text="Not blocked" color="#f59e0b" />}
                      {inc.resolvedAt && <Badge text="Reviewed" color="#64748b" />}
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-sec, var(--text-secondary))", display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                      <Globe size={12} /> <span style={{ ...S.mono, color: "var(--text-primary)" }}>{inc.ip}</span>
                      {where && <span>· {where}</span>}
                      <span>· <b>{inc.count}</b> time{inc.count === 1 ? "" : "s"}</span>
                      <span style={{ color: "var(--text-ghost)" }}>· {fmt(inc.firstSeenAt)} → {fmt(inc.lastSeenAt)}</span>
                    </div>
                    {inc.emails.length > 0 && (
                      <div style={{ marginTop: 6, display: "flex", gap: 4, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 11.5, color: "var(--text-ghost)" }}>Accounts tried:</span>
                        {inc.emails.map((e) => <span key={e} style={{ fontSize: 11.5, padding: "1px 7px", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text-primary)" }}>{e}</span>)}
                      </div>
                    )}
                    {inc.note && <div style={{ marginTop: 6, fontSize: 12, color: "var(--text-ghost)", fontStyle: "italic" }}>{inc.note}</div>}
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-end" }}>
                    <BlockControls ip={inc.ip} blockedNow={inc.blockedNow} trusted={inc.trusted} onDone={onChange} setMsg={setMsg} />
                    <div style={{ display: "flex", gap: 6 }}>
                      <button onClick={() => review(inc)} style={S.ghost}><CheckCircle size={13} /> {inc.resolvedAt ? "Mark not reviewed" : "Mark reviewed"}</button>
                      <button onClick={() => setOpen(isOpen ? null : inc.id)} style={S.ghost}>{isOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />} Details</button>
                    </div>
                  </div>
                </div>
                {isOpen && (
                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--border)", fontSize: 12, color: "var(--text-sec, var(--text-secondary))" }}>
                    <div style={{ marginBottom: 6 }}><b>Device / tool:</b> {inc.userAgent || "unknown"}</div>
                    {inc.forwardedFor && <div style={{ marginBottom: 6 }}><b>Network path:</b> <span style={S.mono}>{inc.forwardedFor}</span></div>}
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>Examples (first {inc.samples?.length ?? 0}):</div>
                    {(inc.samples ?? []).map((s, i) => (
                      <div key={i} style={{ ...S.mono, fontSize: 11.5, padding: "2px 0", wordBreak: "break-all" }}>
                        {fmt(s.at)} · {s.method} {s.path}{s.detail ? ` — ${s.detail}` : ""}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {rows.length < total && (
            <button onClick={() => setPaging({ sig, page: page + 1 })} disabled={loading} style={{ ...S.ghost, alignSelf: "center" }}>{loading ? "Loading…" : "Show more"}</button>
          )}
        </div>
      )}
    </div>
  );
}

// ── Blocked ──────────────────────────────────────────────────────

function BlockedTab({ tick, onChange }: { tick: number; onChange: () => void }) {
  const [show, setShow] = useState<"active" | "all">("active");
  const [rows, setRows] = useState<Blocked[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ text: string; ok?: boolean }>({ text: "" });
  const [ip, setIp] = useState("");
  const [duration, setDuration] = useState("24h");
  const [reason, setReason] = useState("");

  useEffect(() => {
    (async () => {
      setLoading(true);
      try { const r = await api.get("/super-admin/security/blocked", { params: { show } }); setRows(r.data.data); }
      catch (e) { setMsg({ text: errText(e) }); } finally { setLoading(false); }
    })();
  }, [show, tick]);

  const block = async () => {
    if (!ip.trim()) return;
    if (duration === "permanent" && !window.confirm(`Block ${ip.trim()} until you unblock it?`)) return;
    try {
      await api.post("/super-admin/security/block", { ip: ip.trim(), duration, reason: reason.trim() || undefined });
      setMsg({ text: `${ip.trim()} blocked`, ok: true }); setIp(""); setReason(""); onChange();
    } catch (e) { setMsg({ text: errText(e) }); }
  };
  const unblock = async (addr: string) => {
    try { await api.post("/super-admin/security/unblock", { ip: addr }); setMsg({ text: `${addr} unblocked`, ok: true }); onChange(); }
    catch (e) { setMsg({ text: errText(e) }); }
  };

  return (
    <div>
      <div style={{ ...S.card, marginBottom: 12, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-primary)" }}>Block an address:</span>
        <input value={ip} onChange={(e) => setIp(e.target.value)} placeholder="e.g. 45.12.3.4" style={{ ...S.inp, width: 170, ...S.mono }} />
        <select value={duration} onChange={(e) => setDuration(e.target.value)} style={S.inp}>{DURATIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)" style={{ ...S.inp, flex: 1, minWidth: 160 }} />
        <button onClick={block} disabled={!ip.trim()} style={S.danger}><Ban size={13} /> Block</button>
      </div>
      <Msg {...msg} />
      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
        {(["active", "all"] as const).map((v) => (
          <button key={v} onClick={() => setShow(v)} style={{ ...S.ghost, ...(show === v ? { borderColor: "#6366f1", color: "#818cf8" } : {}) }}>{v === "active" ? "Blocked now" : "Last 30 days"}</button>
        ))}
      </div>
      {loading ? <div style={{ padding: 40, textAlign: "center", color: "var(--text-ghost)" }}>Loading…</div>
        : rows.length === 0 ? <div style={{ padding: 40, textAlign: "center", color: "var(--text-ghost)" }}>No blocked addresses.</div>
        : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {rows.map((b) => (
              <div key={b.id} style={{ ...S.card, display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <span style={{ ...S.mono, fontSize: 13.5, fontWeight: 700, color: "var(--text-primary)" }}>{b.ip}</span>
                    {place(b.city, b.country) && <span style={{ fontSize: 12, color: "var(--text-ghost)" }}>{place(b.city, b.country)}</span>}
                    {b.active ? <Badge text="Blocked" color="#ef4444" /> : <Badge text={b.unblockedAt ? "Unblocked" : "Expired"} color="#64748b" />}
                    <Badge text={b.autoBlocked ? "Automatic" : `By hand${b.createdByName ? ` · ${b.createdByName}` : ""}`} color={b.autoBlocked ? "#f97316" : "#6366f1"} />
                    {b.blockCount > 1 && <Badge text={`Blocked ${b.blockCount} times`} color="#a855f7" />}
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--text-sec, var(--text-secondary))", marginTop: 4 }}>{b.reason}</div>
                  <div style={{ fontSize: 11.5, color: "var(--text-ghost)", marginTop: 2 }}>
                    Since {fmt(b.updatedAt)} · {b.blockedUntil ? `until ${fmt(b.blockedUntil)}` : "until unblocked"} · {b.blockedHits} request{b.blockedHits === 1 ? "" : "s"} refused
                    {b.unblockedAt && ` · unblocked ${fmt(b.unblockedAt)}`}
                  </div>
                </div>
                {b.active && <button onClick={() => unblock(b.ip)} style={S.ghost}><Unlock size={13} /> Unblock</button>}
              </div>
            ))}
          </div>
        )}
    </div>
  );
}

// ── Locked accounts ──────────────────────────────────────────────

interface LockedUser {
  id: string; name: string; email: string; failedAttempts: number; lockedUntil: string; organizations: string[];
  lastFailed: { ipAddress: string | null; city: string | null; country: string | null; createdAt: string } | null;
}

function LockedTab({ tick, onChange }: { tick: number; onChange: () => void }) {
  const [rows, setRows] = useState<LockedUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ text: string; ok?: boolean }>({ text: "" });
  useEffect(() => {
    (async () => {
      setLoading(true);
      try { const r = await api.get("/super-admin/security/locked-accounts"); setRows(r.data.data); }
      catch (e) { setMsg({ text: errText(e) }); } finally { setLoading(false); }
    })();
  }, [tick]);
  const unlock = async (u: LockedUser) => {
    if (!window.confirm(`Unlock ${u.email}? Only do this if you know the attempts were the user's own.`)) return;
    try { await api.post(`/super-admin/security/locked-accounts/${u.id}/unlock`); setMsg({ text: `${u.email} unlocked`, ok: true }); onChange(); }
    catch (e) { setMsg({ text: errText(e) }); }
  };
  return (
    <div>
      <p style={{ fontSize: 12.5, color: "var(--text-ghost)", marginTop: 0 }}>
        An account locks itself after 5 wrong passwords (longer each time). Someone guessing a password shows up here.
      </p>
      <Msg {...msg} />
      {loading ? <div style={{ padding: 40, textAlign: "center", color: "var(--text-ghost)" }}>Loading…</div>
        : rows.length === 0 ? <div style={{ padding: 40, textAlign: "center", color: "var(--text-ghost)" }}>No accounts are locked right now.</div>
        : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {rows.map((u) => (
              <div key={u.id} style={{ ...S.card, display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 700, color: "var(--text-primary)" }}>{u.name} <span style={{ fontWeight: 400, color: "var(--text-ghost)" }}>{u.email}</span></div>
                  <div style={{ fontSize: 12, color: "var(--text-sec, var(--text-secondary))", marginTop: 3 }}>
                    {u.organizations.join(", ") || "No organisation"} · {u.failedAttempts} wrong password{u.failedAttempts === 1 ? "" : "s"} · locked until {fmt(u.lockedUntil)}
                  </div>
                  {u.lastFailed && (
                    <div style={{ fontSize: 11.5, color: "var(--text-ghost)", marginTop: 2 }}>
                      Last attempt from <span style={S.mono}>{u.lastFailed.ipAddress || "unknown"}</span>
                      {place(u.lastFailed.city, u.lastFailed.country) && ` (${place(u.lastFailed.city, u.lastFailed.country)})`} · {fmt(u.lastFailed.createdAt)}
                    </div>
                  )}
                </div>
                <button onClick={() => unlock(u)} style={S.ghost}><Unlock size={13} /> Unlock</button>
              </div>
            ))}
          </div>
        )}
    </div>
  );
}

// ── Trusted ──────────────────────────────────────────────────────

function TrustedTab({ tick, onChange }: { tick: number; onChange: () => void }) {
  const [rows, setRows] = useState<{ id: string; ip: string; label: string | null; createdAt: string }[]>([]);
  const [fromEnv, setFromEnv] = useState<string[]>([]);
  const [ip, setIp] = useState("");
  const [label, setLabel] = useState("");
  const [msg, setMsg] = useState<{ text: string; ok?: boolean }>({ text: "" });
  useEffect(() => {
    (async () => {
      try { const r = await api.get("/super-admin/security/trusted"); setRows(r.data.data.trusted); setFromEnv(r.data.data.fromServerSettings); }
      catch (e) { setMsg({ text: errText(e) }); }
    })();
  }, [tick]);
  const add = async () => {
    if (!ip.trim()) return;
    try { await api.post("/super-admin/security/trusted", { ip: ip.trim(), label: label.trim() || undefined }); setIp(""); setLabel(""); setMsg({ text: "Added", ok: true }); onChange(); }
    catch (e) { setMsg({ text: errText(e) }); }
  };
  const remove = async (id: string) => {
    try { await api.delete(`/super-admin/security/trusted/${id}`); onChange(); } catch (e) { setMsg({ text: errText(e) }); }
  };
  return (
    <div>
      <p style={{ fontSize: 12.5, color: "var(--text-ghost)", marginTop: 0, maxWidth: 760 }}>
        These addresses are never blocked automatically — add your office network, or the VAPT testers' addresses while they test.
        Attacks from them are still listed.
      </p>
      <div style={{ ...S.card, marginBottom: 12, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <input value={ip} onChange={(e) => setIp(e.target.value)} placeholder="IP address" style={{ ...S.inp, width: 170, ...S.mono }} />
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label, e.g. Office / VAPT team" style={{ ...S.inp, flex: 1, minWidth: 180 }} />
        <button onClick={add} disabled={!ip.trim()} style={S.btn}><ShieldCheck size={13} /> Trust</button>
      </div>
      <Msg {...msg} />
      {rows.length === 0 && fromEnv.length === 0 && <div style={{ padding: 30, textAlign: "center", color: "var(--text-ghost)" }}>No trusted addresses.</div>}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {rows.map((t) => (
          <div key={t.id} style={{ ...S.card, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
            <div><span style={{ ...S.mono, fontWeight: 700, color: "var(--text-primary)" }}>{t.ip}</span> <span style={{ fontSize: 12, color: "var(--text-ghost)" }}>{t.label || ""} · added {fmt(t.createdAt)}</span></div>
            <button onClick={() => remove(t.id)} style={S.ghost}><Trash2 size={13} /> Remove</button>
          </div>
        ))}
        {fromEnv.map((e) => (
          <div key={e} style={{ ...S.card, fontSize: 12.5 }}><span style={{ ...S.mono, fontWeight: 700, color: "var(--text-primary)" }}>{e}</span> <span style={{ color: "var(--text-ghost)" }}>· set in the server settings (SECURITY_TRUSTED_IPS)</span></div>
        ))}
      </div>
    </div>
  );
}
