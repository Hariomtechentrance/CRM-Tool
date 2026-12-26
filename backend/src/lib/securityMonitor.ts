import type { Request } from "express";
import { prisma } from "./prisma";
import { lookupIp, normalizeIp } from "./geoip";
import { clientIp } from "./deviceSessions";
import { cachedLoad } from "./cache";
import { sendEmail, esc } from "../utils/email";
import { sendPushToUserAnyOrg } from "./webPush";

/**
 * Attack monitor — what the super-admin "Security" page shows.
 *
 * Suspicious things (wrong passwords, rate-limit hits, scans for /.env,
 * script injection, ...) are counted per source address in memory. Past a
 * small threshold they're saved as a SecurityIncident; past a bigger one
 * the address is blocked (BlockedIp) and the super admins get an email and
 * a push notification.
 *
 * The address is the first X-Forwarded-For hop — the same one the rest of
 * the app (rate limits, login history) uses, because the website reaches
 * this server through Render's /api proxy. That hop can be forged, so an
 * address is NEVER blocked automatically when real users have signed in
 * from it in the last 30 days (or it's trusted / a private network): the
 * super admin is alerted instead and can block it by hand. Someone forging
 * a customer's office address can't get that office locked out.
 *
 * Single instance today (WEB_CONCURRENCY=1). With several instances the
 * counters are per instance; blocks are shared through the table.
 */

export type IncidentKind =
  | "LOGIN_ATTACK" | "FLOOD" | "SCAN" | "INJECTION"
  | "FORGED_REQUEST" | "ACCESS_PROBING" | "STOLEN_SESSION";

type Severity = "LOW" | "MEDIUM" | "HIGH";

