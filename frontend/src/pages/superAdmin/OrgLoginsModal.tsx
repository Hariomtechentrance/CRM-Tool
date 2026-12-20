import { useState, useEffect, useCallback } from "react";
import api from "@/lib/api";
import { getApiError } from "@/lib/utils";
import {
  X, RefreshCw, Search, ChevronDown, ChevronUp, Monitor, Smartphone, Tablet, LogOut,
  KeyRound, MapPin, History, ShieldAlert, Lock, Copy, Wand2,
} from "lucide-react";

// Super-admin view of who in an organisation is signed in, on which devices,
// from where (approximate, from the IP address), with each login's history.
// Passwords are never shown — they're stored one-way — only reset.

interface Located { ipAddress: string | null; city: string | null; region: string | null; country: string | null }
interface Device extends Located { id: string; browser: string | null; os: string | null; device: string | null; lastActiveAt: string; createdAt: string }
interface MemberRow {
  userId: string; name: string; email: string; phone: string | null; role: string;
  memberActive: boolean; userActive: boolean; isSuperAdmin: boolean; twoFactorEnabled: boolean;
  joinedAt: string; lastLoginAt: string | null; lockedUntil: string | null;
  devices: Device[]; olderLogins: number; failedLogins7d: number;
  lastActivity: (Located & { at: string }) | null;
}
interface Overview { org: { id: string; name: string }; limit: number; geoAvailable: boolean; members: MemberRow[] }
interface LoginEventRow extends Located {
  id: string; event: string; method: string | null; detail: string | null; sessionId: string | null;
  browser: string | null; os: string | null; device: string | null; createdAt: string;
}
interface SessionRow extends Device { endedAt: string | null; status: "SIGNED_IN" | "SIGNED_OUT" | "EXPIRED" }
interface Place extends Located { actions: number; firstAt: string; lastAt: string }
interface Activity { events: LoginEventRow[]; sessions: SessionRow[]; olderLogins: Array<{ createdAt: string; expiresAt: string }>; places: Place[] }

const ROLE_COLORS: Record<string, { bg: string; color: string }> = {
  OWNER: { bg: "#f59e0b20", color: "#f59e0b" }, ADMIN: { bg: "#6366f120", color: "#818cf8" },
  MANAGER: { bg: "#10b98120", color: "#34d399" }, STAFF: { bg: "#6b728020", color: "#9ca3af" },
  ACCOUNTANT: { bg: "#ec489920", color: "#f472b6" }, VIEWER: { bg: "#44444420", color: "#6b7280" },
};

const EVENT_LABEL: Record<string, { label: string; color: string }> = {
  LOGIN:            { label: "Logged in",                 color: "#10b981" },
  LOGIN_FAILED:     { label: "Login failed",              color: "#ef4444" },
  DEVICE_LIMIT:     { label: "Refused: device limit",     color: "#f59e0b" },
  LOGOUT:           { label: "Logged out",                color: "#9ca3af" },
  SIGNED_OUT:       { label: "Signed out",                color: "#f59e0b" },
  SESSION_REPLAYED: { label: "Signed out: old login reused", color: "#ef4444" },
  PASSWORD_RESET:   { label: "Password changed",          color: "#818cf8" },
};
const METHOD_LABEL: Record<string, string> = {
  password: "Password", "2fa": "Authenticator code", email_otp: "Email code", phone_otp: "Phone OTP",
  phone_2fa: "Phone verification", google: "Google", invite: "Invite sign-up",
};
const SESSION_STATUS: Record<SessionRow["status"], { label: string; color: string }> = {
  SIGNED_IN: { label: "Signed in now", color: "#10b981" },
  SIGNED_OUT: { label: "Signed out", color: "#9ca3af" },
  EXPIRED: { label: "Expired", color: "#6b7280" },
};

function when(v: string | null | undefined): string {
  if (!v) return "—";
  const d = new Date(v);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }), hour: "numeric", minute: "2-digit" });
}

function place(g: Partial<Located> | null | undefined): string {
  if (!g) return "";
  if (g.country === "Local network") return "Local network";
  const parts = [g.city, g.region && g.region !== g.city ? g.region : null, g.country && g.country !== "India" ? g.country : null].filter(Boolean);
  return parts.join(", ");
}

function deviceName(d: { browser: string | null; os: string | null }): string {
  return `${d.browser || "Unknown browser"} on ${d.os || "unknown system"}`;
}

