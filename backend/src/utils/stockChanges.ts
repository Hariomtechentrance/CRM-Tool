import { randomUUID } from "crypto";
import { MovementType } from "@prisma/client";
import { prisma } from "../lib/prisma";

/**
 * One stock change for one product line (a POS sale line, a received PO
 * line, …). `change` is signed: negative takes stock out, positive puts it in.
 */
export interface StockLine {
  productId: string;
  change: number;
  type: MovementType;
  /** What the movement row records as its quantity (same as before per caller). */
  quantity: number;
  warehouseId?: string | null;
  referenceType: string;
  referenceId: string;
  notes?: string | null;
}

/**
 * Applies every line in ONE SQL statement: locks the products, updates
 * `currentStock` and writes one StockMovement per line with its running
 * balance. `floorAtZero` keeps each caller's old rule: POS sales never let
 * stock go below 0; receiving a purchase order just adds.
 *
 * Before, each line was: read product → BEGIN → insert movement → update
 * product → COMMIT, i.e. ~5 database round trips per line (a 10-item bill ≈
 * 50 round trips, many seconds on a far-away database). It also computed the
 * new stock from a value read earlier, so two sales of the same product at the
 * same moment could lose one deduction; here the change is applied to the
 * locked row inside the database.
 *
 * Only products of `organizationId` are touched; lines for any other product
 * are skipped (same as the old "product not found → skip"). Returns the ids of
 * the products that were updated.
 */
export async function applyStockLines(organizationId: string, lines: StockLine[], floorAtZero: boolean): Promise<Set<string>> {
  const valid = lines.filter((l) => l.productId && Number.isFinite(l.change) && l.change !== 0);
  if (valid.length === 0) return new Set();
  const col = <T>(f: (l: StockLine, i: number) => T) => valid.map(f);
  const rows = await prisma.$queryRaw<{ productId: string }[]>`
    WITH lines AS (
      SELECT * FROM unnest(
        ${col(() => "c" + randomUUID().replace(/-/g, "").slice(0, 24))}::text[],
        ${col((l) => l.productId)}::text[],
        ${col((l) => l.change)}::float8[],
        ${col((l) => l.quantity)}::float8[],
        ${col((l) => l.type as string)}::text[],
        ${col((l) => l.warehouseId ?? null)}::text[],
        ${col((l) => l.referenceType)}::text[],
        ${col((l) => l.referenceId)}::text[],
        ${col((l) => l.notes ?? null)}::text[],
        ${col((_l, i) => i)}::int[]
      ) AS l(id, pid, change, qty, mtype, wh, rtype, rid, note, idx)
    ),
    net AS (SELECT pid, SUM(change) AS delta FROM lines GROUP BY pid),
    old AS (
      SELECT p.id, p."currentStock" FROM "Product" p JOIN net ON net.pid = p.id
      WHERE p."organizationId" = ${organizationId}
      FOR UPDATE OF p
    ),
    upd AS (
      UPDATE "Product" p
      SET "currentStock" = CASE WHEN ${floorAtZero} THEN GREATEST(0, old."currentStock" + net.delta)
                                ELSE old."currentStock" + net.delta END,
          "updatedAt" = (NOW() AT TIME ZONE 'UTC')
      FROM old JOIN net ON net.pid = old.id
      WHERE p.id = old.id
      RETURNING p.id, old."currentStock" AS before
    )
    INSERT INTO "StockMovement" (id, "organizationId", "productId", "warehouseId", type, quantity, "balanceAfter",
                                 "referenceType", "referenceId", notes, "createdAt")
    SELECT l.id, ${organizationId}, l.pid, l.wh, l.mtype::"MovementType", l.qty,
           -- Running balance per product in line order. A caller's lines all
           -- move the same way (all out, or all in), so clamping the running
           -- total at 0 gives exactly what clamping after each line did.
           CASE WHEN ${floorAtZero}
                THEN GREATEST(0, upd.before + SUM(l.change) OVER (PARTITION BY l.pid ORDER BY l.idx))
                ELSE upd.before + SUM(l.change) OVER (PARTITION BY l.pid ORDER BY l.idx) END,
           -- 1 ms apart in line order, so a history sorted by time keeps the
           -- bill's line order (each line used to be its own transaction).
           l.rtype, l.rid, l.note, (NOW() AT TIME ZONE 'UTC') + l.idx * INTERVAL '1 millisecond'
    FROM lines l JOIN upd ON upd.id = l.pid
    RETURNING "productId"`;
  return new Set(rows.map((r) => r.productId));
}
