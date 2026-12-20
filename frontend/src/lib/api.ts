import axios from "axios";
import type { AxiosError, InternalAxiosRequestConfig } from "axios";
import { useAuthStore } from "@/stores/authStore";

const BASE_URL = (import.meta.env.VITE_API_URL as string) || "http://localhost:5000/api";

// Both the refresh token (bos_refresh) AND the access token (bos_access) now
// live only in httpOnly cookies that JS cannot read — an XSS can no longer
// steal a live session credential out of localStorage. `withCredentials`
// makes the browser send both cookies on every call; the backend's
// `authenticate` middleware reads `bos_access` directly, so no
// Authorization header needs to be attached here at all for cookie-capable
// clients (header/API clients without cookie support can still send
// `Authorization: Bearer <token>` manually — the backend accepts both).
// 30 s default (was 15 s): the backend is on Render's free tier, which cold-starts
// in 30–60 s after idling. 15 s meant the first request of the day always failed
// even though the server was on its way up. Individual calls that expect to hit a
// cold server (login, the login-page warm-up ping) pass a longer per-request
// `timeout` on top of this.
const api = axios.create({
  baseURL: BASE_URL,
  headers: { "Content-Type": "application/json" },
  timeout: 30000,
  withCredentials: true,
});

// ── This browser's device id ─────────────────────────────────
// A random id kept in localStorage and sent with every request. The server
// uses it only to recognise "the same browser logging in again", so that
// re-login replaces this browser's old session instead of using up another
// of the account's device slots (3 at a time). Survives logout on purpose.
const DEVICE_KEY = "bos-device-id";
export function getDeviceId(): string {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id || !/^[A-Za-z0-9-]{8,64}$/.test(id)) {
    id = typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

// ── Server clock offset ───────────────────────────────────────
// Auth calls carry X-Request-Timestamp and the server rejects one more than
// 5 minutes off its own clock. A PC whose clock is wrong used to fail every
// login and token refresh (and so got logged out); now the app learns the
// server's time and stamps requests with that instead.
let clockOffsetMs = Number(sessionStorage.getItem("bos-clock-offset") || 0) || 0;
function learnServerTime(serverTimeMs: number) {
  const off = serverTimeMs - Date.now();
  clockOffsetMs = Math.abs(off) > 60_000 ? off : 0;
  sessionStorage.setItem("bos-clock-offset", String(clockOffsetMs));
}
export function serverNow(): number { return Date.now() + clockOffsetMs; }

// ── One-time migration off the localStorage refresh/access tokens ─
// Pre-cookie sessions may still have a refreshToken (or accessToken) sitting
// in localStorage from before either moved to httpOnly cookies. Redeem the
// refresh token once (body form, still accepted) so the server sets fresh
// cookies, then delete both legacy values. After this, auth is cookie-only.
let legacyMigration: Promise<void> | null = null;
function migrateLegacyRefreshToken(): Promise<void> {
  if (legacyMigration) return legacyMigration;
  const legacy = localStorage.getItem("refreshToken");
  if (!legacy) {
    localStorage.removeItem("accessToken");
    legacyMigration = Promise.resolve();
    return legacyMigration;
  }
  legacyMigration = axios
    .post(`${BASE_URL}/auth/refresh`, { refreshToken: legacy },
      { withCredentials: true, headers: { "X-Request-Timestamp": String(serverNow()), "X-Device-Id": getDeviceId() } })
    .catch(() => { /* dead token — next 401 sends the user to login */ })
    .then(() => {}) // normalize to void — the response sets cookies directly, nothing to store
    .finally(() => { localStorage.removeItem("refreshToken"); localStorage.removeItem("accessToken"); });
  return legacyMigration;
}

// ── Request interceptor — org context, replay guard ───────────────
// No Authorization header attached here — the bos_access httpOnly cookie
// (sent automatically via withCredentials) is what authenticates the request.
api.interceptors.request.use(async (config: InternalAxiosRequestConfig) => {
  await migrateLegacyRefreshToken();
  const orgId = localStorage.getItem("activeOrgId");
  if (orgId) config.headers["x-organization-id"] = orgId;
  config.headers["x-request-timestamp"] = String(serverNow());
  config.headers["x-device-id"] = getDeviceId();
  // Belt-and-suspenders alongside the httpOnly bos_access cookie: iOS
  // Safari (and every iOS browser, all WebKit) applies Intelligent Tracking
  // Prevention to cross-site cookies by default, which can silently block
  // or evict SameSite=None cookies — frontend and backend are on different
  // domains, so that's exactly our cookie. The backend's auth middleware
  // already prefers this header over the cookie when both are present
  // (backend/src/middleware/auth.ts), so this keeps a session alive on
  // devices/browsers that drop the cookie, without storing the token
  // anywhere persistent — it's only ever read from in-memory store state.
  const { accessToken } = useAuthStore.getState();
  if (accessToken && !config.headers.Authorization) config.headers.Authorization = `Bearer ${accessToken}`;
  return config;
});

// ── Response interceptor — auto refresh on 401 ────────────────
// Success/failure only now — there's no token value to hand to waiting
// callers any more, the refreshed bos_access cookie is picked up
// automatically by the browser on the retried (withCredentials) request.
let isRefreshing = false;
let refreshSubscribers: ((ok: boolean) => void)[] = [];
function subscribeRefresh(cb: (ok: boolean) => void) { refreshSubscribers.push(cb); }
function notifyRefresh(ok: boolean) { refreshSubscribers.forEach((cb) => cb(ok)); refreshSubscribers = []; }

// ── Cross-tab refresh coordination ──────────────────────────
// Refresh is single-use + rotated server-side, and replaying a rotated-away
// token now revokes the whole session family — so only one tab may redeem at a
// time. Others wait for the shared lock to clear, then retry (cookie is fresh).
const REFRESH_LOCK_KEY = "authRefreshLock";
const REFRESH_LOCK_TTL = 20000;

function acquireRefreshLock(): boolean {
  const existing = Number(localStorage.getItem(REFRESH_LOCK_KEY) || 0);
  if (existing && Date.now() - existing < REFRESH_LOCK_TTL) return false;
  localStorage.setItem(REFRESH_LOCK_KEY, String(Date.now()));
  return true;
}
function releaseRefreshLock() { localStorage.removeItem(REFRESH_LOCK_KEY); }

// Resolves once the OTHER tab's refresh attempt finishes (lock released) —
// doesn't know success/failure, just "safe to retry now"; the retried
// request will itself 401 again if the refresh actually failed.
function waitForOtherTabRefresh(): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener("storage", onStorage);
      reject(new Error("Timed out waiting for another tab to refresh"));
    }, REFRESH_LOCK_TTL + 2000);
    function onStorage(e: StorageEvent) {
      if (e.key === REFRESH_LOCK_KEY && e.newValue === null) {
        clearTimeout(timer); window.removeEventListener("storage", onStorage); resolve();
      }
    }
    window.addEventListener("storage", onStorage);
  });
}

