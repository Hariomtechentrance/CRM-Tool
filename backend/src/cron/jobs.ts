import { pruneSecurityData } from "../lib/securityMonitor";
import cron from "node-cron";
import https from "https";
import http from "http";
import { prisma } from "../lib/prisma";
import { nextDocNumber, SEQ } from "../utils/docNumber";
import { sendEmail } from "../utils/email";
import { createNotification } from "../controllers/notifications.controller";
import { dispatchAlert } from "../lib/alertDispatch";

// ── Shared helpers ────────────────────────────────────────────
const DAY_MS = 24 * 3600000;
const REMINDER_DAYS = [3, 7, 15, 30];

// Reads every matching row in pages of 500 (by id), instead of one capped
// read. The old "take: 100 / 50 / 200" caps meant that once there were more
// rows than that, the rest were never alerted. MAX_PAGES is only a safety
// stop (50 000 rows per run).
const PAGE_SIZE = 500;
const MAX_PAGES = 100;
type PageArgs = { take: number; orderBy: { id: "asc" }; skip?: number; cursor?: { id: string } };

async function allPages<T extends { id: string }>(read: (page: PageArgs) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const rows = await read({ take: PAGE_SIZE, orderBy: { id: "asc" }, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}) });
    out.push(...rows);
    if (rows.length < PAGE_SIZE) return out;
    cursor = rows[rows.length - 1].id;
  }
  console.warn(`[CRON] stopped after ${MAX_PAGES * PAGE_SIZE} rows`);
  return out;
}

// "Was this already alerted recently?" for a whole batch in one query,
// instead of one findFirst per row (100 rows = 100 DB round trips before).
// Returns a set of "orgId|link"; callers add to it as they alert, so two
// rows with the same link in one run still alert once, as before.
async function recentlyAlerted(type: string, links: string[], withinMs: number): Promise<Set<string>> {
  const unique = [...new Set(links)];
  const seen = new Set<string>();
  // Chunked so a very large run never sends one giant IN (...) list.
  for (let i = 0; i < unique.length; i += 1000) {
    const rows = await prisma.notification.findMany({
      where: { type, link: { in: unique.slice(i, i + 1000) }, createdAt: { gt: new Date(Date.now() - withinMs) } },
      select: { organizationId: true, link: true },
    });
    for (const r of rows) seen.add(`${r.organizationId}|${r.link}`);
  }
  return seen;
}

// The "overdue" nags are meant for 9 AM India time, like every schedule
// below. getHours() is the server's own clock — UTC on Render — so they went
// out at 2:30 PM IST, and "start of day" was 5:30 AM IST.
const IST_OFFSET_MS = 330 * 60000;
function istClock(now: Date) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return {
    hour: ist.getUTCHours(),
    minute: ist.getUTCMinutes(),
    startOfDay: new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS),
  };
}