function DeviceIcon({ kind, size = 16 }: { kind: string | null; size?: number }) {
  if (kind === "Phone") return <Smartphone size={size} />;
  if (kind === "Tablet") return <Tablet size={size} />;
  return <Monitor size={size} />;
}

// 14 characters with upper, lower, digit and symbol — passes the password rules.
function generatePassword(): string {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "@#$%&*!?"];
  const all = sets.join("");
  const rnd = (n: number) => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; };
  const chars = sets.map((s) => s[rnd(s.length)]);
  while (chars.length < 14) chars.push(all[rnd(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = rnd(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join("");
}

const S = {
  overlay: { position: "fixed" as const, inset: 0, background: "rgba(0,0,0,0.85)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60, padding: 20 },
  box: { background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 16, width: "100%", maxWidth: 1040, maxHeight: "94vh", display: "flex", flexDirection: "column" as const, boxShadow: "0 32px 80px rgba(0,0,0,0.7)" },
  pill: (color: string) => ({ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 5, background: color + "1f", color, whiteSpace: "nowrap" as const }),
  btn: (color: string) => ({ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, fontWeight: 600, padding: "5px 10px", borderRadius: 6, border: `1px solid ${color}40`, background: color + "14", color, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" as const }),
  sub: { fontSize: 11, color: "var(--text-ghost)" },
  th: { textAlign: "left" as const, padding: "7px 10px", fontSize: 10, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase" as const, letterSpacing: "0.05em", borderBottom: "1px solid var(--border)", whiteSpace: "nowrap" as const },
  td: { padding: "8px 10px", fontSize: 12, color: "var(--text-sec)", borderBottom: "1px solid var(--bg-hover)", verticalAlign: "top" as const },
  input: { background: "var(--bg-hover)", border: "1px solid var(--border-input)", borderRadius: 8, padding: "8px 10px", color: "var(--text-primary)", fontSize: 13, outline: "none", fontFamily: "inherit" },
};

function IpPlace({ g }: { g: Located }) {
  if (!g.ipAddress) return <span style={S.sub}>—</span>;
  const p = place(g);
  return (
    <span>
      <span style={{ fontFamily: "ui-monospace, monospace", fontSize: 11 }}>{g.ipAddress}</span>
      {p && <span style={{ display: "inline-flex", alignItems: "center", gap: 3, marginLeft: 6, color: "var(--text-primary)" }}><MapPin size={11} />{p}</span>}
    </span>
  );
}

export default function OrgLoginsModal({ org, onClose }: { org: { id: string; name: string }; onClose: () => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [search, setSearch] = useState("");
  const [onlySignedIn, setOnlySignedIn] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let alive = true;
    api.get(`/super-admin/organizations/${org.id}/logins`)
      .then((r) => { if (alive) { setData(r.data.data); setErr(""); } })
      .catch((e) => { if (alive) setErr(getApiError(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [org.id, reloadKey]);
  const load = useCallback(() => { setLoading(true); setReloadKey((k) => k + 1); }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const members = (data?.members ?? [])
    .filter((m) => !onlySignedIn || m.devices.length > 0 || m.olderLogins > 0)
    .filter((m) => { const q = search.trim().toLowerCase(); return !q || m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q); })
    .sort((a, b) => (b.devices.length - a.devices.length) || (new Date(lastSeen(b)?.at ?? b.lastLoginAt ?? 0).getTime() - new Date(lastSeen(a)?.at ?? a.lastLoginAt ?? 0).getTime()));
  const totalDevices = (data?.members ?? []).reduce((n, m) => n + m.devices.length, 0);
  const signedInLogins = (data?.members ?? []).filter((m) => m.devices.length > 0).length;

  return (
    <div style={S.overlay} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div style={S.box}>
        {/* Header */}
        <div style={{ padding: "18px 22px 14px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "flex-start", gap: 12 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "var(--text-primary)" }}>Logins &amp; Devices: {org.name}</h3>
            <p style={{ margin: "3px 0 0", ...S.sub, fontSize: 12 }}>
              {data ? <>{signedInLogins} of {data.members.length} logins signed in now · {totalDevices} device{totalDevices !== 1 ? "s" : ""} · limit {data.limit} devices per login</> : "Loading…"}
            </p>
          </div>
          <button onClick={load} title="Refresh" style={S.btn("#818cf8")} disabled={loading}><RefreshCw size={12} /> Refresh</button>
          <button onClick={onClose} title="Close" style={{ background: "none", border: "none", color: "var(--text-ghost)", cursor: "pointer", padding: 2 }}><X size={18} /></button>
        </div>

        {/* Toolbar */}
        <div style={{ padding: "10px 22px", display: "flex", gap: 12, alignItems: "center", borderBottom: "1px solid var(--border)", flexWrap: "wrap" }}>
          <div style={{ position: "relative", flex: "1 1 220px", maxWidth: 320 }}>
            <Search size={13} style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-ghost)" }} />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name or email…" style={{ ...S.input, width: "100%", paddingLeft: 30, boxSizing: "border-box" }} />
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-sec)", cursor: "pointer" }}>
            <input type="checkbox" checked={onlySignedIn} onChange={(e) => setOnlySignedIn(e.target.checked)} /> Only signed-in logins
          </label>
        </div>

        {/* Body */}
        <div style={{ overflowY: "auto", padding: "12px 22px 16px", flex: 1 }}>
          {err && <div style={{ padding: 12, borderRadius: 8, background: "#ef444418", color: "#ef4444", fontSize: 12, marginBottom: 10 }}>{err}</div>}
          {loading && !data ? (
            <div style={{ padding: 40, textAlign: "center", ...S.sub, fontSize: 13 }}>Loading logins…</div>
          ) : members.length === 0 ? (
            <div style={{ padding: 40, textAlign: "center", ...S.sub, fontSize: 13 }}>No logins match.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {members.map((m) => (
                <MemberCard key={m.userId} m={m} orgId={org.id} limit={data!.limit} open={open === m.userId}
                  onToggle={() => setOpen(open === m.userId ? null : m.userId)} onChanged={load} />
              ))}
            </div>
          )}
        </div>

        <div style={{ padding: "10px 22px", borderTop: "1px solid var(--border)", ...S.sub, lineHeight: 1.5 }}>
          Locations are approximate, worked out from the IP address. Office internet usually shows the right city; mobile data often shows a nearby or different city.
          {data && !data.geoAvailable && <strong style={{ color: "#f59e0b" }}> The location database isn't installed on this server, so locations are blank.</strong>}
          {" "}Passwords can't be viewed (they're stored one-way); use <em>Reset password</em> instead. IP Geolocation by <a href="https://db-ip.com" target="_blank" rel="noreferrer" style={{ color: "inherit" }}>DB-IP</a>.
        </div>
      </div>
    </div>
  );
}

// Most recent sign of life: a device renewing its login, or an action in the org.
function lastSeen(m: MemberRow): (Located & { at: string }) | null {
  const cands: Array<Located & { at: string }> = m.devices.map((d) => ({ ...d, at: d.lastActiveAt }));
  if (m.lastActivity) cands.push(m.lastActivity);
  return cands.reduce<(Located & { at: string }) | null>((best, c) => (!best || new Date(c.at) > new Date(best.at) ? c : best), null);
}

function MemberCard({ m, orgId, limit, open, onToggle, onChanged }: {
  m: MemberRow; orgId: string; limit: number; open: boolean; onToggle: () => void; onChanged: () => void;
}) {
  const rs = ROLE_COLORS[m.role] ?? ROLE_COLORS.STAFF;
  const n = m.devices.length;
  const devColor = n === 0 ? "#6b7280" : n >= limit && !m.isSuperAdmin ? "#f59e0b" : "#10b981";
  const active = m.memberActive && m.userActive;
  const last = lastSeen(m);

  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 10, background: open ? "var(--bg-hover)" : "transparent" }}>
      <button onClick={onToggle} style={{ width: "100%", display: "flex", alignItems: "center", gap: 12, padding: "10px 12px", background: "none", border: "none", cursor: "pointer", textAlign: "left", fontFamily: "inherit", flexWrap: "wrap" }}>
        <div style={{ width: 32, height: 32, borderRadius: "50%", background: rs.bg, color: rs.color, display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: 13, flexShrink: 0 }}>
          {m.name.charAt(0).toUpperCase()}
        </div>
        <div style={{ flex: "1 1 200px", minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>{m.name}</span>
            <span style={S.pill(rs.color)}>{m.role}</span>
            {!active && <span style={S.pill("#ef4444")}>Disabled</span>}
            {m.lockedUntil && <span style={S.pill("#ef4444")}><Lock size={9} /> Locked</span>}
            {m.isSuperAdmin && <span style={S.pill("#a78bfa")}>Platform admin</span>}
            {m.failedLogins7d > 0 && <span style={S.pill("#ef4444")} title="Failed or refused logins in the last 7 days"><ShieldAlert size={9} /> {m.failedLogins7d} failed (7d)</span>}
          </div>
          <div style={{ ...S.sub, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.email}{m.phone ? ` · ${m.phone}` : ""}</div>
        </div>
        <div style={{ flex: "0 0 auto", textAlign: "center", minWidth: 92 }}>
          <div style={{ fontSize: 15, fontWeight: 700, color: devColor }}>{n}{m.isSuperAdmin ? "" : ` / ${limit}`}</div>
          <div style={S.sub}>devices now{m.olderLogins > 0 ? ` (+${m.olderLogins} older)` : ""}</div>
        </div>
        <div style={{ flex: "1 1 220px", minWidth: 0, fontSize: 11, color: "var(--text-sec)" }}>
          <div>Last active: <strong style={{ color: "var(--text-primary)", fontWeight: 600 }}>{when(last?.at)}</strong></div>
          {last?.ipAddress && <div style={{ marginTop: 2 }}><IpPlace g={last} /></div>}
          <div style={{ ...S.sub, marginTop: 2 }}>Last login: {when(m.lastLoginAt)}</div>
        </div>
        {open ? <ChevronUp size={16} color="var(--text-ghost)" /> : <ChevronDown size={16} color="var(--text-ghost)" />}
      </button>
      {open && <MemberDetail m={m} orgId={orgId} onChanged={onChanged} />}
    </div>
  );
}

function MemberDetail({ m, orgId, onChanged }: { m: MemberRow; orgId: string; onChanged: () => void }) {
  const [act, setAct] = useState<Activity | null>(null);
  const [tab, setTab] = useState<"history" | "devices" | "places">("history");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [showReset, setShowReset] = useState(false);

  const [actKey, setActKey] = useState(0);
  useEffect(() => {
    let alive = true;
    api.get(`/super-admin/users/${m.userId}/login-activity?orgId=${orgId}`)
      .then((r) => { if (alive) setAct(r.data.data); })
      .catch((e) => { if (alive) setMsg({ ok: false, text: getApiError(e) }); });
    return () => { alive = false; };
  }, [m.userId, orgId, actKey]);
  const loadActivity = useCallback(() => setActKey((k) => k + 1), []);

  const signOut = async (d: Device) => {
    if (!window.confirm(`Sign ${m.name} out of ${deviceName(d)}${place(d) ? ` (${place(d)})` : ""}?`)) return;
    setBusy(d.id); setMsg(null);
    try {
      await api.delete(`/super-admin/users/${m.userId}/sessions/${d.id}`);
      setMsg({ ok: true, text: `Signed out of ${deviceName(d)}.` });
      onChanged(); loadActivity();
    } catch (e) { setMsg({ ok: false, text: getApiError(e) }); }
    setBusy(null);
  };
  const signOutAll = async () => {
    if (!window.confirm(`Sign ${m.name} out of every device? They'll need to log in again.`)) return;
    setBusy("all"); setMsg(null);
    try {
      const r = await api.delete(`/super-admin/users/${m.userId}/sessions`);
      setMsg({ ok: true, text: `Signed out of ${r.data.data?.signedOut ?? 0} device(s).` });
      onChanged(); loadActivity();
    } catch (e) { setMsg({ ok: false, text: getApiError(e) }); }
    setBusy(null);
  };

  const tabs: Array<[typeof tab, string, number | undefined]> = [
    ["history", "Login history", act?.events.length],
    ["devices", "Devices used", act?.sessions.length],
    ["places", "Worked from (30 days)", act?.places.length],
  ];

  return (
    <div style={{ padding: "4px 14px 14px", borderTop: "1px solid var(--border)" }}>
      {/* Signed in now */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "12px 0 8px", flexWrap: "wrap" }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", letterSpacing: "0.06em" }}>Signed in now</span>
        <span style={{ flex: 1 }} />
        {(m.devices.length > 0 || m.olderLogins > 0) && (
          <button onClick={signOutAll} disabled={busy !== null} style={S.btn("#ef4444")}><LogOut size={12} /> {busy === "all" ? "Signing out…" : "Sign out all devices"}</button>
        )}
        {!m.isSuperAdmin && (
          <button onClick={() => setShowReset((v) => !v)} style={S.btn("#818cf8")}><KeyRound size={12} /> Reset password</button>
        )}
      </div>
      {msg && <div style={{ fontSize: 12, padding: "7px 10px", borderRadius: 7, marginBottom: 8, background: msg.ok ? "#10b98118" : "#ef444418", color: msg.ok ? "#10b981" : "#ef4444" }}>{msg.text}</div>}
      {showReset && <ResetPassword m={m} onDone={(text) => { setMsg({ ok: true, text }); onChanged(); loadActivity(); }} />}

      {m.devices.length === 0 ? (
        <div style={{ ...S.sub, fontSize: 12, padding: "6px 0" }}>Not signed in on any device.</div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(290px, 1fr))", gap: 8 }}>
          {m.devices.map((d) => (
            <div key={d.id} style={{ border: "1px solid var(--border)", borderRadius: 9, padding: "10px 12px", background: "var(--bg-card)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ color: "#818cf8" }}><DeviceIcon kind={d.device} /></span>
                <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)", flex: 1 }}>{deviceName(d)}</span>
                <button onClick={() => signOut(d)} disabled={busy !== null} style={S.btn("#ef4444")}><LogOut size={11} /> {busy === d.id ? "…" : "Sign out"}</button>
              </div>
              <div style={{ fontSize: 12, marginTop: 6 }}><IpPlace g={d} /></div>
              <div style={{ ...S.sub, marginTop: 4 }}>Signed in {when(d.createdAt)} · last used {when(d.lastActiveAt)}</div>
            </div>
          ))}
        </div>
      )}
      {m.olderLogins > 0 && (
        <div style={{ ...S.sub, marginTop: 6 }}>
          + {m.olderLogins} older login{m.olderLogins > 1 ? "s" : ""} from before device tracking. {m.olderLogins > 1 ? "They show" : "It shows"} up here with device and location the next time that device connects. "Sign out all devices" ends {m.olderLogins > 1 ? "them" : "it"} too.
        </div>
      )}

      {/* Tabs */}
      <div style={{ display: "flex", gap: 4, margin: "14px 0 8px", borderBottom: "1px solid var(--border)" }}>
        {tabs.map(([k, label, count]) => (
          <button key={k} onClick={() => setTab(k)} style={{ background: "none", border: "none", borderBottom: `2px solid ${tab === k ? "#818cf8" : "transparent"}`, color: tab === k ? "var(--text-primary)" : "var(--text-ghost)", padding: "6px 10px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", display: "flex", alignItems: "center", gap: 5 }}>
            {k === "history" ? <History size={12} /> : k === "devices" ? <Monitor size={12} /> : <MapPin size={12} />}
            {label}{count !== undefined ? ` (${count})` : ""}
          </button>
        ))}
      </div>

      {!act ? (
        <div style={{ ...S.sub, padding: 12 }}>Loading…</div>
      ) : tab === "history" ? (
        act.events.length === 0 ? (
          <div style={{ ...S.sub, fontSize: 12, padding: "6px 0" }}>No login history recorded yet. It starts with the next login after this update; earlier logins are under "Devices used".</div>
        ) : (
          <div className="overflow-x-auto">
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>{["When", "What", "How", "Device", "IP · location"].map((h) => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
              <tbody>
                {act.events.map((e) => {
                  const lab = EVENT_LABEL[e.event] ?? { label: e.event, color: "#9ca3af" };
                  return (
                    <tr key={e.id}>
                      <td style={{ ...S.td, whiteSpace: "nowrap" }}>{when(e.createdAt)}</td>
                      <td style={S.td}><span style={S.pill(lab.color)}>{lab.label}</span>{e.detail && <div style={{ ...S.sub, marginTop: 3 }}>{e.detail}</div>}</td>
                      <td style={{ ...S.td, whiteSpace: "nowrap" }}>{e.method ? METHOD_LABEL[e.method] ?? e.method : "—"}</td>
                      <td style={{ ...S.td, whiteSpace: "nowrap" }}>{e.browser || e.os ? <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><DeviceIcon kind={e.device} size={12} />{deviceName(e)}</span> : "—"}</td>
                      <td style={S.td}><IpPlace g={e} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : tab === "devices" ? (
        act.sessions.length === 0 ? (
          <div style={{ ...S.sub, fontSize: 12, padding: "6px 0" }}>No devices recorded.</div>
        ) : (
          <div className="overflow-x-auto">
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>{["Signed in", "Device", "IP · location", "Last used", "Status"].map((h) => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
              <tbody>
                {act.sessions.map((s) => (
                  <tr key={s.id}>
                    <td style={{ ...S.td, whiteSpace: "nowrap" }}>{when(s.createdAt)}</td>
                    <td style={{ ...S.td, whiteSpace: "nowrap" }}><span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><DeviceIcon kind={s.device} size={12} />{deviceName(s)}</span></td>
                    <td style={S.td}><IpPlace g={s} /></td>
                    <td style={{ ...S.td, whiteSpace: "nowrap" }}>{when(s.lastActiveAt)}</td>
                    <td style={S.td}><span style={S.pill(SESSION_STATUS[s.status].color)}>{SESSION_STATUS[s.status].label}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div style={{ ...S.sub, marginTop: 6 }}>Last 40 sign-ins. "Last used" for sign-ins before this update is the sign-in time (the old version didn't track it).</div>
          </div>
        )
      ) : act.places.length === 0 ? (
        <div style={{ ...S.sub, fontSize: 12, padding: "6px 0" }}>No recorded work in this organisation in the last 30 days.</div>
      ) : (
        <div className="overflow-x-auto">
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>{["IP · location", "Actions", "First seen", "Last seen"].map((h) => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
            <tbody>
              {act.places.map((p) => (
                <tr key={p.ipAddress ?? "none"}>
                  <td style={S.td}><IpPlace g={p} /></td>
                  <td style={S.td}>{p.actions}</td>
                  <td style={{ ...S.td, whiteSpace: "nowrap" }}>{when(p.firstAt)}</td>
                  <td style={{ ...S.td, whiteSpace: "nowrap" }}>{when(p.lastAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ ...S.sub, marginTop: 6 }}>From the activity log (leads added, follow-ups logged, etc.) in this organisation.</div>
        </div>
      )}
    </div>
  );
}

function ResetPassword({ m, onDone }: { m: MemberRow; onDone: (text: string) => void }) {
  const [pw, setPw] = useState("");
  const [signOutAll, setSignOutAll] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  const save = async () => {
    setSaving(true); setErr("");
    try {
      await api.post(`/super-admin/users/${m.userId}/reset-password`, { password: pw, signOutAll });
      setSaved(true);
      onDone(`Password for ${m.name} changed${signOutAll ? " and all their devices signed out" : ""}. Share the new password with them privately.`);
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(pw); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard blocked */ }
  };

  return (
    <div style={{ border: "1px solid #6366f140", background: "#6366f10d", borderRadius: 9, padding: 12, marginBottom: 10 }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-primary)", marginBottom: 6 }}>New password for {m.name} ({m.email})</div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <input value={pw} onChange={(e) => { setPw(e.target.value); setSaved(false); }} placeholder="Type or generate a password" spellCheck={false} autoComplete="off"
          style={{ ...S.input, flex: "1 1 220px", fontFamily: "ui-monospace, monospace" }} />
        <button type="button" onClick={() => { setPw(generatePassword()); setSaved(false); }} style={S.btn("#818cf8")}><Wand2 size={12} /> Generate</button>
        <button type="button" onClick={copy} disabled={!pw} style={S.btn("#9ca3af")}><Copy size={12} /> {copied ? "Copied" : "Copy"}</button>
        <button type="button" onClick={save} disabled={!pw || saving || saved} style={{ ...S.btn("#10b981"), opacity: !pw || saved ? 0.6 : 1 }}>{saving ? "Saving…" : saved ? "Saved" : "Set password"}</button>
      </div>
      <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-sec)", marginTop: 8, cursor: "pointer" }}>
        <input type="checkbox" checked={signOutAll} onChange={(e) => setSignOutAll(e.target.checked)} /> Also sign them out of every device (recommended)
      </label>
      <div style={{ ...S.sub, marginTop: 6 }}>At least 8 characters with a capital letter, a number and a symbol. Copy it before closing: it can't be shown again.</div>
      {err && <div style={{ fontSize: 12, color: "#ef4444", marginTop: 6 }}>{err}</div>}
    </div>
  );
}
