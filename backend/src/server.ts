import "dotenv/config";
import express from "express";
import compression from "compression";
import { requestMetricsMiddleware } from "./lib/requestMetrics";
import { clampQueryLimit } from "./middleware/clampQueryLimit";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import jwt from "jsonwebtoken";
import hpp from "hpp";
import cookieParser from "cookie-parser";
import { prisma } from "./lib/prisma";
import { requestTimeout } from "./middleware/requestTimeout";
import { withCache, invalidateOrgCacheOnWrite } from "./middleware/cacheMiddleware";
import { dbBreaker } from "./lib/circuitBreaker";
import { apiCache } from "./lib/cache";
import { redis } from "./lib/redisClient";
import { RedisStore } from "rate-limit-redis";
import { v4 as uuidv4 } from "uuid";
import { sanitizeInputs, enforceContentType } from "./middleware/sanitize";
import { verifyRequestOrigin } from "./middleware/verifyRequestOrigin";
import { replayGuard } from "./middleware/replayGuard";
import authRoutes from "./routes/auth.routes";
import orgRoutes from "./routes/org.routes";
import partyRoutes from "./routes/party.routes";
import inventoryRoutes from "./routes/inventory.routes";
import purchaseRoutes from "./routes/purchase.routes";
import salesRoutes from "./routes/sales.routes";
import financeRoutes from "./routes/finance.routes";
import hrRoutes from "./routes/hr.routes";
import projectsRoutes from "./routes/projects.routes";
import leadsRoutes from "./routes/leads.routes";
import supportRoutes from "./routes/support.routes";
import tradeRoutes from "./routes/trade.routes";
import retailRoutes from "./routes/retail.routes";
import warehouseRoutes from "./routes/warehouse.routes";
import superAdminRoutes from "./routes/superAdmin.routes";
import orgAdminRoutes from "./routes/orgAdmin.routes";
import accessControlRoutes from "./routes/accessControl.routes";
import goodsEntryRoutes from "./routes/goodsEntry.routes";
import emailRoutes from "./routes/email.routes";
import dealRoutes from "./routes/deal.routes";
import quotationRoutes from "./routes/quotation.routes";
import searchRoutes from "./routes/search.routes";
import documentRoutes from "./routes/document.routes";
import notificationRoutes from "./routes/notifications.routes";
import gstRoutes from "./routes/gst.routes";
import approvalRoutes from "./routes/approval.routes";
import paymentRoutes from "./routes/payment.routes";
import batchRoutes from "./routes/batch.routes";
import twoFactorRoutes from "./routes/twoFactor.routes";
import commentsRoutes from "./routes/comments.routes";
import tdsRoutes from "./routes/tds.routes";
import duplicateRoutes from "./routes/duplicate.routes";
import einvoiceRoutes from "./routes/einvoice.routes";
import ewaybillRoutes from "./routes/ewaybill.routes";
import budgetRoutes from "./routes/budget.routes";
import bomRoutes from "./routes/bom.routes";
import portalRoutes from "./routes/portal.routes";
import currencyRoutes from "./routes/currency.routes";
import reconciliationRoutes from "./routes/reconciliation.routes";
import webhookRoutes from "./routes/webhook.routes";
import itProjectRoutes from "./routes/itProject.routes";
import sprintRoutes from "./routes/sprint.routes";
import publicProjectRoutes from "./routes/publicProject.routes";
import gmailRoutes from "./routes/gmail.routes";
import emailAccountRoutes from "./routes/emailAccount.routes";
import appointmentRoutes from "./routes/appointment.routes";
import automationRoutes from "./routes/automation.routes";
import whatsappRoutes from "./routes/whatsapp.routes";
import leadFormRoutes from "./routes/leadForm.routes";
import publicHealthRoutes from "./routes/publicHealth.routes";
import sessionRoutes from "./routes/session.routes";
import apiKeyRoutes from "./routes/apiKey.routes";
import securityRoutes from "./routes/security.routes";
import bugsRoutes from "./routes/bugs.routes";
import timeTrackingRoutes from "./routes/timeTracking.routes";
import telecallingRoutes from "./routes/telecalling.routes";
import servicesRoutes from "./routes/services.routes";
import stockMarketRoutes from "./routes/stockMarket.routes";
import healthRoutes from "./routes/health.routes";
import customFieldRoutes from "./routes/customField.routes";
import brandingRoutes from "./routes/branding.routes";
import complianceRoutes from "./routes/compliance.routes";
import restaurantRoutes from "./routes/restaurant.routes";
import hotelRoutes from "./routes/hotel.routes";
import receptionistRoutes from "./routes/receptionist.routes";
import pushRoutes from "./routes/push.routes";
import chatbotRoutes from "./routes/chatbot.routes";
import contactRoutes from "./routes/contact.routes";
import wbaRoutes from "./routes/wba.routes";
import carsRoutes from "./routes/cars.routes";
import tailoringRoutes from "./routes/tailoring.routes";
import { errorHandler } from "./middleware/errorHandler";
import { startCronJobs } from "./cron/jobs";
import { blockedIpGuard, attackSignals, accessDeniedWatch, rateLimitHit } from "./middleware/securityGuard";
import { startSecurityMonitor } from "./lib/securityMonitor";

