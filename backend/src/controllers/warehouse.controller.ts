import { Response } from "express";
import { prisma } from "../lib/prisma";
import { OrgRequest } from "../middleware/orgContext";
import { z } from "zod";
import { ok, created, badRequest, notFound, serverError } from "../utils/response";

const warehouseSchema = z.object({
  name: z.string().min(1),
  code: z.string().min(1),
  address: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  isDefault: z.boolean().default(false),
});

const transferSchema = z.object({
  fromWarehouseId: z.string(),
  toWarehouseId: z.string(),
  notes: z.string().optional(),
  items: z.array(z.object({ productId: z.string(), quantity: z.number().positive() })).min(1),
});

export async function listWarehouses(req: OrgRequest, res: Response): Promise<void> {
  try {
    const warehouses = await prisma.warehouse.findMany({
      where: { organizationId: req.organizationId!, isActive: true },
      include: { _count: { select: { products: true } } },
      orderBy: { name: "asc" },
    });
    ok(res, warehouses);
  } catch (e) { serverError(res, e); }
}

export async function createWarehouse(req: OrgRequest, res: Response): Promise<void> {
  try {
    const data = warehouseSchema.safeParse(req.body);
    if (!data.success) { badRequest(res, "Invalid data", data.error.flatten()); return; }

    const existing = await prisma.warehouse.findUnique({
      where: { organizationId_code: { organizationId: req.organizationId!, code: data.data.code } },
    });
    if (existing) { badRequest(res, "Warehouse code already exists"); return; }

    const wh = await prisma.warehouse.create({ data: { ...data.data, organizationId: req.organizationId! } });
    created(res, wh);
  } catch (e) { serverError(res, e); }
}

export async function updateWarehouse(req: OrgRequest, res: Response): Promise<void> {
  try {
    const data = warehouseSchema.partial().safeParse(req.body);
    if (!data.success) { badRequest(res, "Invalid data", data.error.flatten()); return; }
    const existing = await prisma.warehouse.findFirst({ where: { id: (req.params.id as string), organizationId: req.organizationId! } });
    if (!existing) { notFound(res, "Warehouse not found"); return; }
    const wh = await prisma.warehouse.update({ where: { id: (req.params.id as string) }, data: data.data });
    ok(res, wh);
  } catch (e) { serverError(res, e); }
}

export async function createTransfer(req: OrgRequest, res: Response): Promise<void> {
  try {
    const data = transferSchema.safeParse(req.body);
    if (!data.success) { badRequest(res, "Invalid data", data.error.flatten()); return; }

    if (data.data.fromWarehouseId === data.data.toWarehouseId) {
      badRequest(res, "Source and destination warehouses must be different");
      return;
    }

    const [from, to] = await Promise.all([
      prisma.warehouse.findFirst({ where: { id: data.data.fromWarehouseId, organizationId: req.organizationId! } }),
      prisma.warehouse.findFirst({ where: { id: data.data.toWarehouseId, organizationId: req.organizationId! } }),
    ]);
    if (!from || !to) { notFound(res, "Warehouse not found"); return; }

    // Every product must be this organization's own. Before, any product id
    // was accepted, and completing the transfer then changed that product's
    // stock — even another company's.
    const productIds = [...new Set(data.data.items.map((i) => i.productId))];
    const owned = await prisma.product.count({ where: { id: { in: productIds }, organizationId: req.organizationId! } });
    if (owned !== productIds.length) { badRequest(res, "One or more products were not found"); return; }

    const transfer = await prisma.stockTransfer.create({
      data: {
        organizationId: req.organizationId!,
        fromWarehouseId: data.data.fromWarehouseId,
        toWarehouseId: data.data.toWarehouseId,
        notes: data.data.notes,
        createdById: req.userId,
        status: "DRAFT",
        items: { create: data.data.items },
      },
      include: { items: true },
    });
    created(res, transfer);
  } catch (e) { serverError(res, e); }
}

export async function completeTransfer(req: OrgRequest, res: Response): Promise<void> {
  try {
    const transfer = await prisma.stockTransfer.findFirst({
      where: { id: (req.params.id as string), organizationId: req.organizationId! },
      include: { items: true },
    });
    if (!transfer) { notFound(res, "Transfer not found"); return; }
    if (transfer.status !== "DRAFT" && transfer.status !== "IN_TRANSIT") {
      badRequest(res, "Transfer cannot be completed in its current state");
      return;
    }

    // A transfer moves goods between two of the org's own warehouses, so the
    // product's total stock (currentStock, one figure per product) does not
    // change. Before, it was reduced by the transferred quantity, so every
    // completed transfer made stock disappear. The ledger still gets the
    // OUT (from) and IN (to) movements.
    const productIds = [...new Set(transfer.items.map((i) => i.productId))];
    const products = await prisma.product.findMany({
      where: { id: { in: productIds }, organizationId: req.organizationId! },
      select: { id: true, currentStock: true },
    });
    const stockOf = new Map(products.map((p) => [p.id, p.currentStock]));
    const base = Date.now();
    const movements = transfer.items.filter((item) => stockOf.has(item.productId)).flatMap((item, i) => {
      const stock = stockOf.get(item.productId)!;
      const common = { organizationId: req.organizationId!, productId: item.productId, quantity: item.quantity, referenceType: "StockTransfer", referenceId: transfer.id };
      return [
        // Explicit times keep OUT before IN in the movement history.
        { ...common, warehouseId: transfer.fromWarehouseId, type: "TRANSFER_OUT" as const, balanceAfter: stock - item.quantity, createdAt: new Date(base + 2 * i) },
        { ...common, warehouseId: transfer.toWarehouseId, type: "TRANSFER_IN" as const, balanceAfter: stock, createdAt: new Date(base + 2 * i + 1) },
      ];
    });

    // Status claim and movements in one transaction: two clicks on
    // "Complete" (or two tabs) can no longer apply the transfer twice.
    const applied = await prisma.$transaction(async (tx) => {
      const claim = await tx.stockTransfer.updateMany({
        where: { id: transfer.id, organizationId: req.organizationId!, status: { in: ["DRAFT", "IN_TRANSIT"] } },
        data: { status: "COMPLETED" },
      });
      if (claim.count === 0) return false;
      if (movements.length) await tx.stockMovement.createMany({ data: movements });
      return true;
    });
    if (!applied) { badRequest(res, "Transfer cannot be completed in its current state"); return; }

    const updated = await prisma.stockTransfer.findUnique({ where: { id: transfer.id } });
    ok(res, updated);
  } catch (e) { serverError(res, e); }
}

export async function listTransfers(req: OrgRequest, res: Response): Promise<void> {
  try {
    // Frontend already sends `?limit=100` here (the `search` param it also
    // sends isn't wired to any filter yet — pre-existing, and out of scope
    // for this fix, which is only about bounding the unlimited row pull).
    const { limit } = req.query as Record<string, string>;
    const transfers = await prisma.stockTransfer.findMany({
      where: { organizationId: req.organizationId! },
      include: {
        fromWarehouse: { select: { id: true, name: true, code: true } },
        toWarehouse: { select: { id: true, name: true, code: true } },
        _count: { select: { items: true } },
      },
      orderBy: { createdAt: "desc" },
      take: Math.min(parseInt(limit) || 200, 500),
    });
    ok(res, transfers);
  } catch (e) { serverError(res, e); }
}

