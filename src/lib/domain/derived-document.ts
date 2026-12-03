/**
 * Pravidla pro doklady odvozené z jiného dokladu (daňový doklad k přijaté platbě, vyúčtování
 * zálohy, dobropis). Čisté funkce — sdílí je API akce, detail dokladu i testy.
 */
import { formatCzk } from "./money";

export type DerivationAction = "duplicate" | "credit_note" | "convert_to_invoice" | "tax_document";

/** Úvodní text daňového dokladu k přijaté platbě (nikdy ne text výzvy k platbě ze zálohy). */
export function taxDocumentNoteBefore(proformaNumber: string): string {
  return `Potvrzujeme přijetí platby k zálohové faktuře č. ${proformaNumber}.`;
}

/** Úvodní text („text před položkami“) odvozeného dokladu. */
export function derivedNoteBefore(input: {
  action: DerivationAction;
  source: { number: string; noteBefore: string; currency: string };
  proformaDeductionMinor: number;
  reason?: string;
}): string {
  const { action, source } = input;
  if (action === "credit_note") {
    return `Opravný daňový doklad k původní faktuře č. ${source.number}. ${input.reason ?? ""}`.trimEnd();
  }
  if (action === "tax_document") return taxDocumentNoteBefore(source.number);
  if (input.proformaDeductionMinor > 0) {
    return `Vyúčtování zálohové faktury č. ${source.number} (odpočet zaplacené zálohy ${formatCzk(
      input.proformaDeductionMinor,
      { currency: source.currency },
    )}).`;
  }
  return source.noteBefore;
}

/**
 * Datum úhrady daňového dokladu k přijaté platbě = datum přijetí platby zálohy,
 * ne datum vystavení daňového dokladu.
 */
export function taxDocumentPaidAt(source: { paidAt: string | null }, today: string): string {
  const paid = source.paidAt?.slice(0, 10);
  return paid && /^\d{4}-\d{2}-\d{2}$/.test(paid) ? paid : today;
}

/** Daňový doklad k přijaté platbě je už uhrazen — QR platba by vyzývala k druhé úhradě. */
export function derivedDocumentHasPaymentQr(docType: string): boolean {
  return docType !== "credit_note" && docType !== "quote" && docType !== "tax_document";
}

/**
 * Doklad, u kterého jsou zapsané úhrady zobrazené v historii plateb. Daňový doklad k platbě
 * a vyúčtování zálohy platbu nemají vlastní — úhrada je zapsaná u zálohové faktury, ze které
 * vznikly. Vrací id zdrojové zálohy, nebo null (= vlastní úhrady dokladu).
 */
export function paymentHistorySourceId(doc: {
  docType: string;
  relatedDocumentId: string | null;
  proformaDeductionMinor: number;
}): string | null {
  if (!doc.relatedDocumentId) return null;
  if (doc.docType === "tax_document") return doc.relatedDocumentId;
  if (doc.docType === "invoice" && doc.proformaDeductionMinor > 0) return doc.relatedDocumentId;
  return null;
}