// ── Payment Reminders ─────────────────────────────────────────
// Runs daily at 9:00 AM — finds overdue invoices and sends email reminders
async function runPaymentReminders() {
  console.log("[CRON] Running payment reminders…");
  try {
    const now = new Date();
    // Reminders go out on exactly day 3, 7, 15 and 30. Ask the DB only for
    // invoices on those days (floor((now - due) / 1 day) = d  ⇔  due is in
    // (now - (d+1) days, now - d days]). Before, it read the first 200
    // overdue invoices in any order and filtered here, so once there were
    // more than 200 overdue invoices, reminders were silently skipped.
    const overdueInvoices = await allPages((page) =>
      prisma.invoice.findMany({
        ...page,
        where: {
          status: { in: ["SENT", "PARTIAL"] },
          balanceDue: { gt: 0 },
          OR: REMINDER_DAYS.map((d) => ({
            dueDate: { gt: new Date(now.getTime() - (d + 1) * DAY_MS), lte: new Date(now.getTime() - d * DAY_MS) },
          })),
        },
        include: {
          organization: true,
          party: true,
        },
      }));

    for (const inv of overdueInvoices) {
      if (!inv.party?.email) continue;

      const daysOverdue = Math.floor((now.getTime() - inv.dueDate!.getTime()) / 86400000);
      // Send reminders at 3, 7, 15, 30 days overdue
      if (!REMINDER_DAYS.includes(daysOverdue)) continue;

      try {
        await sendEmail({
          to: inv.party.email,
          subject: `Payment Reminder — Invoice ${inv.invoiceNumber} is ${daysOverdue} days overdue`,
          html: `
            <div style="font-family:Inter,sans-serif;max-width:520px;margin:0 auto;padding:32px">
              <h2 style="color:#ef4444;margin:0 0 8px">Payment Overdue</h2>
              <p style="color:#555;margin:0 0 16px">Dear ${inv.party.name},</p>
              <p style="color:#555">This is a reminder that invoice <strong>${inv.invoiceNumber}</strong>
              from <strong>${inv.organization.name}</strong> is <strong>${daysOverdue} days overdue</strong>.</p>
              <div style="background:#f9f9f9;border-radius:8px;padding:16px;margin:20px 0">
                <div style="display:flex;justify-content:space-between;margin-bottom:8px">
                  <span style="color:#888">Invoice #</span>
                  <strong>${inv.invoiceNumber}</strong>
                </div>
                <div style="display:flex;justify-content:space-between;margin-bottom:8px">
                  <span style="color:#888">Due Date</span>
                  <strong>${inv.dueDate?.toLocaleDateString("en-IN")}</strong>
                </div>
                <div style="display:flex;justify-content:space-between">
                  <span style="color:#888">Balance Due</span>
                  <strong style="color:#ef4444">₹${inv.balanceDue.toLocaleString("en-IN")}</strong>
                </div>
              </div>
              <p style="color:#555">Please arrange payment at the earliest to avoid any disruption.</p>
              <p style="color:#888;font-size:13px">— ${inv.organization.name}</p>
            </div>
          `,
        });

        // Create in-app notification for org owner
        await createNotification({
          organizationId: inv.organizationId,
          type: "INVOICE_OVERDUE",
          title: `Invoice ${inv.invoiceNumber} overdue`,
          message: `${inv.party.name} — ₹${inv.balanceDue.toLocaleString("en-IN")} due (${daysOverdue}d overdue)`,
          link: "/accounts",
        });
      } catch (e) {
        console.error(`[CRON] Failed reminder for invoice ${inv.invoiceNumber}:`, e);
      }
    }

    console.log(`[CRON] Payment reminders done. Checked ${overdueInvoices.length} overdue invoices.`);
  } catch (e) {
    console.error("[CRON] Payment reminders failed:", e);
  }
}

// ── Recurring Invoices ────────────────────────────────────────
// Runs daily at 8:00 AM — auto-generates invoices from recurring templates
async function runRecurringInvoices() {
  console.log("[CRON] Running recurring invoices…");
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const due = await prisma.recurringInvoice.findMany({
      where: { isActive: true, nextRunDate: { lte: today } },
      include: { organization: true },
    });

    for (const rec of due) {
      try {
        const items = rec.items as Array<{ description: string; quantity: number; unitPrice: number; taxRate: number; taxAmount: number; total: number }>;

        // Same counter as invoices created by hand (this used to count every
        // invoice type, so it and manual invoices picked clashing numbers).
        const invoiceNumber = await nextDocNumber(rec.organizationId, SEQ.invoice("SALES"));

        await prisma.invoice.create({
          data: {
            organizationId: rec.organizationId,
            partyId: rec.partyId,
            invoiceNumber,
            invoiceDate: new Date(),
            dueDate: new Date(Date.now() + 15 * 86400000),
            subtotal: rec.subtotal,
            taxAmount: rec.taxAmount,
            total: rec.total,
            balanceDue: rec.total,
            notes: rec.notes,
            status: rec.autoSend ? "SENT" : "DRAFT",
            items: {
              create: items.map(i => ({
                description: i.description,
                quantity: i.quantity,
                unitPrice: i.unitPrice,
                taxRate: i.taxRate,
                taxAmount: i.taxAmount,
                total: i.total,
              })),
            },
          },
        });

        // Advance the next run date
        const next = new Date(rec.nextRunDate);
        switch (rec.frequency) {
          case "WEEKLY":    next.setDate(next.getDate() + 7); break;
          case "MONTHLY":   next.setMonth(next.getMonth() + 1); break;
          case "QUARTERLY": next.setMonth(next.getMonth() + 3); break;
          case "YEARLY":    next.setFullYear(next.getFullYear() + 1); break;
        }
        await prisma.recurringInvoice.update({ where: { id: rec.id }, data: { nextRunDate: next } });

        await createNotification({
          organizationId: rec.organizationId,
          type: "RECURRING_INVOICE",
          title: "Recurring invoice generated",
          message: `Invoice ${invoiceNumber} auto-created from recurring template`,
          link: "/accounts",
        });
      } catch (e) {
        console.error(`[CRON] Failed recurring invoice ${rec.id}:`, e);
      }
    }

    console.log(`[CRON] Recurring invoices done. Processed ${due.length} templates.`);
  } catch (e) {
    console.error("[CRON] Recurring invoices failed:", e);
  }
}

