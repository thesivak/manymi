import { isRealIsoDate } from "./czech";
import { calculateInvoiceTotals, type VatBucket, type VatMode } from "./money";

export interface RelatedInvoice {
  id: string;
  number: string;
  docType: string;
  status: string;
  totalMinor: number;
  duzp?: string;
}

export class AdvanceInvoiceError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "AdvanceInvoiceError";
  }
}

export function advanceDerivationAmount(
  action: "tax_document" | "convert_to_invoice",
  source: { docType: string; paidMinor: number; status: string; vatMode: string },
  vatPayer: boolean,
  related: RelatedInvoice[],
): number {
  if (action === "tax_document") {
    if (source.docType !== "proforma") {
      throw new AdvanceInvoiceError("Daňový doklad k přijaté platbě lze vystavit pouze ze zálohové faktury.");
    }
    if (source.status !== "issued") throw new AdvanceInvoiceError("Daňový doklad lze vystavit pouze k vystavené, nestornované záloze.");
    if (source.vatMode !== "standard") throw new AdvanceInvoiceError("Daňový doklad k platbě vyžaduje běžný režim DPH zálohy.");
    if (!vatPayer) {
      throw new AdvanceInvoiceError("Daňový doklad k přijaté platbě vystavuje pouze plátce DPH. Jako neplátce vyúčtujte zálohu konečnou fakturou.");
    }
    if (source.paidMinor <= 0) {
      throw new AdvanceInvoiceError("Před vystavením daňového dokladu zaevidujte úhradu zálohy.");
    }
    // Stornovaný DDKP uvolňuje krytí pro opravený doklad.
    const covered = related.filter((doc) => doc.docType === "tax_document" && doc.status !== "cancelled")
      .reduce((sum, doc) => sum + doc.totalMinor, 0);
    const remaining = source.paidMinor - covered;
    if (remaining <= 0) {
      throw new AdvanceInvoiceError("Přijatá úhrada zálohy je již plně pokryta daňovými doklady.", 409);
    }
    return remaining;
  }
  if (source.status === "cancelled") throw new AdvanceInvoiceError("Stornovaný doklad nelze převést na fakturu.");
  if (source.docType !== "proforma") return 0;
  if (related.some((doc) => doc.docType === "invoice" && doc.status !== "cancelled")) {
    throw new AdvanceInvoiceError("K této záloze již existuje vyúčtovací faktura nebo její koncept. Nejprve dokončete nebo stornujte existující doklad.", 409);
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


/** Bez vazby DDKP na jednotlivou platbu lze bezpečně určit jen jedno nekryté datum. */
export function advancePaymentDate(source: { paidMinor: number; paidAt: string | null }, payments: { amountMinor: number; paidAt: string }[], related: RelatedInvoice[]): string {
  const byDate = new Map<string, number>();
  for (const payment of payments) byDate.set(payment.paidAt, (byDate.get(payment.paidAt) ?? 0) + payment.amountMinor);
  if (payments.length === 0 && source.paidAt) byDate.set(source.paidAt.slice(0, 10), source.paidMinor);
  if ([...byDate.values()].reduce((sum, amount) => sum + amount, 0) !== source.paidMinor || [...byDate.keys()].some((date) => !isRealIsoDate(date))) {
    throw new AdvanceInvoiceError("Nelze určit datum přijetí celé úhrady zálohy. Zkontrolujte evidenci plateb.");
  }
  for (const doc of related.filter((doc) => doc.docType === "tax_document" && doc.status !== "cancelled")) {
    if (!doc.duzp || !byDate.has(doc.duzp) || (byDate.get(doc.duzp) ?? 0) < doc.totalMinor) {
      throw new AdvanceInvoiceError("Stávající daňové doklady nelze jednoznačně přiřadit k datům plateb. Zkontrolujte úhrady zálohy.");
    }
    byDate.set(doc.duzp, byDate.get(doc.duzp)! - doc.totalMinor);
  }
  const dates = [...byDate].filter(([, amount]) => amount > 0).map(([date]) => date);
  if (dates.length !== 1) throw new AdvanceInvoiceError("Nekrytá úhrada zahrnuje více dat přijetí plateb. Daňové doklady vystavte samostatně podle jednotlivých plateb.");
  return dates[0];
}