const app = express();
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT) || 5000;
const isProd = process.env.NODE_ENV === "production";

// ── Startup env validation ────────────────────────────────────
const REQUIRED_ENV = ["DATABASE_URL", "JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET"];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing required environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

// ── HTTPS enforcement (production only) ──────────────────────
if (isProd) {
  app.use((req, res, next) => {
    const proto = req.headers["x-forwarded-proto"] as string;
    if (proto && proto !== "https") {
      return res.redirect(301, `https://${req.get("host")}${req.url}`);
    }
    next();
  });
}

// ── Gzip compression (60-80 % smaller responses) ─────────────
app.use(compression());
// Per-request DB query count/time → Server-Timing header + [slow] log line.
app.use(requestMetricsMiddleware);
// Caps ?limit= on every list endpoint (see clampQueryLimit.ts).
app.use(clampQueryLimit);

// ── Per-request timeout (30 s) — releases hung connections ────
app.use(requestTimeout(30_000));

// ── Request-ID for distributed tracing ───────────────────────
app.use((_req, res, next) => {
  res.setHeader("X-Request-Id", uuidv4());
  next();
});

// ── Circuit breaker — fast-fail when DB is overwhelmed ────────
app.use("/api", (req, res, next) => {
  if (dbBreaker.isOpen && req.path !== "/health" && req.path !== "/metrics") {
    return res.status(503).json({
      success: false,
      message: "Service temporarily unavailable. The database is recovering — please retry in 30 s.",
      retryAfter: 30,
    });
  }
  next();
});

// ── Security headers ─────────────────────────────────────────
app.use(helmet({
  crossOriginResourcePolicy: { policy: "same-origin" },
  contentSecurityPolicy: isProd ? {
    directives: {
      defaultSrc:     ["'self'"],
      scriptSrc:      ["'self'"],
      styleSrc:       ["'self'", "'unsafe-inline'"],  // inline styles needed for PDF/email
      imgSrc:         ["'self'", "data:", "https:"],
      connectSrc:     ["'self'"],
      fontSrc:        ["'self'", "https:", "data:"],
      objectSrc:      ["'none'"],
      mediaSrc:       ["'none'"],
      frameSrc:       ["'none'"],
      frameAncestors: ["'none'"],
      baseUri:        ["'self'"],
      formAction:     ["'self'"],
      upgradeInsecureRequests: [],
    },
  } : false,
  hsts: isProd ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false,
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  permittedCrossDomainPolicies: { permittedPolicies: "none" },
  noSniff: true,
  frameguard: { action: "deny" },
  xssFilter: true,
  hidePoweredBy: true,
}));

