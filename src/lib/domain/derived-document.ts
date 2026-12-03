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

export type TaxDocumentPlan =
  | { ok: true; paidMinor: number; paidAt: string }
  | { ok: false; error: string; status: number };

/**
 * Daňový doklad k přijaté platbě musí odpovídat skutečně přijaté platbě: částka = součet
 * zapsaných úhrad zálohy, datum úhrady = datum poslední z nich (nikdy datum vystavení).
 * Položky se přebírají ze zálohy, takže doklad umíme vystavit věrně jen k plně uhrazené
 * záloze — částečnou úhradu (nebo zálohu bez zapsané úhrady) odmítneme.
 */
export function planTaxDocument(
  source: { docType: string; status: string; totalMinor: number; currency: string },
  receivedPayments: ReadonlyArray<{ amountMinor: number; paidAt: string }>,
): TaxDocumentPlan {
  if (source.docType !== "proforma") {
    return { ok: false, status: 400, error: "Daňový doklad k přijaté platbě lze vystavit jen k zálohové faktuře." };
  }
  if (source.status !== "issued") {
    return { ok: false, status: 409, error: "Zálohová faktura není vystavená." };
  }
  const received = receivedPayments.reduce((sum, p) => sum + p.amountMinor, 0);
  if (receivedPayments.length === 0 || received <= 0) {
    return {
      ok: false,
      status: 409,
      error: "K zálohové faktuře není zapsaná žádná přijatá platba. Nejdřív zapište úhradu.",
    };
  }
  if (received !== source.totalMinor) {
    const fmt = (v: number) => formatCzk(v, { currency: source.currency });
    return {
      ok: false,
      status: 409,
      error: `Záloha je uhrazena jen z části (${fmt(received)} z ${fmt(source.totalMinor)}). Daňový doklad k přijaté platbě lze vystavit až k plně uhrazené záloze.`,
    };
  }
  const dates = receivedPayments.map((p) => p.paidAt.slice(0, 10));
  if (dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
    return { ok: false, status: 409, error: "Úhrada zálohy nemá platné datum přijetí." };
  }
  return { ok: true, paidMinor: received, paidAt: dates.sort().at(-1)! };
}

/**
 * Smí doklad nést QR platbu? Dobropis a nabídka ne; daňový doklad k přijaté platbě je už
 * uhrazen — QR by vyzývala k druhé úhradě. Platí pro uložení (SPAYD) i pro vykreslení PDF.
 */
export function documentHasPaymentQr(docType: string): boolean {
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

/**
 * Ručně zakládaný / upravovaný daňový doklad k přijaté platbě je potvrzením přijaté úhrady,
 * proto musí nést zapsanou přijatou částku a datum přijetí (koncept je může doplnit později).
 * Přijatá částka musí odpovídat celkové částce dokladu a datum nesmí být v budoucnosti.
 * Vrací chybovou hlášku, nebo null.
 */
export function taxDocumentReceiptProblem(input: {
  status: string;
  totalMinor: number;
  receivedMinor: number | null | undefined;
  receivedAt: string | null | undefined;
  today: string;
}): string | null {
  const receivedAt = input.receivedAt?.slice(0, 10) || null;
  const receivedMinor = input.receivedMinor ?? 0;
  const hasReceipt = receivedAt !== null || receivedMinor !== 0;
  if (input.status !== "issued" && !hasReceipt) return null;
  if (!receivedAt || !/^\d{4}-\d{2}-\d{2}$/.test(receivedAt) || Number.isNaN(Date.parse(receivedAt))) {
    return "Daňový doklad k přijaté platbě musí mít datum přijetí platby.";
  }
  if (receivedAt > input.today) {
    return "Datum přijetí platby nesmí být v budoucnosti.";
  }
  if (receivedMinor <= 0) {
    return "Daňový doklad k přijaté platbě musí mít zapsanou přijatou částku.";
  }
  if (receivedMinor !== input.totalMinor) {
    return "Přijatá částka musí odpovídat celkové částce daňového dokladu.";
  }
  return null;
}