// ── Stock Alerts ──────────────────────────────────────────────
// Runs every 6 hours — notifies when stock hits reorder level
async function runStockAlerts() {
  try {
    // Use raw query to compare currentStock <= reorderLevel on the same row.
    // Paged by id: the old LIMIT 100 (no order) meant products past the first
    // 100 low-stock rows across all orgs never got an alert.
    const lowStock: Array<{
      id: string; name: string; unit: string; currentStock: number;
      reorderLevel: number; organizationId: string;
    }> = [];
    let after = "";
    for (let i = 0; i < MAX_PAGES; i++) {
      const rows = await prisma.$queryRaw<typeof lowStock>`
        SELECT id, name, unit, "currentStock", "reorderLevel", "organizationId"
        FROM "Product"
        WHERE status = 'ACTIVE' AND "currentStock" <= "reorderLevel" AND id > ${after}
        ORDER BY id
        LIMIT ${PAGE_SIZE}
      `;
      lowStock.push(...rows);
      if (rows.length < PAGE_SIZE) break;
      after = rows[rows.length - 1].id;
    }

    // Skip if already notified in last 24h
    const done = await recentlyAlerted("LOW_STOCK", lowStock.map((p) => `/inventory?product=${p.id}`), DAY_MS);
    for (const p of lowStock) {
      const link = `/inventory?product=${p.id}`;
      const key = `${p.organizationId}|${link}`;
      if (done.has(key)) continue;

      await createNotification({
        organizationId: p.organizationId,
        type: "LOW_STOCK",
        title: "Low stock alert",
        message: `${p.name} — only ${p.currentStock} ${p.unit} left (reorder at ${p.reorderLevel})`,
        link,
      });
      done.add(key);
    }
  } catch (e) {
    console.error("[CRON] Stock alerts failed:", e);
  }
}

// ── Expiry Alerts ─────────────────────────────────────────────
// Runs daily at 7:00 AM — notifies when product batches are expiring within 30 days
async function runExpiryAlerts() {
  try {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() + 30);

    const batches = await allPages((page) => (prisma as any).productBatch.findMany({
      ...page,
      where: {
        isActive: true,
        quantity: { gt: 0 },
        expiryDate: { lte: cutoff, not: null },
      },
      include: { product: { select: { id: true, name: true } } },
    }) as Promise<any[]>);

    const done = await recentlyAlerted("EXPIRY_ALERT", batches.map((b) => `/inventory?product=${b.productId}`), DAY_MS);
    for (const batch of batches) {
      const daysLeft = Math.floor((new Date(batch.expiryDate).getTime() - Date.now()) / 86400000);
      if (daysLeft < 0) continue;

      // One alert per product per day, even if it has several expiring batches.
      const link = `/inventory?product=${batch.productId}`;
      const key = `${batch.organizationId}|${link}`;
      if (done.has(key)) continue;

      await createNotification({
        organizationId: batch.organizationId,
        type: "EXPIRY_ALERT",
        title: "Batch expiring soon",
        message: `${batch.product.name} — Batch ${batch.batchNumber} expires in ${daysLeft} day${daysLeft === 1 ? "" : "s"} (qty: ${batch.quantity})`,
        link,
      });
      done.add(key);
    }
  } catch (e) {
    console.error("[CRON] Expiry alerts failed:", e);
  }
}

