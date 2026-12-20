import fs from "fs";
import path from "path";
import { Worker } from "worker_threads";
import { isIP } from "net";

/**
 * Approximate location (city / state / country) of an IP address, from the
 * free DB-IP "IP to City Lite" database kept on this server — IP addresses are
 * never sent to an outside service. The file is downloaded at build time by
 * scripts/fetch-geoip.mjs; without it every lookup simply returns null.
 *
 * The database takes ~130 MB of memory once loaded, too much to keep on a
 * small server. So it lives in a worker thread that is started only when a
 * lookup is needed (logins, IP changes, the super-admin devices view) and
 * stopped after a few idle minutes — stopping a worker frees its memory at
 * once, which simply dropping a reference would not.
 */
export interface GeoInfo {
  city: string | null;
  region: string | null;
  country: string | null;
}

const DB_PATH = process.env.GEOIP_DB_PATH || path.resolve(__dirname, "../../geoip/dbip-city-lite.mmdb");
const IDLE_MS = Number(process.env.GEOIP_IDLE_MS) || 3 * 60_000;
const LOOKUP_TIMEOUT_MS = 15_000;
const CACHE_MAX = 5_000;

const WORKER_SRC = `
const { parentPort, workerData } = require("worker_threads");
const maxmind = require(workerData.maxmindPath);
maxmind.open(workerData.dbPath, { watchForUpdates: false }).then((reader) => {
  parentPort.on("message", ({ id, ips }) => {
    const out = ips.map((ip) => {
      try {
        const g = reader.get(ip);
        return g ? { city: (g.city && g.city.names && g.city.names.en) || null,
                     region: (g.subdivisions && g.subdivisions[0] && g.subdivisions[0].names.en) || null,
                     country: (g.country && g.country.names && g.country.names.en) || null } : null;
      } catch { return null; }
    });
    parentPort.postMessage({ id, out });
  });
  parentPort.postMessage({ ready: true });
}, (e) => parentPort.postMessage({ error: String((e && e.message) || e) }));
`;

type Pending = { resolve: (v: Array<GeoInfo | null> | null) => void; timer: NodeJS.Timeout };

let worker: Worker | null = null;
let ready: Promise<boolean> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let seq = 0;
const pending = new Map<number, Pending>();
let missingLogged = false;
const cache = new Map<string, GeoInfo | null>();

const LOCAL: GeoInfo = { city: null, region: null, country: "Local network" };

export function normalizeIp(ip: string | null | undefined): string {
  let v = (ip || "").trim();
  if (v.startsWith("::ffff:")) v = v.slice(7);
  return v;
}

function isPrivate(ip: string): boolean {
  if (ip === "::1" || ip === "127.0.0.1" || ip === "localhost") return true;
  if (/^(10|127)\./.test(ip) || /^192\.168\./.test(ip) || /^169\.254\./.test(ip)) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  if (m && +m[1] >= 16 && +m[1] <= 31) return true;
  return /^(fc|fd|fe80)/i.test(ip);
}

function stopWorker(): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const w = worker;
  worker = null; ready = null;
  for (const [id, p] of pending) { clearTimeout(p.timer); p.resolve(null); pending.delete(id); }
  if (w) void w.terminate().catch(() => {});
}

function keepAlive(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(stopWorker, IDLE_MS);
  idleTimer.unref?.();
}

function startWorker(): Promise<boolean> {
  if (ready) return ready;
  if (!fs.existsSync(DB_PATH)) {
    if (!missingLogged) { console.warn(`[geoip] ${DB_PATH} not found — locations will be blank`); missingLogged = true; }
    return Promise.resolve(false);
  }
  const w = new Worker(WORKER_SRC, { eval: true, workerData: { dbPath: DB_PATH, maxmindPath: require.resolve("maxmind") } });
  w.unref();
  worker = w;
  ready = new Promise<boolean>((resolve) => {
    w.on("message", (msg: { ready?: boolean; error?: string; id?: number; out?: Array<GeoInfo | null> }) => {
      if (msg.ready) { resolve(true); return; }
      if (msg.error) { console.warn("[geoip] could not open database:", msg.error); resolve(false); stopWorker(); return; }
      if (msg.id !== undefined) {
        const p = pending.get(msg.id);
        if (p) { clearTimeout(p.timer); pending.delete(msg.id); p.resolve(msg.out ?? null); }
      }
    });
    w.on("error", (e) => { console.warn("[geoip] worker error:", e.message); resolve(false); if (worker === w) stopWorker(); });
    w.on("exit", () => { resolve(false); if (worker === w) stopWorker(); });
  });
  return ready;
}

async function queryWorker(ips: string[]): Promise<Array<GeoInfo | null> | null> {
  if (!(await startWorker()) || !worker) return null;
  keepAlive();
  const id = ++seq;
  const w = worker;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve(null); }, LOOKUP_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
    w.postMessage({ id, ips });
  });
}

function remember(ip: string, info: GeoInfo | null): void {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(ip, info);
}

/** Look up many IPs at once (one round trip to the worker). */
export async function lookupIps(ips: Iterable<string | null | undefined>): Promise<Map<string, GeoInfo | null>> {
  const out = new Map<string, GeoInfo | null>();
  const ask: string[] = [];
  for (const raw of ips) {
    const ip = normalizeIp(raw);
    if (!ip || out.has(ip)) continue;
    if (isPrivate(ip)) out.set(ip, LOCAL);
    else if (!isIP(ip)) out.set(ip, null);
    else if (cache.has(ip)) out.set(ip, cache.get(ip)!);
    else { out.set(ip, null); ask.push(ip); }
  }
  if (ask.length) {
    const res = await queryWorker(ask);
    // A failed lookup isn't cached, so it is tried again next time.
    if (res) ask.forEach((ip, i) => { out.set(ip, res[i] ?? null); remember(ip, res[i] ?? null); });
  }
  return out;
}

export async function lookupIp(rawIp: string | null | undefined): Promise<GeoInfo | null> {
  const ip = normalizeIp(rawIp);
  if (!ip || ip === "unknown") return null;
  return (await lookupIps([ip])).get(ip) ?? null;
}

export function geoAvailable(): boolean {
  return fs.existsSync(DB_PATH);
}
