import { and, eq } from "drizzle-orm";
import type { db } from "@/db";
import { invoiceAdvanceDeductions, invoices, type Invoice } from "@/db/schema";
import { asDocumentLanguage, documentSettlementNote } from "./document-language";
import type { DbTx } from "./settlement";

/**
 * Hodnota `invoices.settlement_note` u vyúčtování, jehož větu skládá aplikace. Sloupec je jen příznak:
 * jeho obsah se nikdy netiskne, takže nemůže zastarat ani při vystavení starší verzí aplikace.
 */
export const SETTLEMENT_NOTE_AUTO = "auto";

type DeductionRow = typeof invoiceAdvanceDeductions.$inferSelect;

/**
 * Věta o vyúčtování zálohy složená z právě uložených odpočtů, měny a jazyka dokladu (PDF, MCP).
 * Prázdná u dokladu bez příznaku: nevyúčtovává zálohu, nebo je starší a větu má v úvodním textu.
 */
export async function loadSettlementNote(
  conn: typeof db | DbTx,
  inv: Invoice,
  storedDeductions?: DeductionRow[],
): Promise<string> {
  if (inv.docType !== "invoice" || inv.settlementNote === null) return "";
  const deductions =
    storedDeductions ??
    (await conn
      .select()
      .from(invoiceAdvanceDeductions)
      .where(and(eq(invoiceAdvanceDeductions.invoiceId, inv.id), eq(invoiceAdvanceDeductions.companyId, inv.companyId))));
  const proformaId = inv.relatedDocumentId ?? deductions.find((d) => d.sourceProformaId)?.sourceProformaId;
  if (!proformaId) return "";
  const [proforma] = await conn
    .select({ number: invoices.number })
    .from(invoices)
    .where(and(eq(invoices.id, proformaId), eq(invoices.companyId, inv.companyId), eq(invoices.docType, "proforma")));
  if (!proforma) return "";
  return documentSettlementNote(asDocumentLanguage(inv.printLanguage) ?? "cs", {
    proformaNumber: proforma.number,
    currency: inv.currency,
    deductedMinor: inv.proformaDeductionMinor,
    deductions,
  });
}
