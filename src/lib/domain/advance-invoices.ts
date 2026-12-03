import { calculateInvoiceTotals, type VatBucket, type VatMode } from "./money";

export interface RelatedInvoice {
  id: string;
  number: string;
  docType: string;
  status: string;
  totalMinor: number;
}

export class AdvanceInvoiceError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "AdvanceInvoiceError";
  }
}

export function advanceDerivationAmount(
  action: "tax_document" | "convert_to_invoice",
  source: { docType: string; paidMinor: number },
  vatPayer: boolean,
  related: RelatedInvoice[],
): number {
  if (action === "tax_document") {
    if (source.docType !== "proforma") {
      throw new AdvanceInvoiceError("Daňový doklad k přijaté platbě lze vystavit pouze ze zálohové faktury.");
    }
    if (!vatPayer) {
      throw new AdvanceInvoiceError("Daňový doklad k přijaté platbě vystavuje pouze plátce DPH. Jako neplátce vyúčtujte zálohu konečnou fakturou.");
    }
    if (source.paidMinor <= 0) {
      throw new AdvanceInvoiceError("Před vystavením daňového dokladu zaevidujte úhradu zálohy.");
    }
    // Počítáme všechny již vytvořené DDKP; jejich storna ani historická data neměníme.
    const covered = related.filter((doc) => doc.docType === "tax_document")
      .reduce((sum, doc) => sum + doc.totalMinor, 0);
    const remaining = source.paidMinor - covered;
    if (remaining <= 0) {
      throw new AdvanceInvoiceError("Přijatá úhrada zálohy je již plně pokryta daňovými doklady.", 409);
    }
    return remaining;
  }
  if (source.docType !== "proforma") return 0;
  if (related.some((doc) => doc.docType === "invoice" && doc.status !== "cancelled")) {
    throw new AdvanceInvoiceError("K této záloze již existuje vyúčtovací faktura.", 409);
  }
  // Částečně uhrazené i neuhrazené zálohy lze nadále vyúčtovat.
  return Math.max(0, source.paidMinor);
}

/** Rozdělení nové přijaté platby podle sazeb zálohy; součet je přesný na haléř. */
export function advancePaymentItems(buckets: VatBucket[], amountMinor: number) {
  const positive = buckets.filter((bucket) => bucket.totalMinor > 0);
  const total = positive.reduce((sum, bucket) => sum + bucket.totalMinor, 0);
  if (total <= 0) {
    throw new AdvanceInvoiceError("Záloha nemá kladný základ pro vystavení daňového dokladu.");
  }
  let allocated = 0;
  let cumulative = 0;
  return positive.map((bucket) => {
    cumulative += bucket.totalMinor;
    const target = Math.round(amountMinor * cumulative / total);
    const gross = target - allocated;
    allocated = target;
    return {
      description: `Přijatá platba k záloze — DPH ${bucket.rate} %`,
      quantityMilli: 1000,
      unit: "ks",
      unitPriceMinor: gross,
      priceType: "with_vat" as const,
      vatRate: bucket.rate,
      catalogItemId: null,
    };
  }).filter((item) => item.unitPriceMinor > 0);
}

export function advancePaymentTotals(buckets: VatBucket[], amountMinor: number, vatMode: VatMode) {
  const items = advancePaymentItems(buckets, amountMinor);
  return { items, totals: calculateInvoiceTotals({ items, vatMode, roundToWhole: false }) };
}
