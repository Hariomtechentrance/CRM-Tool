// Car repair / service quotation — the format Car Resale orgs (Shreya Cars)
// use instead of the generic product quotation: customer + vehicle details,
// then up to three sections (Spares / Parts, Labour, Outside Work), totals,
// advance and balance, and the amount in words. A section only appears
// (in the form and on the printed quotation) once it has an entry.

export type CarCategory = "PARTS" | "LABOUR" | "OUTSIDE";

export const CAR_CATEGORIES: { key: CarCategory; label: string; printLabel: string; totalLabel: string; descLabel: string; remarksLabel: string }[] = [
  { key: "PARTS", label: "Spares / Parts", printLabel: "SPARES / PARTS", totalLabel: "Spares Total", descLabel: "Particulars", remarksLabel: "Remarks" },
  { key: "LABOUR", label: "Labour", printLabel: "LABOUR", totalLabel: "Labour Total", descLabel: "Labour Description", remarksLabel: "Remarks" },
  { key: "OUTSIDE", label: "Outside Work", printLabel: "OUTSIDE WORK", totalLabel: "Outside Work Total", descLabel: "Outside Work Description", remarksLabel: "Vendor / Remarks" },
];

// One row as typed in the form. Qty and Rate are optional: with both, the
// amount is Qty × Rate; otherwise the amount is typed directly (most rows
// on the client's sheet are a lump-sum amount with Qty/Rate left blank).
export interface CarItemDraft { description: string; quantity: string; rate: string; amount: string; remarks: string }
export const emptyCarItem = (): CarItemDraft => ({ description: "", quantity: "", rate: "", amount: "", remarks: "" });
export type CarItemsDraft = Record<CarCategory, CarItemDraft[]>;
export const emptyCarItems = (): CarItemsDraft => ({ PARTS: [], LABOUR: [], OUTSIDE: [] });

export function carItemAmount(i: CarItemDraft): number {
  const qty = parseFloat(i.quantity), rate = parseFloat(i.rate);
  if (qty > 0 && rate >= 0 && i.quantity !== "" && i.rate !== "") return qty * rate;
  return parseFloat(i.amount) || 0;
}

// The API rows for a draft: quantity/unitPrice carry Qty × Rate when given,
// else 1 × amount (printed with Qty/Rate blank, see showQtyRate).
export function carItemsPayload(items: CarItemsDraft) {
  return CAR_CATEGORIES.flatMap(c => items[c.key]
    .filter(i => i.description.trim())
    .map(i => {
      const hasQtyRate = i.quantity !== "" && i.rate !== "" && parseFloat(i.quantity) > 0;
      return {
        category: c.key,
        description: i.description.trim(),
        quantity: hasQtyRate ? parseFloat(i.quantity) : 1,
        unitPrice: hasQtyRate ? parseFloat(i.rate) || 0 : parseFloat(i.amount) || 0,
        taxRate: 0, discount: 0,
        remarks: i.remarks.trim(),
      };
    }));
}