interface Rule {
  /** Plain words, shown on the Security page and in alerts. */
  label: string;
  windowMs: number;
  /** Events in the window before an incident is saved. */
  recordAt: number;
  /** Events in the window that block the address (null = never automatic). */
  blockAt: number | null;
  /** LOGIN_ATTACK: different accounts tried in the window that also block. */
  accountsBlockAt?: number;
  /** Kinds that never block: alert the super admins at this many. */
  alertAt?: number;
  severity: Severity;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const RULES: Record<IncidentKind, Rule> = {
  // Real users: at most 2 wrong passwords an hour from one address in prod
  // data (Dec 2026); an account locks itself after 5.
  LOGIN_ATTACK:   { label: "Forced login attempts",                          windowMs: 15 * MIN, recordAt: 5,  blockAt: 10, accountsBlockAt: 5, severity: "HIGH" },
  FLOOD:          { label: "Flooding the server with requests",              windowMs: 10 * MIN, recordAt: 10, blockAt: 30, severity: "HIGH" },
  SCAN:           { label: "Scanning for weak spots",                        windowMs: 10 * MIN, recordAt: 1,  blockAt: 3,  severity: "HIGH" },
  INJECTION:      { label: "Hacking attempt (code / SQL injection)",         windowMs: 10 * MIN, recordAt: 2,  blockAt: 5,  severity: "HIGH" },
  FORGED_REQUEST: { label: "Requests sent from another website",             windowMs: 10 * MIN, recordAt: 5,  blockAt: 20, severity: "MEDIUM" },
  // Signed-in users; pages that poll can legitimately hit a few 403s.
  ACCESS_PROBING: { label: "Repeatedly opening data they aren't allowed to", windowMs: 10 * MIN, recordAt: 60, blockAt: null, alertAt: 120, severity: "MEDIUM" },
  STOLEN_SESSION: { label: "Old copy of a login used again (possible stolen session)", windowMs: HOUR, recordAt: 1, blockAt: null, severity: "MEDIUM" },
};

/** Automatic block length by how many times the address was blocked in the last 30 days. */
export const BLOCK_STEPS_MS = [1 * HOUR, 24 * HOUR, 7 * DAY];
const IDLE_MS = 30 * MIN;           // incident closes after this long quiet
const KNOWN_GOOD_DAYS = 30;
const FLUSH_MS = 5_000;
const REFRESH_MS = 60_000;
const MAX_COUNTERS = 20_000;
const MAX_CREATES_PER_10_MIN = 120; // beyond this, many-address attacks are summarised
const MAX_ALERTS_PER_HOUR = 30;

let clock = () => Date.now();

// ── Address helpers ─────────────────────────────────────────────

function expandIpv6(ip: string): string[] | null {
  const v = ip.split("%")[0];
  if (!/^[0-9a-f:.]+$/i.test(v)) return null;
  const [head, tail] = v.split("::");
  if (v.split("::").length > 2) return null;
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail !== "" ? tail.split(":") : [];
  const fill = tail !== undefined ? 8 - h.length - t.length : 0;
  if (fill < 0) return null;
  const groups = [...h, ...Array(fill).fill("0"), ...t];
  return groups.length === 8 ? groups.map((g) => (g || "0").toLowerCase().replace(/^0+(?=.)/, "")) : null;
}

/** IPv4 as-is; IPv6 collapsed to its /64 (one home/office line). "" if not an address. */
export function ipKey(raw: string | null | undefined): string {
  const ip = normalizeIp(raw);
  if (!ip || ip === "unknown") return "";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
  if (ip.includes(":")) {
    const g = expandIpv6(ip);
    return g ? `${g.slice(0, 4).join(":")}::/64` : "";
  }
  return "";
}

/** Loopback / private / link-local / carrier NAT — internal hops, never blocked. */
export function isPrivateKey(key: string): boolean {
  if (!key) return true;
  const m = key.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  const first = key.split(":")[0].padStart(4, "0").toLowerCase();
  return key.startsWith("0:0:0:0::") || first.startsWith("fc") || first.startsWith("fd") || /^fe[89ab]/.test(first);
}

// Query values that may carry secrets — masked before anything is stored.
const SECRET_PARAM = /^(token|code|password|pass|pwd|otp|key|secret|state|access_token|refresh_token|signature|sig)$/i;
function cleanUrl(url: string): string {
  const [path, query] = url.split("?");
  if (!query) return path.slice(0, 300);
  const q = query.split("&").map((kv) => {
    const [k, ...rest] = kv.split("=");
    return SECRET_PARAM.test(decodeSafe(k)) && rest.length ? `${k}=***` : kv;
  }).join("&");
  return `${path}?${q}`.slice(0, 300);
}
function decodeSafe(s: string): string { try { return decodeURIComponent(s); } catch { return s; } }

interface Source { raw: string; key: string; ua: string; xff: string; method: string; url: string }
function sourceOf(req: Request): Source {
  const raw = clientIp(req);
  return {
    raw,
    key: ipKey(raw),
    ua: String(req.headers["user-agent"] ?? "").slice(0, 300),
    xff: String(req.headers["x-forwarded-for"] ?? "").slice(0, 300),
    method: req.method,
    url: cleanUrl(req.originalUrl || req.url || ""),
  };
}

// ── Detectors (pure) ────────────────────────────────────────────

const SCAN_PATTERNS: [RegExp, string][] = [
  [/(^|\/)\.(env|git|svn|hg|aws|ssh|htaccess|htpasswd|ds_store|npmrc|dockerenv)(\/|$|\.|\?)/, "looking for secret files"],
  [/\/wp-(admin|login|content|includes|config)|xmlrpc\.php|wlwmanifest/, "WordPress attack paths"],
  [/phpmyadmin|\/pma\/|\/adminer|\/myadmin/, "database admin tools"],
  [/\.(php\d?|asp|aspx|jsp|cgi|pl)(\/|$|\?)/, "server scripts that don't exist here"],
  [/\/[^/?]+\.(sql|bak|old|swp|tgz|tar|rar|7z)(\?|$)/, "backup / database dump files"],
  [/cgi-bin|\/actuator|server-status|\/etc\/passwd|\/proc\/self|win\.ini|boot\.ini/, "system files"],
  [/\.\.[/\\]|%2e%2e|%252e/, "path traversal (../)"],
  [/\/vendor\/phpunit|\/solr\/admin|jmx-console|\/manager\/html|\/hnap1|\/boaform|setup\.cgi/, "known exploit paths"],
];

/** What a request looks for if it's a vulnerability scan, else null. */
export function scanSignature(url: string): string | null {
  const u = url.toLowerCase();
  for (const [re, label] of SCAN_PATTERNS) if (re.test(u)) return label;
  return null;
}

// Only patterns the input sanitizer strips anyway (sanitize.ts), so no
// working feature sends them — plain notes like "onboarding = done" or
// "{{name}}" templates don't count.
const XSS = /<\s*script\b|<\s*\/\s*script\s*>|javascript\s*:\s*\S|<[^>]{0,200}\bon[a-z]{3,20}\s*=|<\s*(iframe|object|embed|svg|base|applet|math)\b/i;
const TEMPLATE = /\$\{\s*jndi\s*:|\{\{\s*\d+\s*\*\s*\d+\s*\}\}|\$\{\s*\d+\s*\*\s*\d+\s*\}|\{\{\s*(config|self|request|constructor)\b|\{\{\s*['"]{2}\s*\.__class__/i;
// SQL only checked in the URL and login fields, never in free-text notes.
const SQLI = /\bunion\b[\s\S]{0,30}\bselect\b|\binformation_schema\b|\bpg_sleep\s*\(|\bsleep\s*\(\s*\d+\s*\)|\bbenchmark\s*\(|\bwaitfor\s+delay\b|;\s*(drop|truncate|alter)\s+table\b|'\s*(or|and)\s+'?\w+'?\s*=\s*'?\w+|'\s*--|\bor\s+1\s*=\s*1\b/i;
const MONGO_OPS = /^\$(ne|eq|gt|gte|lt|lte|in|nin|regex|where|exists|expr|or|and|not|elemMatch)$/;
const PROTO = /^(__proto__|prototype)$/;
const LOGIN_FIELDS = new Set(["email", "username", "phone", "identifier", "login"]);
const SECRET_FIELDS = new Set(["password", "confirmpassword", "currentpassword", "newpassword", "oldpassword", "secret", "token", "otp", "totp"]);

/** What injection a request carries, else null. Body only for JSON / form bodies. */
export function injectionSignature(url: string, body: unknown): string | null {
  const u = decodeSafe(url);
  const query = u.includes("?") ? u.slice(u.indexOf("?")) : "";
  if (XSS.test(u)) return "script in the address";
  if (TEMPLATE.test(u)) return "template injection in the address";
  if (query && SQLI.test(query)) return "SQL injection in the address";
  let budget = 2000;
  let found: string | null = null;
  const walk = (v: unknown, key: string, depth: number): void => {
    if (found || budget-- <= 0 || depth > 8) return;
    if (typeof v === "string") {
      if (SECRET_FIELDS.has(key)) return;
      const s = v.length > 20_000 ? v.slice(0, 20_000) : v;
      if (XSS.test(s)) found = `script in "${key}"`;
      else if (TEMPLATE.test(s)) found = `template injection in "${key}"`;
      else if (LOGIN_FIELDS.has(key) && SQLI.test(s)) found = `SQL injection in "${key}"`;
      return;
    }
    if (Array.isArray(v)) { for (const x of v) walk(x, key, depth + 1); return; }
    if (v && typeof v === "object") {
      for (const k of Object.keys(v)) {
        if (MONGO_OPS.test(k)) { found = `database operator "${k}"`; return; }
        if (PROTO.test(k)) { found = `"${k}" key`; return; }
        walk((v as Record<string, unknown>)[k], k.toLowerCase(), depth + 1);
        if (found) return;
      }
    }
  };
  walk(body, "", 0);
  return found;
}

// ── State ───────────────────────────────────────────────────────

interface Counter { hits: number[]; accounts: Map<string, number> }
interface OpenIncident {
  id: string | null;
  created: Promise<void> | null;
  key: string; kind: IncidentKind;
  firstSeen: number; lastSeen: number;
  pending: number; dirty: boolean;
  emails: Set<string>; userIds: Set<string>;
  samples: { at: string; method: string; path: string; detail?: string }[];
  ua: string; xff: string; raw: string;
  autoBlocked: boolean; note: string | null;
  blockDecided: boolean; alerted: boolean;
  city: string | null; country: string | null;
  saveFailed: boolean;
}

const counters = new Map<string, Counter>();
const open = new Map<string, OpenIncident>();
const blocked = new Map<string, number>();         // key → until (ms, Infinity = by hand)
const blockedHits = new Map<string, number>();     // key → refused requests not yet saved
const trusted = new Set<string>();
const knownGood = new Map<string, number>();       // key → last successful login (ms)
let knownGoodReady: Promise<boolean> | null = null;
let createLog: number[] = [];
let overflow = { events: 0, addresses: new Set<string>(), alertedAt: 0 };
let alertLog: number[] = [];
let alertsHeld = 0;
let timers: NodeJS.Timeout[] = [];

function envTrusted(): string[] {
  return (process.env.SECURITY_TRUSTED_IPS || "").split(",").map((s) => ipKey(s.trim())).filter(Boolean);
}

// ── Public API: signals ─────────────────────────────────────────

export interface SignalInfo { email?: string | null; userId?: string | null; detail?: string }

/** Count one suspicious event from this request's address. Never throws. */
export function noteSignal(req: Request, kind: IncidentKind, info: SignalInfo = {}): void {
  try { noteFromSource(sourceOf(req), kind, info); }
  catch (e) { console.warn("[security] signal not counted:", (e as Error)?.message); }
}

function noteFromSource(src: Source, kind: IncidentKind, info: SignalInfo): void {
  if (!src.key) return;
  const rule = RULES[kind];
  const now = clock();
  const ck = `${src.key}|${kind}`;

  let c = counters.get(ck);
  if (!c) {
    if (counters.size >= MAX_COUNTERS) {
      // Drop the oldest tenth rather than grow without bound under a flood
      // of forged addresses.
      let n = Math.ceil(MAX_COUNTERS / 10);
      for (const k of counters.keys()) { counters.delete(k); if (--n <= 0) break; }
    }
    c = { hits: [], accounts: new Map() };
    counters.set(ck, c);
  }
  const since = now - rule.windowMs;
  c.hits.push(now);
  while (c.hits.length && c.hits[0] <= since) c.hits.shift();
  if (c.hits.length > 1000) c.hits.splice(0, c.hits.length - 1000);
  const email = info.email ? String(info.email).trim().toLowerCase().slice(0, 120) : "";
  if (email) {
    c.accounts.set(email, now);
    for (const [k, t] of c.accounts) if (t <= since) c.accounts.delete(k);
    if (c.accounts.size > 100) c.accounts.delete(c.accounts.keys().next().value as string);
  }
  const n = c.hits.length;
  const accounts = c.accounts.size;

  let inc = open.get(ck);
  if (inc && now - inc.lastSeen > IDLE_MS) { open.delete(ck); inc = undefined; }
  if (inc) {
    inc.pending++;
    inc.lastSeen = now;
    addDetails(inc, src, info, now);
  } else if (n >= rule.recordAt || (rule.accountsBlockAt && accounts >= rule.accountsBlockAt)) {
    if (!createAllowed(now)) {
      overflow.events++;
      if (overflow.addresses.size < 10_000) overflow.addresses.add(src.key);
      maybeOverflowAlert(now);
      return;
    }
    inc = {
      id: null, created: null, key: src.key, kind,
      firstSeen: c.hits[0] ?? now, lastSeen: now, pending: 0, dirty: false,
      emails: new Set([...c.accounts.keys()].slice(0, 20)), userIds: new Set(), samples: [],
      ua: src.ua, xff: src.xff, raw: src.raw,
      autoBlocked: false, note: null, blockDecided: false, alerted: false, city: null, country: null, saveFailed: false,
    };
    addDetails(inc, src, info, now);
    const fresh = inc;
    open.set(ck, fresh);
    fresh.created = createIncident(fresh, n);
  }
  if (!inc) return;

  const overBlock = rule.blockAt !== null && (n >= rule.blockAt || (!!rule.accountsBlockAt && accounts >= rule.accountsBlockAt));
  if (overBlock && !inc.blockDecided) {
    inc.blockDecided = true;
    void decideBlock(inc, rule, n, accounts);
  }
  if (rule.alertAt && n >= rule.alertAt && !inc.alerted) {
    inc.alerted = true;
    void alertIncident(inc, `${rule.label}: ${n} times in ${Math.round(rule.windowMs / MIN)} min. Not blocked automatically (signed-in user) — sign them out from Organizations → Logins if it's wrong.`);
  }
}

function addDetails(inc: OpenIncident, src: Source, info: SignalInfo, now: number): void {
  const email = info.email ? String(info.email).trim().toLowerCase().slice(0, 120) : "";
  if (email && inc.emails.size < 20) inc.emails.add(email);
  if (info.userId && inc.userIds.size < 20) inc.userIds.add(info.userId);
  if (inc.samples.length < 10) {
    inc.samples.push({ at: new Date(now).toISOString(), method: src.method, path: src.url, ...(info.detail ? { detail: info.detail.slice(0, 200) } : {}) });
  }
  inc.dirty = true;
  scheduleFlush();
}

function createAllowed(now: number): boolean {
  createLog = createLog.filter((t) => t > now - 10 * MIN);
  if (createLog.length >= MAX_CREATES_PER_10_MIN) return false;
  createLog.push(now);
  return true;
}

async function createIncident(inc: OpenIncident, count: number): Promise<void> {
  try {
    const geo = await lookupIp(inc.raw).catch(() => null);
    inc.city = geo?.city ?? null;
    inc.country = geo?.country ?? null;
    const row = await prisma.securityIncident.create({
      data: {
        ip: inc.key, kind: inc.kind, severity: RULES[inc.kind].severity, count,
        firstSeenAt: new Date(inc.firstSeen), lastSeenAt: new Date(inc.lastSeen),
        emails: [...inc.emails], userIds: [...inc.userIds], samples: inc.samples as any,
        userAgent: inc.ua || null, forwardedFor: inc.xff || null,
        city: inc.city, region: geo?.region ?? null, country: inc.country,
        autoBlocked: inc.autoBlocked, note: inc.note,
      },
      select: { id: true },
    });
    inc.id = row.id;
    inc.dirty = inc.pending > 0 || inc.dirty;
  } catch (e) {
    // Nothing to update later; the flush loop forgets it once quiet.
    inc.saveFailed = true;
    console.warn("[security] incident not saved:", (e as Error)?.message);
  }
}

// ── Blocking ────────────────────────────────────────────────────

/** Why this address must not be blocked automatically, or null. */
export async function exemptionReason(key: string): Promise<string | null> {
  if (isPrivateKey(key)) return "Internal / private network address";
  if (trusted.has(key) || envTrusted().includes(key)) return "Trusted address (Security → Trusted IPs)";
  const ready = await (knownGoodReady ?? Promise.resolve(false));
  if (!ready) return "Couldn't check whether real users sign in from this address";
  const last = knownGood.get(key);
  if (last && last > clock() - KNOWN_GOOD_DAYS * DAY) {
    return "Real users have signed in from this address in the last 30 days (shared office or mobile network?)";
  }
  return null;
}

async function decideBlock(inc: OpenIncident, rule: Rule, n: number, accounts: number): Promise<void> {
  try {
    if (isKeyBlocked(inc.key)) return;
    const what = accounts >= (rule.accountsBlockAt ?? Infinity) && inc.kind === "LOGIN_ATTACK"
      ? `${accounts} different accounts tried`
      : `${n} times in ${Math.round(rule.windowMs / MIN)} min`;
    const exempt = await exemptionReason(inc.key);
    if (exempt) {
      inc.note = `Not blocked automatically: ${exempt}. Block it by hand if you're sure.`;
      inc.dirty = true; scheduleFlush();
      inc.alerted = true;
      await alertIncident(inc, `${rule.label} (${what}). ${inc.note}`);
      return;
    }
    await inc.created;
    const { until } = await blockIp(inc.key, {
      reason: `${rule.label} — ${what}`, kind: inc.kind, auto: true, incidentId: inc.id, rawIp: inc.raw,
    });
    inc.autoBlocked = true;
    inc.note = `Blocked automatically ${until ? `until ${fmtIst(until)}` : "until unblocked by hand"}.`;
    inc.dirty = true; scheduleFlush();
    inc.alerted = true;
    await alertIncident(inc, `${rule.label} (${what}). ${inc.note}`);
  } catch (e) {
    console.warn("[security] block decision failed:", (e as Error)?.message);
  }
}

export async function blockIp(key: string, opts: {
  reason: string; kind?: string; auto: boolean; incidentId?: string | null;
  /** undefined = automatic length (1h → 24h → 7d); null = until unblocked */
  durationMs?: number | null; byUserId?: string | null; rawIp?: string;
}): Promise<{ until: Date | null }> {
  const now = clock();
  const prev = await prisma.blockedIp.findUnique({ where: { ip: key } });
  const recent = prev && prev.updatedAt.getTime() > now - 30 * DAY;
  const count = recent ? prev.blockCount + 1 : 1;
  const dur = opts.durationMs !== undefined ? opts.durationMs : BLOCK_STEPS_MS[Math.min(count - 1, BLOCK_STEPS_MS.length - 1)];
  const until = dur === null ? null : new Date(now + dur);
  const geo = opts.rawIp ? await lookupIp(opts.rawIp).catch(() => null) : null;
  const data = {
    reason: opts.reason.slice(0, 300), kind: opts.kind ?? "MANUAL", autoBlocked: opts.auto,
    blockedUntil: until, unblockedAt: null, blockCount: count, incidentId: opts.incidentId ?? null,
    createdById: opts.byUserId ?? null,
    ...(geo ? { city: geo.city, country: geo.country } : {}),
  };
  await prisma.blockedIp.upsert({ where: { ip: key }, create: { ip: key, ...data }, update: data });
  blocked.set(key, until ? until.getTime() : Infinity);
  return { until };
}

export async function unblockIp(key: string): Promise<boolean> {
  blocked.delete(key);
  // Let it start from a clean slate, or the next single event re-blocks it.
  for (const k of [...counters.keys()]) if (k.startsWith(`${key}|`)) counters.delete(k);
  for (const [k, inc] of open) if (inc.key === key) { inc.blockDecided = false; open.delete(k); }
  const r = await prisma.blockedIp.updateMany({ where: { ip: key, unblockedAt: null }, data: { unblockedAt: new Date(clock()) } });
  return r.count > 0;
}

export function isKeyBlocked(key: string): boolean {
  const until = blocked.get(key);
  if (until === undefined) return false;
  if (until > clock()) return true;
  blocked.delete(key);
  return false;
}

/** The blocked address of this request, or null if it may pass. */
export function blockedKeyOf(req: Request): string | null {
  if (blocked.size === 0) return null;
  const key = ipKey(clientIp(req));
  return key && isKeyBlocked(key) && !isPrivateKey(key) ? key : null;
}

export function noteBlockedHit(key: string): void {
  blockedHits.set(key, (blockedHits.get(key) ?? 0) + 1);
  scheduleFlush();
}

export async function setTrusted(key: string, on: boolean): Promise<void> {
  if (on) trusted.add(key); else trusted.delete(key);
}

/** A successful sign-in: this address belongs to real users. */
export function noteGoodLogin(req: Request): void {
  const key = ipKey(clientIp(req));
  if (key) knownGood.set(key, clock());
}

export function securityStateSnapshot() {
  return {
    trackedAddresses: counters.size,
    openIncidents: open.size,
    knownGoodAddresses: knownGood.size,
    activeBlocks: [...blocked.entries()].filter(([, u]) => u > clock()).length,
  };
}

// ── Alerts ──────────────────────────────────────────────────────

function fmtIst(d: Date): string {
  return d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) + " IST";
}

function alertsEnabled(): boolean {
  if (process.env.SECURITY_ALERTS === "off") return false;
  // Local development never emails: a test attack would mail real addresses.
  return process.env.NODE_ENV === "production" || process.env.SECURITY_ALERTS === "on";
}

function superAdmins(): Promise<{ id: string; email: string; name: string }[]> {
  return cachedLoad("security:superadmins", 5 * MIN, () =>
    prisma.user.findMany({ where: { isSuperAdmin: true, isActive: true }, select: { id: true, email: true, name: true } }));
}

async function alertIncident(inc: OpenIncident, message: string): Promise<void> {
  const where = [inc.city, inc.country].filter(Boolean).join(", ");
  const facts: [string, string][] = [
    ["What", RULES[inc.kind].label],
    ["From", `${inc.key}${where ? ` (${where})` : ""}`],
    ...(inc.emails.size ? [["Accounts tried", [...inc.emails].slice(0, 8).join(", ")] as [string, string]] : []),
    ["Device", inc.ua ? inc.ua.slice(0, 120) : "unknown"],
  ];
  await sendSecurityAlert(`Security alert: ${RULES[inc.kind].label}`, message, facts);
}

function maybeOverflowAlert(now: number): void {
  if (now - overflow.alertedAt < HOUR || overflow.events < 50) return;
  overflow.alertedAt = now;
  void sendSecurityAlert(
    "Security alert: attack from many addresses",
    `${overflow.events} suspicious requests from ${overflow.addresses.size} different addresses in a short time — too many to list one by one. The website keeps blocking them by the usual rules; check the Security page.`,
    [],
  );
  overflow = { events: 0, addresses: new Set(), alertedAt: now };
}

export async function sendSecurityAlert(title: string, message: string, facts: [string, string][]): Promise<void> {
  const now = clock();
  alertLog = alertLog.filter((t) => t > now - HOUR);
  if (alertLog.length >= MAX_ALERTS_PER_HOUR) { alertsHeld++; return; }
  alertLog.push(now);
  const held = alertsHeld; alertsHeld = 0;
  const fullMessage = held ? `${message} (${held} more alert${held > 1 ? "s" : ""} held back this hour — see the Security page.)` : message;
  if (!alertsEnabled()) { console.log(`[security] ALERT (not sent in development): ${title} — ${fullMessage}`); return; }
  try {
    const admins = await superAdmins();
    const extra = (process.env.SECURITY_ALERT_EMAILS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const to = [...new Set([...admins.map((a) => a.email), ...extra])];
    const base = (process.env.FRONTEND_URL || "http://localhost:5173").split(",")[0].trim();
    const rows = facts.map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#888;white-space:nowrap">${esc(k)}</td><td style="padding:4px 0;color:#222">${esc(v)}</td></tr>`).join("");
    const html = `<div style="font-family:Arial,sans-serif;max-width:560px">
      <h2 style="color:#b91c1c;margin:0 0 12px">${esc(title)}</h2>
      <p style="color:#333;line-height:1.5">${esc(fullMessage)}</p>
      ${rows ? `<table style="font-size:14px;margin:12px 0">${rows}</table>` : ""}
      <p><a href="${esc(base)}/super-admin/security" style="background:#4f46e5;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Open the Security page</a></p>
      <p style="color:#999;font-size:12px">BusinessOS attack monitor · ${esc(fmtIst(new Date(now)))}</p></div>`;
    await Promise.allSettled([
      ...to.map((addr) => sendEmail({ to: addr, subject: title, html })),
      // A distinct link per alert: the browser groups notifications by link,
      // so a shared one would silently replace the previous alert.
      ...admins.map((a) => sendPushToUserAnyOrg(a.id, { title, message: fullMessage.slice(0, 180), link: `/super-admin/security?alert=${now}` })),
    ]);
  } catch (e) {
    console.warn("[security] alert not sent:", (e as Error)?.message);
  }
}

// ── Persistence loop ────────────────────────────────────────────

let flushTimer: NodeJS.Timeout | null = null;
function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = null; void flushNow(); }, FLUSH_MS);
  flushTimer.unref?.();
}

export async function flushNow(): Promise<void> {
  const now = clock();
  const jobs: Promise<unknown>[] = [];
  for (const [ck, inc] of open) {
    if (inc.saveFailed) { if (now - inc.lastSeen > IDLE_MS) open.delete(ck); continue; }
    if (inc.dirty && inc.id) {
      const delta = inc.pending;
      inc.pending = 0; inc.dirty = false;
      jobs.push(prisma.securityIncident.update({
        where: { id: inc.id },
        data: {
          count: { increment: delta }, lastSeenAt: new Date(inc.lastSeen),
          emails: [...inc.emails], userIds: [...inc.userIds], samples: inc.samples as any,
          autoBlocked: inc.autoBlocked, note: inc.note,
        },
      }).catch((e) => { inc.pending += delta; inc.dirty = true; console.warn("[security] incident update failed:", e?.message); }));
    }
    if (!inc.dirty && now - inc.lastSeen > IDLE_MS) open.delete(ck);
  }
  for (const [key, hits] of blockedHits) {
    blockedHits.delete(key);
    jobs.push(prisma.blockedIp.updateMany({ where: { ip: key }, data: { blockedHits: { increment: hits } } }).catch(() => {}));
  }
  await Promise.all(jobs);
  if ([...open.values()].some((i) => i.dirty && !i.saveFailed) || blockedHits.size) scheduleFlush();
}

async function refreshBlocksAndTrust(): Promise<void> {
  const now = new Date(clock());
  const [rows, trust] = await Promise.all([
    prisma.blockedIp.findMany({
      where: { unblockedAt: null, OR: [{ blockedUntil: null }, { blockedUntil: { gt: now } }] },
      select: { ip: true, blockedUntil: true },
    }),
    prisma.trustedIp.findMany({ select: { ip: true } }),
  ]);
  blocked.clear();
  for (const r of rows) blocked.set(r.ip, r.blockedUntil ? r.blockedUntil.getTime() : Infinity);
  trusted.clear();
  for (const t of trust) trusted.add(t.ip);
}

async function loadKnownGood(): Promise<boolean> {
  try {
    const since = new Date(clock() - KNOWN_GOOD_DAYS * DAY);
    const rows = await prisma.$queryRaw<{ ip: string; at: Date }[]>`
      SELECT "ipAddress" AS ip, max("createdAt") AS at FROM "LoginEvent"
      WHERE event = 'LOGIN' AND "ipAddress" IS NOT NULL AND "createdAt" > ${since}
      GROUP BY "ipAddress" LIMIT 200000`;
    for (const r of rows) {
      const key = ipKey(r.ip);
      const t = new Date(r.at).getTime();
      if (key && (knownGood.get(key) ?? 0) < t) knownGood.set(key, t);
    }
    return true;
  } catch (e) {
    console.warn("[security] known-good addresses not loaded:", (e as Error)?.message);
    return false;
  }
}

/** Load blocks, trusted and known-good addresses; keep them fresh. */
export function startSecurityMonitor(): void {
  knownGoodReady = loadKnownGood();
  void refreshBlocksAndTrust().catch((e) => console.warn("[security] blocks not loaded:", e?.message));
  const t1 = setInterval(() => { void refreshBlocksAndTrust().catch(() => {}); }, REFRESH_MS);
  const t2 = setInterval(() => {
    // Daily: forget addresses nobody has signed in from for 30 days.
    const cutoff = clock() - KNOWN_GOOD_DAYS * DAY;
    for (const [k, t] of knownGood) if (t < cutoff) knownGood.delete(k);
  }, DAY);
  t1.unref?.(); t2.unref?.();
  timers.push(t1, t2);
}

/** Delete incidents and finished blocks older than 90 days (daily cron). */
export async function pruneSecurityData(): Promise<void> {
  const cutoff = new Date(clock() - 90 * DAY);
  await prisma.securityIncident.deleteMany({ where: { lastSeenAt: { lt: cutoff } } });
  await prisma.blockedIp.deleteMany({
    where: { updatedAt: { lt: cutoff }, OR: [{ unblockedAt: { not: null } }, { blockedUntil: { lt: cutoff } }] },
  });
}

// ── Tests only ──────────────────────────────────────────────────
export const securityMonitorForTest = {
  setClock(fn: () => number) { clock = fn; },
  reset() {
    counters.clear(); open.clear(); blocked.clear(); blockedHits.clear(); trusted.clear(); knownGood.clear();
    createLog = []; alertLog = []; alertsHeld = 0; overflow = { events: 0, addresses: new Set(), alertedAt: 0 };
    knownGoodReady = Promise.resolve(true);
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    for (const t of timers) clearInterval(t);
    timers = [];
    clock = () => Date.now();
  },
  noteFromSource,
  markKnownGood(key: string, at = clock()) { knownGood.set(key, at); },
  setKnownGoodReady(ok: boolean) { knownGoodReady = Promise.resolve(ok); },
  openIncidents: () => [...open.values()],
};