// "denied"      — the server says this session is over (logged out elsewhere,
//                 signed out by an admin, device limit, expired): log out.
// "unavailable" — network down, timeout, server restarting or busy: NOT a
//                 logout. The request fails; the next one tries again.
type RefreshOutcome = { kind: "ok" } | { kind: "denied"; message?: string } | { kind: "unavailable" };
const RETRY_DELAYS_MS = [2000, 5000, 10000];

async function performRefresh(): Promise<RefreshOutcome> {
  // Cookie carries the refresh token; body is empty. /auth/refresh is behind
  // replayGuard, hence the timestamp header. The response's Set-Cookie
  // headers refresh bos_access/bos_refresh directly for cookie-capable
  // clients; the body also carries the new accessToken, which is stored
  // here purely to keep the Authorization-header fallback above valid past
  // the first refresh (see the request interceptor's comment).
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const { data } = await axios.post(`${BASE_URL}/auth/refresh`, {}, {
        withCredentials: true,
        timeout: 60000, // a cold-starting server can take this long — waiting beats logging out
        headers: { "X-Request-Timestamp": String(serverNow()), "X-Device-Id": getDeviceId() },
      });
      const newAccessToken = data?.data?.accessToken;
      if (newAccessToken) useAuthStore.getState().setAccessToken(newAccessToken);
      return { kind: "ok" };
    } catch (e) {
      const res = (e as AxiosError<{ code?: string; message?: string; serverTime?: number }>).response;
      if (res?.status === 400 && res.data?.code === "CLOCK_SKEW" && typeof res.data.serverTime === "number") {
        learnServerTime(res.data.serverTime);
        continue;
      }
      if (res && (res.status === 401 || res.status === 403 || res.status === 400)) {
        return { kind: "denied", message: res.data?.message };
      }
      if (attempt < RETRY_DELAYS_MS.length) await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    }
  }
  return { kind: "unavailable" };
}