// ── Remove fingerprinting headers ─────────────────────────────
app.disable("x-powered-by");
app.use((_req, res, next) => {
  // Block dangerous browser features via Permissions-Policy
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), fullscreen=(self)"
  );
  // Prevent MIME-type sniffing attacks
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Prevent clickjacking (belt-and-suspenders with frameguard)
  res.setHeader("X-Frame-Options", "DENY");
  // Cache-Control: never cache API responses that may contain sensitive data
  if (_req.path.startsWith("/api/") && _req.method !== "GET") {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
  }
  // Cross-Origin Opener Policy — isolate browsing context
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  // Cross-Origin Embedder Policy
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  next();
});

// ── CORS ─────────────────────────────────────────────────────
const prodOrigins = (process.env.FRONTEND_URL || "").split(",").map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    // No Origin = server-to-server request (health checks, keep-alive pings) — always allow
    if (!origin) return cb(null, true);
    // In dev allow any localhost port (Vite picks whatever port is free)
    if (!isProd && /^http:\/\/localhost:\d+$/.test(origin)) return cb(null, true);
    if (prodOrigins.includes(origin)) return cb(null, true);
    // Any other site → a clean 403 (the error handler passes 4xx through).
    // A plain Error here used to surface as HTTP 500, which security scanners
    // report as an unhandled server error.
    cb(Object.assign(new Error("Origin not allowed"), { status: 403 }));
  },
  credentials: true,
  methods: ["GET","POST","PUT","PATCH","DELETE","OPTIONS"],
  allowedHeaders: ["Content-Type","Authorization","x-organization-id","X-Request-Timestamp","X-Device-Id"],
}));

// ── Blocked addresses (attack monitor) ───────────────────────
// After CORS so the browser can read the "blocked" message; before body
// parsing so a blocked flood costs as little as possible.
app.use(blockedIpGuard);

