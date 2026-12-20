import { useState, useEffect } from "react";
import api from "@/lib/api";
import { getApiError } from "@/lib/utils";
import { ALL_MODULES, getDefaultModules, BUSINESS_TYPES } from "@/lib/modules";
import { X, Building2, Wand2, Copy, CheckCircle } from "lucide-react";

// Super admin only: a new organisation, the modules it may use, and its ONE
// admin (owner) login. Every other login is added later by that admin from
// their own Admin panel, where they also choose each person's modules.

function generatePassword(): string {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "@#$%&*!?"];
  const all = sets.join("");
  const rnd = (n: number) => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; };
  const chars = sets.map((s) => s[rnd(s.length)]);
  while (chars.length < 12) chars.push(all[rnd(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = rnd(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join("");
}

function passwordProblem(p: string): string | null {
  if (p.length < 8) return "at least 8 characters";
  if (!/[A-Z]/.test(p)) return "a capital letter";
  if (!/[0-9]/.test(p)) return "a number";
  if (!/[^A-Za-z0-9]/.test(p)) return "a symbol";
  return null;
}

const S = {
  overlay: { position: "fixed" as const, inset: 0, background: "rgba(0,0,0,0.85)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60, padding: 20 },
  box: { background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 16, width: "100%", maxWidth: 760, maxHeight: "94vh", overflowY: "auto" as const, boxShadow: "0 32px 80px rgba(0,0,0,0.7)" },
  label: { display: "block", fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase" as const, letterSpacing: "0.05em", marginBottom: 5 },
  input: { width: "100%", background: "var(--bg-hover)", border: "1px solid var(--border-input)", borderRadius: 8, padding: "9px 12px", color: "var(--text-primary)", fontSize: 13, outline: "none", boxSizing: "border-box" as const, fontFamily: "inherit" },
  section: { fontSize: 12, fontWeight: 700, color: "var(--text-primary)", margin: "0 0 10px", display: "flex", alignItems: "center", gap: 8 },
  hint: { fontSize: 11, color: "var(--text-ghost)", marginTop: 4, lineHeight: 1.5 },
  small: (color: string) => ({ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, fontWeight: 600, padding: "5px 10px", borderRadius: 6, border: `1px solid ${color}40`, background: color + "14", color, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" as const }),
  primary: { padding: "10px 22px", borderRadius: 8, border: "none", background: "linear-gradient(135deg,#6366f1,#8b5cf6)", color: "white", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" },
};

interface Created { orgName: string; orgSlug: string; email: string; password: string; emailed: boolean }

export default function CreateOrgModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [orgName, setOrgName] = useState("");
  const [businessType, setBusinessType] = useState("OTHER");
  const [modules, setModules] = useState<string[]>(() => getDefaultModules("OTHER"));
  const [adminName, setAdminName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [sendEmail, setSendEmail] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState<Created | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const pickType = (t: string) => { setBusinessType(t); setModules(getDefaultModules(t)); };
  const toggle = (k: string) => setModules((m) => (m.includes(k) ? m.filter((x) => x !== k) : [...m, k]));

  const submit = async () => {
    setErr("");
    if (orgName.trim().length < 2) { setErr("Enter the organisation's name."); return; }
    if (modules.length === 0) { setErr("Pick at least one module for this organisation."); return; }
    if (adminName.trim().length < 2) { setErr("Enter the admin's name."); return; }
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) { setErr("Enter a valid email for the admin login."); return; }
    const weak = password ? passwordProblem(password) : null;
    if (weak) { setErr(`The password needs ${weak}. Or leave it blank to generate one.`); return; }
    setSaving(true);
    try {
      const r = await api.post("/super-admin/users", {
        name: adminName.trim(),
        email: email.trim().toLowerCase(),
        password: password || undefined,
        isSuperAdmin: false,
        sendWelcomeEmail: sendEmail,
        organization: { name: orgName.trim(), businessType, enabledModules: modules },
      });
      const d = r.data.data;
      setDone({ orgName: d.organization?.name ?? orgName.trim(), orgSlug: d.organization?.slug ?? "", email: d.user.email, password: d.temporaryPassword, emailed: sendEmail });
      onCreated();
    } catch (e) { setErr(getApiError(e)); }
    setSaving(false);
  };

  const copy = async () => {
    if (!done) return;
    try {
      await navigator.clipboard.writeText(`Organisation: ${done.orgName}\nLogin: ${window.location.origin}/login\nEmail: ${done.email}\nPassword: ${done.password}`);
      setCopied(true); setTimeout(() => setCopied(false), 1800);
    } catch { /* clipboard blocked */ }
  };

  return (
    <div style={S.overlay} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div style={S.box}>
        <div style={{ padding: "18px 24px 14px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10, position: "sticky", top: 0, background: "var(--bg-card)", zIndex: 1 }}>
          <Building2 size={18} color="#818cf8" />
          <div style={{ flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "var(--text-primary)" }}>{done ? "Organisation created" : "Create organisation"}</h3>
            {!done && <p style={{ margin: "2px 0 0", fontSize: 12, color: "var(--text-ghost)" }}>The organisation, the modules it can use, and its admin login. The admin adds everyone else.</p>}
          </div>
          <button onClick={onClose} title="Close" style={{ background: "none", border: "none", color: "var(--text-ghost)", cursor: "pointer", padding: 4 }}><X size={18} /></button>
        </div>

        {done ? (
          <div style={{ padding: "20px 24px 24px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, color: "#10b981", fontWeight: 600, fontSize: 14, marginBottom: 14 }}>
              <CheckCircle size={18} /> {done.orgName} is ready.
            </div>
            <div style={{ background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 10, padding: 14, display: "grid", gridTemplateColumns: "auto 1fr", gap: "8px 16px", fontSize: 13 }}>
              <span style={{ color: "var(--text-ghost)" }}>Admin login</span><strong style={{ color: "var(--text-primary)" }}>{done.email}</strong>
              <span style={{ color: "var(--text-ghost)" }}>Password</span><strong style={{ color: "var(--text-primary)", fontFamily: "ui-monospace, monospace" }}>{done.password}</strong>
              <span style={{ color: "var(--text-ghost)" }}>Login page</span><span style={{ color: "var(--text-primary)" }}>{window.location.origin}/login</span>
            </div>
            <p style={{ ...S.hint, fontSize: 12 }}>
              {done.emailed ? "The login details were also emailed to the admin. " : ""}The password is shown only this once: copy it and share it with the admin privately.
            </p>
            <div style={{ fontSize: 12, color: "var(--text-sec)", lineHeight: 1.7, margin: "14px 0 18px", padding: "10px 14px", borderRadius: 8, background: "#6366f10d", border: "1px solid #6366f130" }}>
              <strong style={{ color: "var(--text-primary)" }}>What the admin does next</strong><br />
              1. Logs in and opens <strong>Admin Panel → Team &amp; Invites</strong> to add their staff. Each person gets their own login, and the admin picks their modules.<br />
              2. Can change anyone's modules later in <strong>Admin Panel → Module Access</strong>, choosing only from the modules you enabled.<br />
              3. Needs a module you didn't enable? They request it in <strong>Admin Panel → Org Modules</strong> and you approve it under Module Requests.
            </div>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button onClick={copy} style={{ ...S.small("#9ca3af"), padding: "9px 16px", fontSize: 13 }}>{copied ? <CheckCircle size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy login details"}</button>
              <button onClick={onClose} style={S.primary}>Done</button>
            </div>
          </div>
        ) : (
          <div style={{ padding: "18px 24px 22px", display: "flex", flexDirection: "column", gap: 20 }}>
            {err && <div style={{ padding: "8px 12px", background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.22)", borderRadius: 8, fontSize: 12, color: "#ef4444" }}>{err}</div>}

            {/* 1. Organisation */}
            <div>
              <div style={S.section}><span style={{ color: "#818cf8" }}>1</span> Organisation</div>
              <div className="grid-r2" style={{ gap: 12 }}>
                <div>
                  <label style={S.label}>Name *</label>
                  <input style={S.input} value={orgName} onChange={(e) => setOrgName(e.target.value)} placeholder="e.g. Shreya Cars" autoFocus />
                </div>
                <div>
                  <label style={S.label}>Business type</label>
                  <select style={{ ...S.input, colorScheme: "dark" }} value={businessType} onChange={(e) => pickType(e.target.value)}>
                    {BUSINESS_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                  </select>
                </div>
              </div>
              <p style={S.hint}>Contact, address and tax details are filled in by the organisation's admin in their own settings.</p>
            </div>

            {/* 2. Modules */}
            <div>
              <div style={S.section}>
                <span style={{ color: "#818cf8" }}>2</span> Modules this organisation can use
                <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 5, background: "#6366f120", color: "#818cf8" }}>{modules.length} / {ALL_MODULES.length}</span>
                <span style={{ flex: 1 }} />
                <button type="button" onClick={() => setModules(ALL_MODULES.map((m) => m.key))} style={S.small("#10b981")}>All</button>
                <button type="button" onClick={() => setModules([])} style={S.small("#ef4444")}>None</button>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 230px), 1fr))", gap: 6, maxHeight: 280, overflowY: "auto", overflowX: "hidden", paddingRight: 4 }}>
                {ALL_MODULES.map((m) => {
                  const on = modules.includes(m.key);
                  return (
                    <button type="button" key={m.key} onClick={() => toggle(m.key)} style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, padding: "8px 11px", borderRadius: 8, cursor: "pointer", textAlign: "left", fontFamily: "inherit", border: `1px solid ${on ? "#6366f140" : "var(--border)"}`, background: on ? "#6366f112" : "var(--bg-hover)" }}>
                      <span style={{ width: 8, height: 8, borderRadius: "50%", background: on ? "#6366f1" : "#44445a", flexShrink: 0 }} />
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: "block", fontSize: 12, fontWeight: 600, color: on ? "var(--text-primary)" : "var(--text-ghost)" }}>{m.label}</span>
                        <span style={{ display: "block", fontSize: 10, color: "var(--text-ghost)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.description}</span>
                      </span>
                      <span style={{ fontSize: 10, fontWeight: 700, color: on ? "#10b981" : "var(--text-ghost)" }}>{on ? "ON" : "OFF"}</span>
                    </button>
                  );
                })}
              </div>
              <p style={S.hint}>Pre-selected for the business type. The admin can only give their team modules from this list.</p>
            </div>

            {/* 3. Admin login */}
            <div>
              <div style={S.section}><span style={{ color: "#818cf8" }}>3</span> Admin login (owner of this organisation)</div>
              <div className="grid-r2" style={{ gap: 12 }}>
                <div>
                  <label style={S.label}>Admin name *</label>
                  <input style={S.input} value={adminName} onChange={(e) => setAdminName(e.target.value)} placeholder="Full name" />
                </div>
                <div>
                  <label style={S.label}>Admin email (login) *</label>
                  <input style={S.input} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="admin@company.com" />
                </div>
              </div>
              <div style={{ marginTop: 12 }}>
                <label style={S.label}>Password</label>
                <div style={{ display: "flex", gap: 6 }}>
                  <input style={{ ...S.input, fontFamily: "ui-monospace, monospace" }} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Leave blank to generate one" spellCheck={false} autoComplete="off" />
                  <button type="button" onClick={() => setPassword(generatePassword())} style={S.small("#818cf8")}><Wand2 size={12} /> Generate</button>
                </div>
                <p style={S.hint}>At least 8 characters with a capital letter, a number and a symbol. It's shown once after creating.</p>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text-sec)", marginTop: 10, cursor: "pointer" }}>
                <input type="checkbox" checked={sendEmail} onChange={(e) => setSendEmail(e.target.checked)} /> Also email the login details to the admin
              </label>
            </div>

            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", alignItems: "center" }}>
              <button onClick={onClose} style={{ ...S.primary, background: "var(--bg-hover)", color: "var(--text-sec)" }}>Cancel</button>
              <button onClick={submit} disabled={saving} style={{ ...S.primary, opacity: saving ? 0.7 : 1 }}>{saving ? "Creating…" : "Create organisation"}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