api.interceptors.response.use(
  (res) => {
    // Same-origin responses expose Date — correct a badly-set PC clock before
    // it ever trips the server's 5-minute window.
    const date = res.headers?.date as string | undefined;
    const t = date ? Date.parse(date) : NaN;
    if (!Number.isNaN(t) && Math.abs(t - serverNow()) > 120_000) learnServerTime(t);
    return res;
  },
  async (error: AxiosError) => {
    const original = error.config as (InternalAxiosRequestConfig & { _retry?: boolean; _dbRetry?: number; _clockRetry?: boolean }) | undefined;
    if (!original) return Promise.reject(error);

    const body = error.response?.data as { code?: string; serverTime?: number } | undefined;
    if (error.response?.status === 400 && body?.code === "CLOCK_SKEW" && typeof body.serverTime === "number" && !original._clockRetry) {
      original._clockRetry = true;
      learnServerTime(body.serverTime);
      return api(original);
    }

    if (error.response?.status === 503 && (error.response.data as { retryable?: boolean })?.retryable) {
      const retries = original._dbRetry ?? 0;
      if (retries < 3) {
        original._dbRetry = retries + 1;
        await new Promise((r) => setTimeout(r, 3000));
        return api(original);
      }
    }

    const isAuthRoute = original.url?.includes("/auth/login") || original.url?.includes("/auth/register")
      || original.url?.includes("/auth/forgot") || original.url?.includes("/auth/reset")
      || original.url?.includes("/auth/refresh");
    if (error.response?.status === 401 && !original._retry && !isAuthRoute) {
      original._retry = true;

      // The expired token travels on this request's own headers. Retrying
      // `original` re-runs the request interceptor, which only adds a header
      // when none is set — so the old token was re-sent on every retry and,
      // because the backend reads the header before the cookie, a successful
      // refresh still ended in "Invalid or expired token". Strip it so the
      // retry picks up whatever token is current.
      const sentAuth = original.headers.get("Authorization");
      original.headers.delete("Authorization");
      const current = useAuthStore.getState().accessToken;
      if (typeof sentAuth === "string" && current) {
        // Another request already refreshed while this one was in flight.
        if (sentAuth !== `Bearer ${current}`) return api(original);
        // This tab's in-memory token is the dead one: forget it, so a retry
        // after another tab's refresh falls back to the shared (fresh) cookie
        // instead of re-sending it. performRefresh() stores the new one.
        useAuthStore.setState({ accessToken: null });
      }

      if (isRefreshing) {
        return new Promise((resolve, reject) => subscribeRefresh((ok) => {
          if (ok) resolve(api(original));
          else reject(error);
        }));
      }

      if (!acquireRefreshLock()) {
        // Another tab is refreshing. Whether it worked or not, retry once —
        // a still-dead session just fails this request (no logout from here).
        await waitForOtherTabRefresh().catch(() => {});
        return api(original);
      }

      isRefreshing = true;
      try {
        const outcome = await performRefresh();
        if (outcome.kind === "ok") {
          notifyRefresh(true);
          return api(original);
        }
        notifyRefresh(false);
        if (outcome.kind === "denied") hardLogout(outcome.message);
        return Promise.reject(error);
      } finally {
        isRefreshing = false;
        releaseRefreshLock();
      }
    }
    return Promise.reject(error);
  }
);

// Ends this browser's login and shows the login page — only when the server
// has said the session is over. `reason` is shown there (e.g. "This device
// was signed out" or the device-limit message).
function hardLogout(reason?: string) {
  if (reason) sessionStorage.setItem("bos-logout-reason", reason);
  localStorage.removeItem("accessToken");
  localStorage.removeItem("refreshToken");
  localStorage.removeItem("activeOrgId");
  localStorage.removeItem("authRefreshLock");
  localStorage.removeItem("businessos-auth");
  window.location.href = window.location.pathname.startsWith("/super-admin") ? "/super-admin/login" : "/login";
}

export default api;
