import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";

/**
 * Document numbering ("INV-00042", "PO-00007", "TKT-00113", …).
 *
 * Every generator used `count(rows) + 1`. Two problems at scale:
 *   • two people saving at the same moment got the same number — on tables
 *     with a unique number that made one of them fail with a server error,
 *     elsewhere (receipts, patients, appointments, bookings, KOTs, …) it
 *     silently produced duplicates;
 *   • after any deletion the count drops, so the next number already exists
 *     and EVERY later create of that kind failed.
 *
 * Now each (organization, kind) has a counter in DocumentCounter, bumped with
 * a single atomic UPDATE … RETURNING — one round trip, the same cost as the
 * count it replaces. The first time a kind is used, the counter starts after
 * the highest number already in use, so existing numbering simply continues.
 */
export interface DocSequence {
  /** Table and number column (code constants only — never user input). */
  table: string;
  column: string;
  prefix: string;
  width: number;
}

const IDENT = /^[A-Za-z][A-Za-z0-9]*$/;

export async function nextDocNumber(organizationId: string, seq: DocSequence): Promise<string> {
  if (!IDENT.test(seq.table) || !IDENT.test(seq.column)) throw new Error(`bad sequence ${seq.table}.${seq.column}`);
  const key = `${seq.table}.${seq.column}:${seq.prefix}`;
  const bumped = await prisma.$queryRaw<{ value: bigint }[]>`
    UPDATE "DocumentCounter" SET value = value + 1
    WHERE "organizationId" = ${organizationId} AND key = ${key}
    RETURNING value`;
  let n: number;
  if (bumped.length) {
    n = Number(bumped[0].value);
  } else {
    // First number of this kind for the org: continue after what's in use.
    const table = Prisma.raw(`"${seq.table}"`);
    const column = Prisma.raw(`"${seq.column}"`);
    const [{ used }] = await prisma.$queryRaw<{ used: bigint }[]>`
      SELECT GREATEST(COUNT(*), COALESCE(MAX(substring(${column} FROM '-([0-9]{1,12})$')::bigint), 0))::bigint AS used
      FROM ${table}
      WHERE "organizationId" = ${organizationId} AND ${column} LIKE ${seq.prefix + "-%"}`;
    // Two first-ever requests at once: one inserts, the other increments.
    const rows = await prisma.$queryRaw<{ value: bigint }[]>`
      INSERT INTO "DocumentCounter" ("organizationId", key, value)
      VALUES (${organizationId}, ${key}, ${Number(used) + 1})
      ON CONFLICT ("organizationId", key) DO UPDATE SET value = "DocumentCounter".value + 1
      RETURNING value`;
    n = Number(rows[0].value);
  }
  return `${seq.prefix}-${String(n).padStart(seq.width, "0")}`;
}

// The kinds in use (one place, so every caller of a kind shares a counter).
export const SEQ = {
  invoice: (type: string): DocSequence => ({
    table: "Invoice", column: "invoiceNumber", width: 5,
    prefix: type === "SALES" ? "INV" : type === "PURCHASE" ? "BILL" : type === "CREDIT_NOTE" ? "CN" : "DN",
  }),
  purchaseOrder: { table: "PurchaseOrder", column: "poNumber", prefix: "PO", width: 5 },
  salesOrder: { table: "SalesOrder", column: "soNumber", prefix: "SO", width: 5 },
  shipment: { table: "Shipment", column: "shipmentNumber", prefix: "SHP", width: 5 },
  ticket: { table: "SupportTicket", column: "ticketNumber", prefix: "TKT", width: 5 },
  goodsEntry: (direction: string): DocSequence => ({ table: "GoodsEntry", column: "entryNumber", prefix: direction === "INWARD" ? "GRN" : "DSP", width: 4 }),
  hotelBooking: { table: "HotelBooking", column: "bookingNumber", prefix: "BKG", width: 5 },
  kot: { table: "KOT", column: "kotNumber", prefix: "KOT", width: 4 },
  restaurantBill: { table: "RestaurantBill", column: "billNumber", prefix: "BILL", width: 4 },
  tailorOrder: { table: "TailorOrder", column: "orderNumber", prefix: "ORD", width: 4 },
  quotation: { table: "Quotation", column: "quotationNumber", prefix: "QT", width: 4 },
  workOrder: { table: "WorkOrder", column: "workOrderNo", prefix: "WO", width: 5 },
  visitor: { table: "Visitor", column: "badgeNumber", prefix: "VIS", width: 5 },
  patient: { table: "Patient", column: "patientCode", prefix: "PT", width: 5 },
  appointment: { table: "HealthAppointment", column: "appointmentNo", prefix: "APT", width: 5 },
  posReceipt: { table: "POSSale", column: "receiptNumber", prefix: "RCP", width: 6 },
} satisfies Record<string, DocSequence | ((x: string) => DocSequence)>;