// ── Amount in words (Indian numbering: thousand, lakh, crore) ───────────────
const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
const twoDigits = (n: number) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ""}`);
const threeDigits = (n: number) => [Math.floor(n / 100) ? `${ONES[Math.floor(n / 100)]} Hundred` : "", n % 100 ? twoDigits(n % 100) : ""].filter(Boolean).join(" ");
function integerInWords(n: number): string {
  if (n === 0) return "Zero";
  const crore = Math.floor(n / 10_000_000), lakh = Math.floor((n % 10_000_000) / 100_000), thousand = Math.floor((n % 100_000) / 1000), rest = n % 1000;
  return [
    crore ? `${integerInWords(crore)} Crore` : "",
    lakh ? `${twoDigits(lakh)} Lakh` : "",
    thousand ? `${twoDigits(thousand)} Thousand` : "",
    rest ? threeDigits(rest) : "",
  ].filter(Boolean).join(" ");
}
export function amountInWordsINR(amount: number): string {
  const paiseTotal = Math.round(Math.max(0, amount) * 100);
  const rupees = Math.floor(paiseTotal / 100), paise = paiseTotal % 100;
  return `Rupees ${integerInWords(rupees)}${paise ? ` and ${twoDigits(paise)} Paise` : ""} Only`;
}

export const inr = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ── Saved quotation helpers (view, print, WhatsApp) ─────────────────────────
export interface CarQuotationLike {
  quotationNumber: string; status: string; total: number | string; notes?: string | null; terms?: string | null; createdAt?: string;
  vehicleName?: string | null; registrationNo?: string | null; kms?: number | null; quotationDate?: string | null; approvalDate?: string | null; advance?: number | string | null;
  party?: { name: string; phone?: string | null; mobile?: string | null } | null;
  items?: { description: string; quantity: number | string; unitPrice: number | string; total?: number | string; category?: string | null; remarks?: string | null }[];
}

export const isCarServiceQuotation = (q: CarQuotationLike) =>
  !!(q.vehicleName || q.registrationNo || q.items?.some(i => i.category));

export const num = (v: unknown) => parseFloat(String(v ?? 0)) || 0;
export const itemTotal = (i: NonNullable<CarQuotationLike["items"]>[number]) => (i.total !== undefined && i.total !== null ? num(i.total) : num(i.quantity) * num(i.unitPrice));
// A lump-sum row (1 × amount) prints with Qty and Rate left blank, like the client's sheet.
export const showQtyRate = (i: NonNullable<CarQuotationLike["items"]>[number]) => !(num(i.quantity) === 1 && num(i.unitPrice) === itemTotal(i));
export const fmtDate = (v?: string | null) => (v ? new Date(v).toLocaleDateString("en-IN") : "");

export function carSections(q: CarQuotationLike) {
  return CAR_CATEGORIES
    .map(c => ({ ...c, rows: (q.items ?? []).filter(i => (i.category ?? "PARTS") === c.key) }))
    .filter(s => s.rows.length > 0)
    .map((s, idx) => ({ ...s, letter: String.fromCharCode(65 + idx), total: s.rows.reduce((t, i) => t + itemTotal(i), 0) }));
}

export function carServiceWhatsAppText(q: CarQuotationLike, orgName?: string): string {
  const grand = num(q.total), advance = num(q.advance);
  const vehicle = [q.vehicleName, q.registrationNo].filter(Boolean).join(" ");
  return [
    `Hello${q.party?.name ? ` ${q.party.name}` : ""},`,
    `Here is your service quotation ${q.quotationNumber}${orgName ? ` from ${orgName}` : ""}${vehicle ? ` for ${vehicle}` : ""}:`,
    ...carSections(q).map(s => `${s.label}: ${inr(s.total)}`),
    `Grand Total: ${inr(grand)}`,
    ...(advance > 0 ? [`Advance: ${inr(advance)}`, `Balance: ${inr(grand - advance)}`] : []),
    ...(q.notes ? [q.notes] : []),
  ].join("\n");
}

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Printable / PDF page laid out like the client's own sheet.
export function carServicePrintHtml(q: CarQuotationLike, orgName?: string): string {
  const sections = carSections(q);
  const grand = num(q.total), advance = num(q.advance);
  const phone = q.party?.mobile || q.party?.phone;
  const sectionRows = sections.map(s => `
    <tr><td colspan="6" class="sec">PART ${s.letter} — ${esc(s.printLabel)}</td></tr>
    <tr class="hdr"><td>Sr.</td><td>${esc(s.descLabel)}</td><td>Qty</td><td>Rate (₹)</td><td>Amount (₹)</td><td>${esc(s.remarksLabel)}</td></tr>
    ${s.rows.map((i, n) => `<tr><td class="c">${n + 1}</td><td>${esc(i.description)}</td>
      <td class="c">${showQtyRate(i) ? esc(num(i.quantity)) : ""}</td><td class="r">${showQtyRate(i) ? esc(inr(num(i.unitPrice))) : ""}</td>
      <td class="r b">${esc(inr(itemTotal(i)))}</td><td>${esc(i.remarks ?? "")}</td></tr>`).join("")}
    <tr><td colspan="3"></td><td class="tot">${esc(s.totalLabel)}</td><td class="r tot b">${esc(inr(s.total))}</td><td></td></tr>`).join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Quotation ${esc(q.quotationNumber)}</title>
  <style>
    body { font-family: Calibri, Arial, sans-serif; margin: 24px; color: #111; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    td { border: 1px solid #b7b7b7; padding: 4px 6px; vertical-align: middle; }
    .org { border: none; font-size: 15px; font-weight: bold; padding: 0 0 6px; }
    .title { background: #ffff00; text-align: center; font-size: 19px; font-weight: bold; padding: 8px; }
    .subtitle { font-weight: bold; font-size: 12px; background: #f2f2f2; }
    .k { font-weight: bold; width: 16%; } .c { text-align: center; } .r { text-align: right; } .b { font-weight: bold; }
    .sec { background: #e2efda; font-weight: bold; font-size: 14px; }
    .hdr td { background: #ddebf7; font-weight: bold; }
    .tot { background: #fff2cc; font-weight: bold; white-space: nowrap; }
    .gt { background: #fff2cc; font-weight: bold; font-size: 16px; white-space: nowrap; }
    .bal { background: #ededed; font-weight: bold; font-size: 16px; white-space: nowrap; }
    .words { font-style: italic; }
    .notes { white-space: pre-wrap; height: 60px; vertical-align: top; }
    @media print { body { margin: 10mm; } }
  </style></head><body>
  <table>
    <colgroup><col style="width:6%"><col style="width:34%"><col style="width:8%"><col style="width:14%"><col style="width:16%"><col style="width:22%"></colgroup>
    ${orgName ? `<tr><td colspan="6" class="org">${esc(orgName)}</td></tr>` : ""}
    <tr><td colspan="6" class="title">CAR REPAIR / SERVICE QUOTATION</td></tr>
    <tr><td colspan="6" class="subtitle">${sections.map(s => esc(s.label)).join(" • ") || "&nbsp;"}&nbsp;&nbsp;&nbsp;No. ${esc(q.quotationNumber)}</td></tr>
    <tr><td class="k">Customer Name</td><td colspan="2">${esc(q.party?.name ?? "")}${phone ? ` · ${esc(phone)}` : ""}</td><td class="k">Quotation / Bill Date</td><td colspan="2">${esc(fmtDate(q.quotationDate ?? q.createdAt))}</td></tr>
    <tr><td class="k">Vehicle</td><td colspan="2">${esc(q.vehicleName ?? "")}</td><td class="k">Registration No.</td><td colspan="2">${esc(q.registrationNo ?? "")}</td></tr>
    <tr><td class="k">Approval Date</td><td colspan="2">${esc(fmtDate(q.approvalDate))}</td><td class="k">KMs</td><td colspan="2">${q.kms !== null && q.kms !== undefined ? esc(q.kms.toLocaleString("en-IN")) : ""}</td></tr>
    <tr><td colspan="3"></td><td class="k">ADVANCE</td><td class="r">${advance > 0 ? esc(inr(advance)) : ""}</td><td></td></tr>
    ${sectionRows}
    <tr><td colspan="3"></td><td class="gt">GRAND TOTAL</td><td class="r gt">${esc(inr(grand))}</td><td></td></tr>
    <tr><td colspan="3"></td><td class="bal">BALANCE</td><td class="r bal">${esc(inr(grand - advance))}</td><td></td></tr>
    <tr><td colspan="6" class="words"><b>Amount in Words:</b> ${esc(amountInWordsINR(grand))}</td></tr>
    <tr><td colspan="6"><b>Notes / Terms &amp; Conditions:</b></td></tr>
    <tr><td colspan="6" class="notes">${esc([q.notes, q.terms].filter(Boolean).join("\n\n"))}</td></tr>
  </table>
  <script>window.onload=function(){window.print();}</script>
  </body></html>`;
}