// ── Lead Follow-up Reminders ──────────────────────────────────
// Runs every 5 min, alerting on a tight (10-min) lookahead window so the
// alert lands close to the actual scheduled time rather than up to an
// hour early. Assigned lead -> only the assignee is alerted; unassigned
// ("fresh") lead -> every active team member is, across all three
// channels (in-app, browser push, email).
async function runLeadFollowUpReminders() {
  try {
    const now = new Date();
    const window = new Date(now.getTime() + 10 * 60000); // next 10 min

    // Every lead due in the window. The old take: 100 (across all orgs)
    // meant that on a busy morning, leads past the first 100 got no alert.
    const leads = await allPages((page) => prisma.lead.findMany({
      ...page,
      where: {
        nextFollowUpDate: { gte: now, lte: window },
        status: { notIn: ["WON", "LOST"] },
      },
      select: { id: true, organizationId: true, assignedToId: true, name: true, company: true },
    }));

    // Deduplicate — skip if already notified in last hour
    const done = await recentlyAlerted("FOLLOW_UP_DUE", leads.map((l) => `/marketing?lead=${l.id}`), 3600000);
    for (const lead of leads) {
      const link = `/marketing?lead=${lead.id}`;
      if (done.has(`${lead.organizationId}|${link}`)) continue;
      await dispatchAlert({
        organizationId: lead.organizationId,
        userId: lead.assignedToId,
        type: "FOLLOW_UP_DUE",
        title: "Follow-up due",
        message: `${lead.name}${lead.company ? ` (${lead.company})` : ""} — follow up scheduled now`,
        link,
      });
    }

    // Overdue follow-ups — notify once daily at 9 AM IST (check hour)
    const ist = istClock(now);
    if (ist.hour === 9 && ist.minute < 5) {
      // Still capped at 50 a day: each one emails the assignee (or, when
      // unassigned, the whole team), so this is a daily nudge, not a flood.
      const overdue = await prisma.lead.findMany({
        where: {
          nextFollowUpDate: { lt: ist.startOfDay },
          status: { notIn: ["WON", "LOST"] },
        },
        select: { id: true, organizationId: true, assignedToId: true, name: true },
        take: 50,
      });

      const doneOverdue = await recentlyAlerted("FOLLOW_UP_OVERDUE", overdue.map((l) => `/marketing?lead=${l.id}`), DAY_MS);
      for (const lead of overdue) {
        const link = `/marketing?lead=${lead.id}`;
        if (doneOverdue.has(`${lead.organizationId}|${link}`)) continue;
        await dispatchAlert({
          organizationId: lead.organizationId,
          userId: lead.assignedToId,
          type: "FOLLOW_UP_OVERDUE",
          title: "Overdue follow-up",
          message: `${lead.name} — follow-up was missed! Update status or reschedule.`,
          link,
        });
      }
    }
  } catch (e) {
    console.error("[CRON] Lead follow-up reminders failed:", e);
  }
}

