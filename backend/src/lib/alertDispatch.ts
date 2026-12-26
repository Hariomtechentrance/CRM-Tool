import { prisma } from "./prisma";
import { sendEmail } from "../utils/email";
import { createNotification } from "../controllers/notifications.controller";
import { sendPushToUser } from "./webPush";
import { cachedLoad } from "./cache";

// Lead and customer names reach these emails from public lead forms, so
// they are escaped: otherwise a submitted name like <a href=…>Pay here</a>
// would arrive as a working link in every team member's inbox.
function esc(v: string): string {
  return v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

interface AlertParams {
  organizationId: string;
  // A specific user to notify, or null/undefined to broadcast to every
  // active member of the org (used when a lead/customer has no owner yet).
  userId?: string | null;
  type: string;
  title: string;
  message: string;
  link: string;
}

// Fires an alert across all three channels: in-app notification bell,
// browser push (if the recipient has subscribed), and email. If userId
// is unset, every active member of the org gets it — this is what makes
// "an unassigned lead is everyone's responsibility" actually work.
export async function dispatchAlert(params: AlertParams): Promise<void> {
  const { organizationId, userId, type, title, message, link } = params;

  // The in-app notification goes first: the cron jobs' "already alerted?"
  // check looks for it, so if it can't be written nothing else is sent.
  await createNotification({ organizationId, userId: userId ?? undefined, type, title, message, link });

  // Push, recipient lookup and org name don't depend on each other: one DB
  // round trip instead of three back to back. A cron run alerts on many leads
  // of the same org, so the member list and org name are reused for a minute
  // instead of being re-read for every lead.
  const [, recipients, org] = await Promise.all([
    sendPushToUser(organizationId, userId, { title, message, link }),
    userId
      ? prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true } }).then((u) => (u ? [u] : []))
      : cachedLoad(`alert:members:${organizationId}`, 60_000, () =>
          prisma.organizationMember
            .findMany({ where: { organizationId, isActive: true }, include: { user: { select: { email: true, name: true } } } })
            .then((members) => members.map((m) => m.user))),
    cachedLoad(`alert:orgname:${organizationId}`, 60_000, () =>
      prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } })),
  ]);
  const appUrl = (process.env.FRONTEND_URL || "").split(",")[0].trim().replace(/\/$/, "");

  for (const r of recipients) {
    try {
      await sendEmail({
        to: r.email,
        subject: title,
        html: `
          <div style="font-family:Inter,sans-serif;max-width:520px;margin:0 auto;padding:32px">
            <h2 style="color:#f59e0b;margin:0 0 8px">${esc(title)}</h2>
            <p style="color:#555;margin:0 0 16px">Hi ${esc(r.name)},</p>
            <p style="color:#555">${esc(message)}</p>
            ${appUrl ? `<p style="margin-top:24px"><a href="${appUrl}${link}" style="background:#6366f1;color:white;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:600">Open in BusinessOS</a></p>` : ""}
            <p style="color:#888;font-size:13px;margin-top:24px">— ${esc(org?.name ?? "BusinessOS")}</p>
          </div>
        `,
      });
    } catch (e) {
      console.error(`[Alert] Email failed for ${r.email}:`, e);
    }
  }
}
