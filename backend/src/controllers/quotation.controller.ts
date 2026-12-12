import { Response } from "express";
import { prisma } from "../lib/prisma";
import { OrgRequest } from "../middleware/orgContext";
import { ok, notFound, serverError } from "../utils/response";

const PARTY_SUMMARY = { select: { id: true, name: true, email: true, phone: true, mobile: true } } as const;

const QUOTATION_CATEGORIES = new Set(["PARTS", "LABOUR", "OUTSIDE"]);
const optText = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const optDate = (v: unknown): Date | null => {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};

export async function listQuotations(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const status = req.query.status as string | undefined;
    const search = req.query.search as string | undefined;
    const limit = parseInt((req.query.limit as string) || "100");

    const where: any = { organizationId: orgId };
    if (status) where.status = status;
    if (search) {
      where.OR = [
        { quotationNumber: { contains: search, mode: "insensitive" } },
        { subject: { contains: search, mode: "insensitive" } },
        { party: { name: { contains: search, mode: "insensitive" } } },
      ];
    }

    const quotations = await prisma.quotation.findMany({
      where,
      include: {
        party: PARTY_SUMMARY,
        items: true,
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    ok(res, { quotations });
  } catch (e) { serverError(res, e); }
}

export async function getQuotationStats(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const scope = { organizationId: orgId };
    const [total, accepted, sent, draft] = await Promise.all([
      prisma.quotation.count({ where: scope }),
      prisma.quotation.count({ where: { ...scope, status: "ACCEPTED" } }),
      prisma.quotation.count({ where: { ...scope, status: "SENT" } }),
      prisma.quotation.count({ where: { ...scope, status: "DRAFT" } }),
    ]);
    const acceptedValue = await prisma.quotation.aggregate({
      where: { ...scope, status: "ACCEPTED" },
      _sum: { total: true },
    });
    ok(res, { total, accepted, sent, draft, acceptedValue: acceptedValue._sum.total || 0 });
  } catch (e) { serverError(res, e); }
}

export async function getQuotation(req: OrgRequest, res: Response): Promise<void> {
  try {
    const id = req.params.id as string;
    const orgId = req.organizationId!;
    const q = await prisma.quotation.findFirst({
      where: { id, organizationId: orgId },
      include: {
        party: true,
        items: { include: { product: { select: { id: true, name: true, sku: true } } } },
      },
    });
    if (!q) { res.status(404).json({ success: false, message: "Not found" }); return; }
    ok(res, q);
  } catch (e) { serverError(res, e); }
}

export async function createQuotation(req: OrgRequest, res: Response): Promise<void> {
  try {
    const orgId = req.organizationId!;
    const { partyId, customer, subject, validUntil, notes, terms, items, vehicleName, registrationNo, kms, quotationDate, approvalDate, advance } = req.body;

    // A customer can be given as plain details instead of an existing Party
    // (the Car Resale module picks them from its own leads, which aren't
    // Parties). Reuse this org's Party with the same 10-digit phone if there
    // is one, otherwise create it, so repeat quotations land on one record.
    let resolvedPartyId: string | null = partyId || null;
    const customerName = typeof customer?.name === "string" ? customer.name.trim().slice(0, 200) : "";
    if (!resolvedPartyId && customerName) {
      const phone = String(customer?.phone ?? "").replace(/\D/g, "").slice(-10) || null;
      const email = typeof customer?.email === "string" && customer.email.trim() ? customer.email.trim() : null;
      const existingParty = phone
        ? await prisma.party.findFirst({ where: { organizationId: orgId, OR: [{ phone }, { mobile: phone }] }, select: { id: true } })
        : null;
      resolvedPartyId = existingParty
        ? existingParty.id
        : (await prisma.party.create({ data: { organizationId: orgId, type: "CUSTOMER", name: customerName, phone, email }, select: { id: true } })).id;
    }

    const count = await prisma.quotation.count({ where: { organizationId: orgId } });
    const quotationNumber = `QT-${String(count + 1).padStart(4, "0")}`;

    const lineItems: any[] = (items || []).map((item: any) => {
      const qty = parseFloat(item.quantity) || 1;
      const price = parseFloat(item.unitPrice) || 0;
      const tax = parseFloat(item.taxRate) || 0;
      const disc = parseFloat(item.discount) || 0;
      const taxAmt = (qty * price - disc) * (tax / 100);
      const total = qty * price - disc + taxAmt;
      return {
        description: item.description,
        quantity: qty,
        unitPrice: price,
        taxRate: tax,
        taxAmount: taxAmt,
        discount: disc,
        total,
        productId: item.productId || null,
        // Car service quotation sections; anything else is the generic format.
        category: QUOTATION_CATEGORIES.has(item.category) ? item.category : null,
        remarks: typeof item.remarks === "string" && item.remarks.trim() ? item.remarks.trim().slice(0, 300) : null,
      };
    });

    const subtotal = lineItems.reduce((s, i) => s + i.quantity * i.unitPrice, 0);
    const taxAmount = lineItems.reduce((s, i) => s + i.taxAmount, 0);
    const discount = lineItems.reduce((s, i) => s + i.discount, 0);
    const total = lineItems.reduce((s, i) => s + i.total, 0);

    const quotation = await prisma.quotation.create({
      data: {
        organizationId: orgId,
        quotationNumber,
        partyId: resolvedPartyId,
        subject: subject || null,
        validUntil: validUntil ? new Date(validUntil) : null,
        subtotal, taxAmount, discount, total,
        notes: notes || null,
        terms: terms || null,
        vehicleName: optText(vehicleName, 120),
        registrationNo: optText(registrationNo, 30)?.toUpperCase() ?? null,
        kms: Number.isFinite(parseInt(kms)) ? Math.max(0, parseInt(kms)) : null,
        quotationDate: optDate(quotationDate),
        approvalDate: optDate(approvalDate),
        advance: Math.max(0, parseFloat(advance) || 0),
        createdById: (req as any).userId || null,
        items: { create: lineItems },
      },
      include: {
        party: PARTY_SUMMARY,
        items: true,
      },
    });
    ok(res, quotation, "Quotation created");
  } catch (e) { serverError(res, e); }
}

export async function updateQuotationStatus(req: OrgRequest, res: Response): Promise<void> {
  try {
    const id = req.params.id as string;
    const existing = await prisma.quotation.findFirst({ where: { id, organizationId: req.organizationId! } });
    if (!existing) { notFound(res, "Quotation not found"); return; }
    const { status } = req.body;
    const quotation = await prisma.quotation.update({
      where: { id },
      data: { status },
      include: { party: { select: { id: true, name: true } } },
    });
    ok(res, quotation);
  } catch (e) { serverError(res, e); }
}

export async function deleteQuotation(req: OrgRequest, res: Response): Promise<void> {
  try {
    const id = req.params.id as string;
    const existing = await prisma.quotation.findFirst({ where: { id, organizationId: req.organizationId! } });
    if (!existing) { notFound(res, "Quotation not found"); return; }
    await prisma.quotation.delete({ where: { id } });
    ok(res, null, "Deleted");
  } catch (e) { serverError(res, e); }
}
