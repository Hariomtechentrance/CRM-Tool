// Form editor and read-only view for the car repair / service quotation —
// the helpers they use live in carServiceQuotation.ts.
import { Plus, X } from "lucide-react";
import { CAR_CATEGORIES, carItemAmount, emptyCarItem, amountInWordsINR, carSections, inr, num, itemTotal, showQtyRate, fmtDate, type CarCategory, type CarItemDraft, type CarItemsDraft, type CarQuotationLike } from "./carServiceQuotation";

// ── Form editor ──────────────────────────────────────────────────────────────
type InputStyle = React.CSSProperties;
export function CarServiceItemsEditor({ items, onChange, advance, inputStyle, labelStyle }: {
  items: CarItemsDraft; onChange: (next: CarItemsDraft) => void; advance: number; inputStyle: InputStyle; labelStyle: InputStyle;
}) {
  const update = (cat: CarCategory, idx: number, field: keyof CarItemDraft, value: string) =>
    onChange({ ...items, [cat]: items[cat].map((row, i) => (i === idx ? { ...row, [field]: value } : row)) });
  const add = (cat: CarCategory) => onChange({ ...items, [cat]: [...items[cat], emptyCarItem()] });
  const remove = (cat: CarCategory, idx: number) => onChange({ ...items, [cat]: items[cat].filter((_, i) => i !== idx) });
  const totals = CAR_CATEGORIES.map(c => ({ ...c, total: items[c.key].reduce((s, i) => s + carItemAmount(i), 0), count: items[c.key].length }));
  const grand = totals.reduce((s, t) => s + t.total, 0);
  const cell: InputStyle = { ...inputStyle, padding: "7px 10px" };

  return (
    <div style={{ display: "grid", gap: 14 }}>
      {CAR_CATEGORIES.map(c => (
        <div key={c.key} style={{ border: "1px solid var(--border)", borderRadius: 10, overflow: "hidden" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 12px", background: "#0A0A18" }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text-primary)" }}>{c.label}{items[c.key].length > 0 ? ` · ${inr(totals.find(t => t.key === c.key)!.total)}` : ""}</span>
            <button type="button" onClick={() => add(c.key)}
              style={{ background: "rgba(99,102,241,0.1)", border: "1px solid rgba(99,102,241,0.2)", color: "#818CF8", padding: "5px 12px", borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: "pointer", display: "flex", alignItems: "center", gap: 4 }}>
              <Plus size={13} /> Add {c.label === "Spares / Parts" ? "spare / part" : c.label.toLowerCase()}
            </button>
          </div>
          {items[c.key].length > 0 && (
            <div style={{ padding: "6px 12px 12px" }}>
              <div style={{ display: "grid", gridTemplateColumns: "2.4fr 0.7fr 1fr 1.1fr 1.6fr 28px", gap: 8, padding: "6px 0" }}>
                {[c.descLabel, "Qty", "Rate (₹)", "Amount (₹)", c.remarksLabel, ""].map((h, i) => <div key={i} style={{ ...labelStyle, marginBottom: 0 }}>{h}</div>)}
              </div>
              {items[c.key].map((row, idx) => {
                const auto = row.quantity !== "" && row.rate !== "" && parseFloat(row.quantity) > 0;
                return (
                  <div key={idx} style={{ display: "grid", gridTemplateColumns: "2.4fr 0.7fr 1fr 1.1fr 1.6fr 28px", gap: 8, marginBottom: 6, alignItems: "center" }}>
                    <input style={cell} value={row.description} onChange={e => update(c.key, idx, "description", e.target.value)} placeholder={c.descLabel} />
                    <input style={cell} inputMode="decimal" value={row.quantity} onChange={e => update(c.key, idx, "quantity", e.target.value.replace(/[^\d.]/g, ""))} placeholder="—" />
                    <input style={cell} inputMode="decimal" value={row.rate} onChange={e => update(c.key, idx, "rate", e.target.value.replace(/[^\d.]/g, ""))} placeholder="—" />
                    <input style={{ ...cell, ...(auto ? { opacity: 0.7 } : {}) }} inputMode="decimal" readOnly={auto}
                      value={auto ? carItemAmount(row).toFixed(2) : row.amount}
                      onChange={e => update(c.key, idx, "amount", e.target.value.replace(/[^\d.]/g, ""))} placeholder="0.00"
                      title={auto ? "Qty × Rate" : "Type the amount, or fill Qty and Rate"} />
                    <input style={cell} value={row.remarks} onChange={e => update(c.key, idx, "remarks", e.target.value)} placeholder={c.key === "OUTSIDE" ? "Vendor / remarks" : "e.g. bill attached"} />
                    <button type="button" onClick={() => remove(c.key, idx)} style={{ background: "none", border: "none", color: "var(--text-ghost)", cursor: "pointer", padding: 2 }} title="Remove"><X size={14} /></button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ))}

      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <div style={{ background: "#0A0A18", border: "1px solid var(--border)", borderRadius: 10, padding: "14px 20px", minWidth: 300, fontSize: 13 }}>
          {totals.filter(t => t.count > 0).map(t => (
            <div key={t.key} style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, color: "var(--text-faint)" }}><span>{t.totalLabel}</span><span>{inr(t.total)}</span></div>
          ))}
          <div style={{ display: "flex", justifyContent: "space-between", paddingTop: 8, borderTop: "1px solid var(--border)", fontWeight: 700, fontSize: 15, color: "var(--text-primary)" }}><span>Grand Total</span><span>{inr(grand)}</span></div>
          {advance > 0 && (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6, color: "var(--text-faint)" }}><span>Advance</span><span>−{inr(advance)}</span></div>
              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6, fontWeight: 700, color: "#fbbf24" }}><span>Balance</span><span>{inr(grand - advance)}</span></div>
            </>
          )}
          <div style={{ marginTop: 8, fontSize: 11, color: "var(--text-ghost)", maxWidth: 320 }}>{amountInWordsINR(grand)}</div>
        </div>
      </div>
    </div>
  );
}

// Read-only view of a saved car service quotation (the View modal).
export function CarServiceView({ q }: { q: CarQuotationLike }) {
  const grand = num(q.total), advance = num(q.advance);
  const meta: [string, string][] = [
    ["Vehicle", [q.vehicleName, q.registrationNo].filter(Boolean).join(" · ") || "—"],
    ["Quotation / Bill Date", fmtDate(q.quotationDate ?? q.createdAt) || "—"],
    ["Approval Date", fmtDate(q.approvalDate) || "—"],
    ["KMs", q.kms !== null && q.kms !== undefined ? q.kms.toLocaleString("en-IN") : "—"],
  ];
  const th: React.CSSProperties = { textAlign: "left", padding: "8px 10px", fontSize: 10, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", borderBottom: "1px solid var(--border)" };
  const td: React.CSSProperties = { padding: "8px 10px", fontSize: 13, color: "var(--text-sec)", borderBottom: "1px solid var(--bg-hover)" };
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div className="grid-r2" style={{ gap: 12 }}>
        {meta.map(([k, v]) => (
          <div key={k}><div style={{ fontSize: 10, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", marginBottom: 4 }}>{k}</div><div style={{ fontSize: 14, color: "var(--text-primary)" }}>{v}</div></div>
        ))}
      </div>
      {carSections(q).map(s => (
        <div key={s.key}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text-ghost)", textTransform: "uppercase", marginBottom: 6 }}>Part {s.letter} — {s.label}</div>
          <div style={{ border: "1px solid var(--border)", borderRadius: 8, overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>{["Sr.", s.descLabel, "Qty", "Rate", "Amount", s.remarksLabel].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
              <tbody>
                {s.rows.map((i, n) => (
                  <tr key={n}>
                    <td style={td}>{n + 1}</td><td style={{ ...td, color: "var(--text-primary)" }}>{i.description}</td>
                    <td style={td}>{showQtyRate(i) ? num(i.quantity) : ""}</td><td style={td}>{showQtyRate(i) ? inr(num(i.unitPrice)) : ""}</td>
                    <td style={{ ...td, fontWeight: 600, color: "var(--text-primary)" }}>{inr(itemTotal(i))}</td><td style={td}>{i.remarks ?? ""}</td>
                  </tr>
                ))}
                <tr><td colSpan={4} style={{ ...td, textAlign: "right", fontWeight: 700 }}>{s.totalLabel}</td><td style={{ ...td, fontWeight: 700, color: "var(--text-primary)" }}>{inr(s.total)}</td><td style={td} /></tr>
              </tbody>
            </table>
          </div>
        </div>
      ))}
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <div style={{ background: "#0A0A18", border: "1px solid var(--border)", borderRadius: 10, padding: "14px 20px", minWidth: 280, fontSize: 13 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, fontSize: 15, color: "var(--text-primary)" }}><span>Grand Total</span><span>{inr(grand)}</span></div>
          {advance > 0 && (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6, color: "var(--text-faint)" }}><span>Advance</span><span>−{inr(advance)}</span></div>
              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6, fontWeight: 700, color: "#fbbf24" }}><span>Balance</span><span>{inr(grand - advance)}</span></div>
            </>
          )}
          <div style={{ marginTop: 8, fontSize: 11, color: "var(--text-ghost)", maxWidth: 300 }}>{amountInWordsINR(grand)}</div>
        </div>
      </div>
    </div>
  );
}