// ── CRM Contact Follow-up Reminders ─────────────────────────────
// Runs every 5 min on a tight 10-min lookahead (mirrors the Lead job
// above). Alerts the customer's assigned owner if one is set; otherwise
// — a "fresh"/unowned customer — every active team member is alerted,
// since nobody specifically owns following up with them yet.
async function runPartyFollowUpReminders() {
  try {
    const now = new Date();
    const window = new Date(now.getTime() + 10 * 60000); // next 10 min

    const due = await allPages((page) => prisma.communication.findMany({
      ...page,
      where: { followUpDate: { gte: now, lte: window } },
      include: { party: { select: { name: true, assignedToId: true } } },
    }));

    // One alert per customer per hour, even if two follow-ups land together.
    const done = await recentlyAlerted("PARTY_FOLLOW_UP_DUE", due.map((c) => `/crm/${c.partyId}`), 3600000);
    for (const comm of due) {
      const link = `/crm/${comm.partyId}`;
      const key = `${comm.organizationId}|${link}`;
      if (done.has(key)) continue;

      await dispatchAlert({
        organizationId: comm.organizationId,
        userId: comm.party.assignedToId,
        type: "PARTY_FOLLOW_UP_DUE",
        title: "Follow-up due",
        message: `${comm.party.name} — follow up scheduled now`,
        link,
      });
      done.add(key);
    }

    // Overdue follow-ups — notify once daily at 9 AM IST (check hour)
    const ist = istClock(now);
    if (ist.hour === 9 && ist.minute < 5) {
      const overdue = await prisma.communication.findMany({
        where: { followUpDate: { lt: ist.startOfDay, not: null } },
        include: { party: { select: { name: true, assignedToId: true } } },
        take: 50,
      });

      const doneOverdue = await recentlyAlerted("PARTY_FOLLOW_UP_OVERDUE", overdue.map((c) => `/crm/${c.partyId}`), DAY_MS);
      for (const comm of overdue) {
        const link = `/crm/${comm.partyId}`;
        const key = `${comm.organizationId}|${link}`;
        if (doneOverdue.has(key)) continue;
        await dispatchAlert({
          organizationId: comm.organizationId,
          userId: comm.party.assignedToId,
          type: "PARTY_FOLLOW_UP_OVERDUE",
          title: "Overdue follow-up",
          message: `${comm.party.name} — follow-up was missed! Log a new one to reschedule.`,
          link,
        });
        doneOverdue.add(key);
      }
    }
  } catch (e) {
    console.error("[CRON] Party follow-up reminders failed:", e);
  }
}

// ── Appointment Reminders ─────────────────────────────────────
// Runs every 15 min — sends reminders 30 min before appointments
async function runAppointmentReminders() {
  try {
    const db = prisma as any;
    const now = new Date();
    const window = new Date(now.getTime() + 35 * 60000); // 35 min ahead

    // All due appointments, not just the first 50 (the rest were missed).
    const appointments = await allPages((page) => db.appointment.findMany({
      ...page,
      where: {
        remindAt: { gte: now, lte: window },
        reminderSent: false,
        status: { in: ["SCHEDULED", "CONFIRMED"] },
      },
    }) as Promise<any[]>);

    // Marked sent 50 at a time (not one UPDATE per appointment, and not all
    // at the very end, so a crash mid-run can't re-send the whole batch).
    let sent: string[] = [];
    const markSent = async () => {
      if (!sent.length) return;
      const ids = sent;
      sent = [];
      await db.appointment.updateMany({ where: { id: { in: ids } }, data: { reminderSent: true } });
    };
    for (const appt of appointments) {
      try {
        const minutesAway = Math.round((new Date(appt.scheduledAt).getTime() - now.getTime()) / 60000);
        await createNotification({
          organizationId: appt.organizationId,
          type: "APPOINTMENT_REMINDER",
          title: `Appointment in ${minutesAway} min`,
          message: `${appt.title}${appt.location ? ` — ${appt.location}` : ""}${appt.meetingLink ? ` | ${appt.meetingLink}` : ""}`,
          link: `/appointments`,
          userId: appt.assignedToId ?? undefined,
        });
        sent.push(appt.id);
        if (sent.length >= 50) await markSent();
      } catch {}
    }
    await markSent();
  } catch (e) {
    console.error("[CRON] Appointment reminders failed:", e);
  }
}