// ── Body parsing ─────────────────────────────────────────────
// 10mb headroom for bulk-import batches (thousands of CSV/XLSX rows as JSON) —
// the frontend also chunks large imports into smaller requests (see
// VehicleImportModal/ImportModal), this just keeps a single chunk from
// getting rejected on genuinely large free-text fields.
// `verify` stashes the exact raw bytes before JSON parsing — needed by the
// WhatsApp webhook to check Meta's X-Hub-Signature-256 HMAC, which is
// computed over the raw body, not the re-serialized parsed object (those
// don't byte-for-byte match: key order, whitespace, number formatting).
app.use(express.json({ limit: "10mb", verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
app.use(express.urlencoded({ extended: false, limit: "10mb" }));  // extended:false prevents prototype pollution
app.use(cookieParser());

// ── CSRF: verify Origin/Referer on cookie-authenticated writes ─
app.use("/api", verifyRequestOrigin);

// ── HTTP Parameter Pollution protection ──────────────────────
// Prevents attacks that send duplicate query params (?role=user&role=admin)
app.use(hpp({ whitelist: ["tags", "status", "type", "ids"] }));

// ── Input sanitization (XSS + NoSQL injection) ────────────────
// Strips <script> tags, event handlers, javascript: URIs, null bytes
// and NoSQL operators ($gt, $where, etc.) from ALL incoming data
app.use(attackSignals);      // scans → 404 + counted; injection attempts counted (see securityMonitor.ts)
app.use(accessDeniedWatch);  // signed-in users collecting 403s
app.use(sanitizeInputs);

// ── Content-Type enforcement ──────────────────────────────────
// Reject POST/PUT/PATCH that don't declare a proper media type
app.use("/api", enforceContentType);

// ── Request logging ──────────────────────────────────────────
app.use(morgan(isProd ? "combined" : "dev"));

// ── Rate limits ───────────────────────────────────────────────
// When REDIS_URL is set, counters are stored in Redis so all cluster
// workers share the same window — preventing per-worker bypass.
// passOnStoreError: true means if Redis is temporarily unavailable the
// request passes through rather than returning 500.
function makeRLStore(prefix: string) {
  if (!redis) return undefined;
  return new RedisStore({
    sendCommand: (...args: string[]) => (redis as any).sendCommand(args),
    prefix,
  });
}

// ── Who a request is, for rate-limit buckets ─────────────────
// Requests made through the website reach this server via Render's /api
// rewrite proxy, so req.ip is that proxy — the SAME address for every user
// of every org. Bucketing by req.ip alone meant the whole platform shared one
// tiny allowance: once ~20 token refreshes landed in 15 minutes, everyone's
// next refresh got 429 and the app logged them out. Buckets are now per
// signed-in user (from a verified token), else per submitted email/phone plus
// the caller's own address (first X-Forwarded-For hop, which Render fills
// with the real client IP).
function callerIp(req: express.Request): string {
  const first = ((req.headers["x-forwarded-for"] as string) || "").split(",")[0].trim();
  return ipKeyGenerator(first || req.ip || "unknown");
}
function verifiedUserId(token: string | undefined, secret: string | undefined): string | null {
  if (!token || !secret) return null;
  try {
    // Expired tokens still identify who is asking (the signature is checked);
    // whether they may do anything is decided later by the route itself.
    const p = jwt.verify(token, secret, { algorithms: ["HS256"], ignoreExpiration: true }) as { userId?: string };
    return typeof p.userId === "string" ? p.userId : null;
  } catch { return null; }
}
function requestUserId(req: express.Request): string | null {
  const header = req.headers.authorization;
  const bearer = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
  const cookies = (req as any).cookies ?? {};
  return verifiedUserId(bearer || cookies.bos_access, process.env.JWT_ACCESS_SECRET)
    ?? verifiedUserId(cookies.bos_refresh ?? req.body?.refreshToken, process.env.JWT_REFRESH_SECRET)
    ?? verifiedUserId(req.body?.tempToken, process.env.JWT_ACCESS_SECRET);
}
function userOrIpKey(req: express.Request): string {
  const uid = requestUserId(req);
  return uid ? `u:${uid}` : `ip:${callerIp(req)}`;
}
// Credential endpoints: the account being tried + where from, so one office
// (many staff, one IP) doesn't share a budget, and nobody can lock a user out
// from elsewhere by burning their attempts.
function credentialKey(req: express.Request): string {
  const uid = requestUserId(req);
  const ident = String(req.body?.email ?? req.body?.phone ?? "").trim().toLowerCase().slice(0, 120);
  const who = uid ? `u:${uid}` : ident ? `id:${ident}` : "anon";
  return `${who}|${callerIp(req)}`;
}

// Strict limit for auth — prevents brute force
const authLimiter = rateLimit({
  handler: rateLimitHit,
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: credentialKey,
  store: makeRLStore("rl_auth:"),
  passOnStoreError: true,
  message: { success: false, message: "Too many requests. Please try again in 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});

// General API limit — generous but stops abuse
const apiLimiter = rateLimit({
  handler: rateLimitHit,
  windowMs: 60 * 1000,
  max: 300,
  keyGenerator: userOrIpKey,
  store: makeRLStore("rl_api:"),
  passOnStoreError: true,
  message: { success: false, message: "Rate limit exceeded. Please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === "/api/health" || req.path === "/api/metrics",
});

// Chat / AI — prevent runaway LLM spend
const chatLimiter = rateLimit({
  handler: rateLimitHit,
  windowMs: 60 * 1000,
  max: 30,
  store: makeRLStore("rl_chat:"),
  passOnStoreError: true,
  message: { success: false, message: "Too many chat messages. Please wait a moment." },
  standardHeaders: true,
  legacyHeaders: false,
});

// WhatsApp webhook — unauthenticated by design (Meta can't log in as an
// org user), so this is its only real throttle; generous enough for a
// genuine burst of inbound messages, capped against abuse of the now
// signature-gated but still publicly reachable URL.
const whatsappWebhookLimiter = rateLimit({
  handler: rateLimitHit,
  windowMs: 60 * 1000,
  max: 120,
  store: makeRLStore("rl_wa_webhook:"),
  passOnStoreError: true,
  message: { success: false, message: "Rate limit exceeded." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Heavy endpoints — PDF/report generation, exports
const heavyLimiter = rateLimit({
  handler: rateLimitHit,
  windowMs: 60 * 1000,
  max: 15,
  keyGenerator: userOrIpKey,
  store: makeRLStore("rl_heavy:"),
  passOnStoreError: true,
  message: { success: false, message: "Too many export/report requests. Wait 1 minute." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Ultra-strict: 5 attempts per 15 min for OTP/2FA and password reset
const strictLimiter = rateLimit({
  handler: rateLimitHit,
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: credentialKey,
  store: makeRLStore("rl_strict:"),
  passOnStoreError: true,
  message: { success: false, message: "Too many attempts. Please wait 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: false,
});

// Public patient portal — 10 lookups per 15 min per IP.
const portalLimiter = rateLimit({
  handler: rateLimitHit,
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => `ip:${callerIp(req)}`,
  store: makeRLStore("rl_portal:"),
  passOnStoreError: true,
  message: { success: false, message: "Too many attempts. Please wait 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});
const portalLimiterLocal = rateLimit({
  handler: rateLimitHit,
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => `ip:${callerIp(req)}`,
  message: { success: false, message: "Too many attempts. Please wait 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});

// ── Fail-closed backstop for credential endpoints ────────────
// The limiters above use `passOnStoreError: true`, so if Redis is unreachable
// they stop limiting entirely — a brute-force window. These in-memory limiters
// have no external store and therefore always apply (per worker). They are set
// looser than the Redis limits so they only bite when Redis is actually down.
const authLimiterLocal = rateLimit({
  handler: rateLimitHit,
  windowMs: 15 * 60 * 1000,
  max: 40,
  keyGenerator: credentialKey,
  message: { success: false, message: "Too many requests. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});
const strictLimiterLocal = rateLimit({
  handler: rateLimitHit,
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: credentialKey,
  message: { success: false, message: "Too many attempts. Please wait 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Token refresh: needs a valid signed refresh token anyway, so this only caps
// runaway clients — per user, generous enough for several tabs and devices.
// (It used to share the 20-per-15-min LOGIN budget, platform-wide.)
const refreshLimiter = rateLimit({
  handler: rateLimitHit,
  windowMs: 15 * 60 * 1000,
  max: 150,
  keyGenerator: userOrIpKey,
  message: { success: false, message: "Too many requests. Please try again in a few minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});
// Backstop across all accounts tried from one address (credential stuffing).
const loginSourceLimiter = rateLimit({
  handler: rateLimitHit,
  windowMs: 15 * 60 * 1000,
  max: 200,
  keyGenerator: (req) => `ip:${callerIp(req)}`,
  message: { success: false, message: "Too many login attempts from this network. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

// ── Replay-attack guard ───────────────────────────────────────
// Requires X-Request-Timestamp (Unix ms) within ±5 min of server time
// on all high-value mutating auth endpoints.
app.use("/api/auth/login",          replayGuard, loginSourceLimiter, authLimiterLocal,   authLimiter);
app.use("/api/auth/register",       replayGuard, authLimiterLocal,   authLimiter);
app.use("/api/auth/forgot-password",replayGuard, strictLimiterLocal, strictLimiter);
app.use("/api/auth/reset-password", replayGuard, strictLimiterLocal, strictLimiter);
app.use("/api/auth/refresh",        replayGuard, refreshLimiter);
app.use("/api/auth/google-login",   authLimiterLocal,   authLimiter);
app.use("/api/auth/verify-phone-2fa", strictLimiterLocal, strictLimiter);
app.use("/api/auth/verify-2fa-login", strictLimiterLocal, strictLimiter);
app.use("/api/auth/change-password", authLimiterLocal,   authLimiter);
app.use("/api/auth/claim-super-admin", strictLimiterLocal, strictLimiter);
app.use("/api/auth/login-otp/request", replayGuard, strictLimiterLocal, strictLimiter);
app.use("/api/auth/login-otp/verify",  replayGuard, strictLimiterLocal, strictLimiter);
app.use("/api/auth/link-phone",        replayGuard, strictLimiterLocal, strictLimiter);
app.use("/api/auth/login-phone-otp",   replayGuard, strictLimiterLocal, strictLimiter);
app.use("/api/2fa",                 replayGuard, strictLimiterLocal, strictLimiter);
app.use("/api/gst",                 heavyLimiter);
app.use("/api/public/clinic",       authLimiterLocal, authLimiter);
// Public patient portal (code + mobile → medical record): keyed on IP alone so
// an attacker can't get fresh attempts by changing the phone number they send.
app.use("/api/health/portal",       portalLimiterLocal, portalLimiter);
// Public lead-form submissions (spam / flooding guard) — same per-IP budget.
app.post("/api/lead-forms/public/:id", portalLimiterLocal, portalLimiter);
app.use("/api",                     apiLimiter);
// Any successful write retires that organization's cached GET responses
// (see cacheMiddleware.ts) — lists show new/edited records immediately.
app.use("/api",                     invalidateOrgCacheOnWrite);

// ── Health + readiness checks ─────────────────────────────────
app.get("/api/health", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbBreaker.success();
    res.json({
      status: "ok",
      db: "connected",
      circuitBreaker: dbBreaker.getState(),
      timestamp: new Date().toISOString(),
      app: "BusinessOS API",
      // Commit this instance was built from (Render sets RENDER_GIT_COMMIT), so a
      // deploy can be confirmed from outside without logging in. The repo is public.
      commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null,
    });
  } catch (err) {
    dbBreaker.fail();
    res.status(503).json({
      status: "error",
      db: "disconnected",
      circuitBreaker: dbBreaker.getState(),
      timestamp: new Date().toISOString(),
    });
  }
});

// ── Metrics — latency, cache, circuit breaker ─────────────────
app.get("/api/metrics", (_req, res) => {
  const mem = process.memoryUsage();
  res.json({
    uptime: Math.round(process.uptime()),
    memoryMB: {
      heapUsed:  Math.round(mem.heapUsed  / 1_048_576),
      heapTotal: Math.round(mem.heapTotal / 1_048_576),
      rss:       Math.round(mem.rss       / 1_048_576),
    },
    cache: apiCache.stats(),
    circuitBreaker: {
      state:    dbBreaker.getState(),
      failures: dbBreaker.getFailures(),
    },
    timestamp: new Date().toISOString(),
  });
});

// ── Routes ───────────────────────────────────────────────────
app.use("/api/auth",           authRoutes);
app.use("/api/organizations",  orgRoutes);
app.use("/api/parties",        withCache(30_000), partyRoutes);
app.use("/api/inventory",      withCache(30_000), inventoryRoutes);
app.use("/api/purchase-orders",purchaseRoutes);
app.use("/api/sales-orders",   salesRoutes);
app.use("/api/finance",        financeRoutes);
app.use("/api/hr",             withCache(60_000), hrRoutes);
app.use("/api/projects",       withCache(20_000), projectsRoutes);
app.use("/api/leads",          withCache(20_000), leadsRoutes);
app.use("/api/support",        supportRoutes);
app.use("/api/trade",          tradeRoutes);
app.use("/api/retail",         retailRoutes);
app.use("/api/warehouses",     warehouseRoutes);
app.use("/api/super-admin",    superAdminRoutes);
app.use("/api/org-admin",      orgAdminRoutes);
app.use("/api/access",         accessControlRoutes);
app.use("/api/goods-entries",  goodsEntryRoutes);
app.use("/api/email",          emailRoutes);
app.use("/api/deals",          dealRoutes);
app.use("/api/quotations",     quotationRoutes);
app.use("/api/search",         searchRoutes);
app.use("/api/documents",      documentRoutes);
app.use("/api/notifications",  notificationRoutes);
app.use("/api/gst",            gstRoutes);
app.use("/api/approvals",      approvalRoutes);
app.use("/api/payments",       paymentRoutes);
app.use("/api/batches",        batchRoutes);
app.use("/api/2fa",            twoFactorRoutes);
app.use("/api/comments",       commentsRoutes);
app.use("/api/tds",            tdsRoutes);
app.use("/api/duplicates",    duplicateRoutes);
app.use("/api/einvoice",      einvoiceRoutes);
app.use("/api/ewaybill",      ewaybillRoutes);
app.use("/api/budgets",       budgetRoutes);
app.use("/api/bom",           bomRoutes);
app.use("/api/portal",        portalRoutes);
app.use("/api/currency",      currencyRoutes);
app.use("/api/reconciliation", reconciliationRoutes);
app.use("/api/webhooks",       webhookRoutes);
app.use("/api/it-projects",   withCache(15_000), itProjectRoutes);
app.use("/api/sprints",       sprintRoutes);
app.use("/api/public",        publicProjectRoutes);
app.use("/api/gmail",         gmailRoutes);
app.use("/api/email-accounts", emailAccountRoutes);
app.use("/api/appointments",  appointmentRoutes);
app.use("/api/automations",   automationRoutes);
app.use("/api/whatsapp/webhook", whatsappWebhookLimiter);
app.use("/api/whatsapp",      whatsappRoutes);
app.use("/api/lead-forms",    leadFormRoutes);
app.use("/api/public/clinic", publicHealthRoutes);
app.use("/api/sessions",      sessionRoutes);
app.use("/api/api-keys",      apiKeyRoutes);
app.use("/api/security",      securityRoutes);
app.use("/api/bugs",          bugsRoutes);
app.use("/api/time-tracking", timeTrackingRoutes);
app.use("/api/telecalling",   telecallingRoutes);
app.use("/api/services",      servicesRoutes);
app.use("/api/stock-market",  stockMarketRoutes);
app.use("/api/health",        healthRoutes);
app.use("/api/custom-fields", customFieldRoutes);
app.use("/api/branding",      brandingRoutes);
app.use("/api/compliance",    complianceRoutes);
app.use("/api/restaurant",    restaurantRoutes);
app.use("/api/hotel",         hotelRoutes);
app.use("/api/receptionist",  receptionistRoutes);
app.use("/api/push",          pushRoutes);
app.use("/api/chatbot",       chatLimiter, chatbotRoutes);
app.use("/api/contact",       contactRoutes);
// No withCache here: several WBA responses (/me, /projects) vary per-user for
// the same URL (access level, staff-scoped visibility) — withCache keys only
// on orgId+URL, so it would serve one user's response to another.
app.use("/api/wba",           wbaRoutes);
// Same reason as WBA above: since Cars sections (Buyer/Seller/Vehicles &
// Insurance) became independently grantable per user, the exact same URL
// (e.g. GET /cars/leads) legitimately returns different data — or should be
// outright forbidden — depending on which sections the calling user holds.
// withCache's orgId+URL key can't tell two users in the same org apart, so
// it was serving one user's cached (and differently-authorized) response to
// another, bypassing requireCarsSection entirely on a cache hit.
app.use("/api/cars",          carsRoutes);
app.use("/api/tailoring",     withCache(20_000), tailoringRoutes);

// ── 404 ──────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

// ── Error handler ─────────────────────────────────────────────
app.use(errorHandler);

// ── Start server ─────────────────────────────────────────────
const server = app.listen(PORT, () => {
  console.log(`\n  BusinessOS API  ->  http://localhost:${PORT}`);
  console.log(`  Health       ->  http://localhost:${PORT}/api/health`);
  console.log(`  Env          ->  ${process.env.NODE_ENV || "development"}\n`);
  startCronJobs();
  startSecurityMonitor();
});

// ── Graceful shutdown ─────────────────────────────────────────
async function shutdown(signal: string) {
  console.log(`\n${signal} received. Shutting down gracefully…`);
  server.close(async () => {
    await prisma.$disconnect();
    console.log("Server closed. Bye.");
    process.exit(0);
  });
  // Force exit after 10s if connections linger
  setTimeout(() => { console.error("Forced exit."); process.exit(1); }, 10_000);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));
process.on("uncaughtException",  (err) => { console.error("Uncaught exception:", err); });
process.on("unhandledRejection", (reason) => { console.error("Unhandled rejection:", reason); });

export default app;