// ── Keep-alive ping ───────────────────────────────────────────
// Render free tier spins a service down after ~15 min with no inbound HTTP
// traffic. Hitting our own PUBLIC url (RENDER_EXTERNAL_URL) sends a request out
// to the internet and back in as real inbound traffic, which resets that idle
// timer. Runs every 5 min so there's always fresh activity well before the
// cutoff. NOTE: this only works while the process is alive — after a deploy or
// crash the server is already asleep and can't ping itself. The external
// pinger in .github/workflows/keep-alive.yml covers that case.
function runKeepAlive() {
  const base = process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT || 10000}`;
  const url  = `${base}/api/health`;
  const mod  = url.startsWith("https") ? https : http;
  mod.get(url, (res) => {
    res.resume(); // drain so socket is released
    console.log(`[CRON] Keep-alive ping → ${res.statusCode}`);
  }).on("error", (e) => {
    console.warn("[CRON] Keep-alive ping failed:", e.message);
  });
}

// ── Register all cron jobs ────────────────────────────────────
// ── Run each scheduled job once, however many processes are up ─
// startCronJobs() runs in every server process: each cluster worker
// (WEB_CONCURRENCY) and each Render instance. Without a claim, N processes
// meant every reminder email sent N times and every recurring invoice
// generated N times. Each process tries to insert (job, slot); only the one
// whose insert succeeds runs the job. slot = the scheduled minute, rounded
// so a few hundred ms of clock difference between machines can't split one
// run into two slots.
export function cronSlot(at: Date = new Date()): string {
  return new Date(Math.round(at.getTime() / 60_000) * 60_000).toISOString();
}

export async function claimCronRun(job: string, slot: string): Promise<boolean> {
  try {
    // ON CONFLICT DO NOTHING: count is 1 for the process that got the run,
    // 0 for every other one — no error (and no error log line) for losers.
    const { count } = await prisma.cronRun.createMany({ data: [{ job, slot }], skipDuplicates: true });
    return count === 1;
  } catch (e: any) {
    // DB unreachable etc.: skip this run rather than risk a duplicate; the
    // job's next slot will try again.
    console.error(`[CRON] ${job}: could not claim run ${slot} —`, e?.message ?? e);
    return false;
  }
}

function once(job: string, fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    if (!(await claimCronRun(job, cronSlot()))) return;
    await fn();
  };
}

async function pruneCronRuns() {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  await prisma.cronRun.deleteMany({ where: { createdAt: { lt: cutoff } } }).catch((e) => console.error("[CRON] prune failed:", e?.message ?? e));
}

export function startCronJobs() {
  // Keep-alive — every 5 min to prevent Render free tier sleep (15 min idle
  // cutoff). Not claimed: it's a harmless self-ping and each instance needs its own.
  cron.schedule("*/5 * * * *", runKeepAlive);
  runKeepAlive(); // fire once on boot so the idle timer starts fresh immediately

  // Payment reminders — daily at 9:00 AM
  cron.schedule("0 9 * * *", once("payment-reminders", runPaymentReminders), { timezone: "Asia/Kolkata" });

  // Recurring invoices — daily at 8:00 AM
  cron.schedule("0 8 * * *", once("recurring-invoices", runRecurringInvoices), { timezone: "Asia/Kolkata" });

  // Stock alerts — every 6 hours
  cron.schedule("0 */6 * * *", once("stock-alerts", runStockAlerts), { timezone: "Asia/Kolkata" });

  // Expiry alerts — daily at 7:00 AM
  cron.schedule("0 7 * * *", once("expiry-alerts", runExpiryAlerts), { timezone: "Asia/Kolkata" });

  // Lead follow-up reminders — every 5 min (tight window so alerts land close to the actual scheduled time)
  cron.schedule("*/5 * * * *", once("lead-followups", runLeadFollowUpReminders), { timezone: "Asia/Kolkata" });

  // CRM contact (customer/supplier) follow-up reminders — every 5 min
  cron.schedule("*/5 * * * *", once("party-followups", runPartyFollowUpReminders), { timezone: "Asia/Kolkata" });

  // Appointment reminders — every 15 min
  cron.schedule("*/15 * * * *", once("appointment-reminders", runAppointmentReminders), { timezone: "Asia/Kolkata" });

  // Housekeeping for the run claims above — daily at 3:30 AM
  cron.schedule("30 3 * * *", once("prune-cron-runs", pruneCronRuns), { timezone: "Asia/Kolkata" });

  // Attack-monitor history older than 90 days — daily at 3:40 AM
  cron.schedule("40 3 * * *", once("prune-security", () => pruneSecurityData().catch((e) => console.error("[CRON] security prune failed:", e?.message ?? e))), { timezone: "Asia/Kolkata" });

  console.log("[CRON] Jobs registered: payment reminders, recurring invoices, stock alerts, expiry alerts, lead follow-ups, party follow-ups, appointment reminders, keep-alive");
}

// For tests only: lets the scale tests run a job directly.
export const cronJobsForTest = {
  runPaymentReminders,
  runStockAlerts,
  runExpiryAlerts,
  runLeadFollowUpReminders,
  runPartyFollowUpReminders,
  runAppointmentReminders,
};
