/**
 * Přesná haléřová aritmetika, sjednocený výpočet DPH (§ 36–37a ZDPH),
 * přesný přepočet cizích měn dle kurzu ČNB a české formátování částek i dat.
 *
 * Zásada konzistence: pro nativní doklady Manymi platí vždy
 *   sum(items.subtotalMinor) === subtotalMinor
 *   sum(items.vatMinor)      === vatTotalMinor
 *   sum(vatBreakdown)        === hlavička dokladu
 * včetně slevy na doklad i zpětného výpočtu ceny s DPH (§ 37 ZDPH).
 */

import type { LineTaxCategory, VatRegime } from "./tax";

export type VatMode = "standard" | "reverse_charge" | "non_vat";
export type PriceType = "without_vat" | "with_vat";
export type SalesDocType =
  | "invoice"
  | "proforma"
  | "tax_document"
  | "credit_note"
  | "debit_note"
  | "quote"
  | "sales_receipt";

export interface LineItemCalcInput {
  quantityMilli: number; // 1000 = 1.000 MJ
  unitPriceMinor: number; // haléře za 1 MJ (bez DPH nebo s DPH dle priceType)
  vatRate: number; // 21 | 12 | 0
  priceType?: PriceType;
  taxCategory?: LineTaxCategory;
}

export interface LineItemCalcResult {
  /** Částka před slevou dokladu (bez DPH). */
  rawSubtotalMinor: number;
  /** Jednotková cena bez DPH v haléřích (pro tisk dle § 29 odst. 1 písm. j) ZDPH). */
  netUnitPriceMinor: number;
  /** Jednotková cena s DPH v haléřích (pro ISDOC UnitPriceTaxInclusive). */
  grossUnitPriceMinor: number;
  /** Základ daně řádku po slevě dokladu. */
  subtotalMinor: number;
  /** DPH řádku po slevě dokladu. */
  vatMinor: number;
  /** Celkem řádku s DPH po slevě dokladu. */
  totalMinor: number;
  effectiveVatRate: number;
  taxCategory: LineTaxCategory;
}

export interface AdvanceDeductionInput {
  sourceNumber?: string;
  sourceVariableSymbol?: string;
  sourceProformaId?: string | null;
  /** Číslo původní zálohové faktury pro POHODA XML `<inv:sourceDocument><typ:number>`. */
  sourceProformaNumber?: string | null;
  sourceTaxDocumentId?: string | null;
  /** Datum daňového dokladu / přijetí zálohy (ISO YYYY-MM-DD) pro § 37a odst. 3 LIFO při přeplatku. */
  sourceDate?: string;
  taxRate: number;
  baseMinor: number;
  vatMinor: number;
  totalMinor: number;
  wasTaxed: boolean;
  /** Historický kurz ČNB ze zálohového daňového dokladu (pro § 37a přeplatek / vrácení zálohy). */
  historicalRate?: number;
  historicalRateAmount?: number;
  baseCzkMinor?: number;
  vatCzkMinor?: number;
  /** True, pokud jsou `baseCzkMinor`/`vatCzkMinor` autoritativní historické hodnoty (včetně skutečné nuly). */
  hasHistoricalCzk?: boolean;
  /** Volitelná cílová sazba DPH plnění u vícesazbového dokladu při zákonné změně sazby (§ 37a ZDPH). */
  targetTaxRate?: number | null;
}

export interface VatBucket {
  rate: number;
  baseMinor: number;
  vatMinor: number;
  totalMinor: number;
  /** Již zdaněný základ daně ze zálohových daňových dokladů (§ 37a ZDPH). */
  alreadyClaimedBaseMinor: number;
  /** Již odvedená DPH ze zálohových daňových dokladů (§ 37a ZDPH). */
  alreadyClaimedVatMinor: number;
  alreadyClaimedTotalMinor: number;
  /** Historický základ zdaněných záloh v Kč (přesný součet ze zálohových DD). */
  alreadyClaimedBaseCzkMinor?: number;
  /** Historická DPH zdaněných záloh v Kč (přesný součet ze zálohových DD). */
  alreadyClaimedVatCzkMinor?: number;
  /** Rozdíl základu daně k zdanění na vyúčtovací faktuře (§ 37a ZDPH). */
  differenceBaseMinor: number;
  /** Rozdíl daně k zdanění na vyúčtovací faktuře (§ 37a ZDPH). */
  differenceVatMinor: number;
  differenceTotalMinor: number;
  /** Přepočet do Kč (povinný údaj pro cizí měnu dle § 29 odst. 1 písm. k) ZDPH). */
  baseCzkMinor: number;
  vatCzkMinor: number;
  differenceBaseCzkMinor: number;
  differenceVatCzkMinor: number;
}

export interface InvoiceTotals {
  items: LineItemCalcResult[];
  vatBreakdown: VatBucket[];
  rawSubtotalMinor: number;
  discountMinor: number;
  /** Celkový základ daně dodaného plnění (po slevě). */
  subtotalMinor: number;
  /** Celková DPH dodaného plnění (po slevě). */
  vatTotalMinor: number;
  /** Rozdíl základu daně po odečtení zdaněných záloh (§ 37a ZDPH). */
  taxableSubtotalMinor: number;
  /** Rozdíl DPH po odečtení zdaněných záloh (§ 37a ZDPH — nezdvojuje daň!). */
  taxableVatTotalMinor: number;
  /** Celkový odpočet zaplacených záloh (snižuje částku k úhradě). */
  proformaDeductionMinor: number;
  /** Celkový základ dodaného plnění v Kč (před odpočtem záloh — pro obrat a výnosy). */
  supplySubtotalCzkMinor: number;
  /** Celková hodnota dodaného plnění vč. DPH v Kč (před odpočtem záloh — pro přehledy výnosů). */
  supplyTotalCzkMinor: number;
  /** Rozdíl základu daně v Kč (po odpočtu zdaněných záloh § 37a). */
  taxableSubtotalCzkMinor: number;
  /** Součet základu dodaného plnění v Kč (odpovídá subtotalMinor). */
  subtotalCzkMinor: number;
  /** Součet DPH k odvodu v Kč (rozdíl dle § 29 odst. 1 písm. k) a § 37a ZDPH). */
  vatTotalCzkMinor: number;
  /** Celková částka k úhradě v Kč (odpovídá totalMinor). */
  totalCzkMinor: number;
  /** Haléřové zaokrouhlení celkové částky na celé koruny — mimo základ daně (§ 36 odst. 5 ZDPH). */
  roundingMinor: number;
  /** Celková částka k úhradě / vrácení v měně dokladu. */
  totalMinor: number;
}

export interface StoredVatBreakdownSnapshot {
  version: 2;
  currency: string;
  exchangeRate: string;
  exchangeRateAmount: number;
  exchangeRateDate: string | null;
  vatBreakdown: VatBucket[];
  rawSubtotalMinor: number;
  discountMinor: number;
  subtotalMinor: number;
  vatTotalMinor: number;
  taxableSubtotalMinor: number;
  taxableVatTotalMinor: number;
  proformaDeductionMinor: number;
  roundingMinor: number;
  totalMinor: number;
  subtotalCzkMinor: number;
  vatTotalCzkMinor: number;
  totalCzkMinor: number;
}

/** Zaokrouhlení na celé haléře symetricky k nule (dobropis = přesný opak faktury). */
export function roundMinor(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value));
}

/**
 * Rozdělí celé haléře podle nezáporných vah. Zaokrouhluje kumulativní součet, takže podíly nikdy
 * nejsou záporné a dají dohromady přesně `total` (i když je skupin víc než haléřů).
 */
export function allocateProportionally(total: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? total : 0));
  let weight = 0;
  let allocated = 0;
  return weights.map((w) => {
    weight += w;
    const upTo = weight === sum ? total : roundMinor((total * weight) / sum);
    const share = upTo - allocated;
    allocated = upTo;
    return share;
  });
}

/**
 * Přesný přepočet z měny dokladu do CZK pomocí páru (rate, amount) z ČNB
 * (např. EUR: 25.125 / 1, HUF: 6.234 / 100 — bez ztráty přesnosti v milli).
 */
export function convertMinorToCzk(
  minor: number,
  currency: string,
  exchangeRate: string | number = 1,
  exchangeRateAmount = 1,
): number {
  if (!currency || currency.trim().toUpperCase() === "CZK") return minor;
  const r = typeof exchangeRate === "string" ? Number(exchangeRate.replace(",", ".")) : exchangeRate;
  const amt = exchangeRateAmount > 0 ? exchangeRateAmount : 1;
  if (!Number.isFinite(r) || r <= 0) return 0;
  return roundMinor((minor * r) / amt);
}

/**
 * Jednotný resolver CZK částek pro Dashboard, MCP, PDF i exporty:
 * - u CZK vrací přímo minor;
 * - u cizí měny preferuje uložený non-zero CZK sloupec (případně 0 u nulové cizí částky),
 *   jinak přesně přepočte pomocí (exchangeRate / exchangeRateAmount) nebo fallbackem exchangeRateMilli.
 */
export function resolveStoredCzkMinor(params: {
  minor: number;
  storedCzkMinor?: number | null;
  currency: string;
  exchangeRate?: string | number | null;
  exchangeRateAmount?: number | null;
  exchangeRateMilli?: number | null;
  exchangeRateSource?: string | null;
  /** True pro pole, kde `storedCzkMinor = 0` je autoritativní nula (např. rozdílová DPH vyúčtovací faktury § 37a). */
  preferStored?: boolean;
}): number {
  const cur = (params.currency || "CZK").trim().toUpperCase();
  if (cur === "CZK") {
    if (params.preferStored && typeof params.storedCzkMinor === "number") {
      return params.storedCzkMinor;
    }
    return params.minor;
  }
  const resolved = resolveTaxDocHistoricalRate(params, cur);
  if (!resolved.historicalRate || resolved.historicalRate <= 0) {
    return 0;
  }
  if (params.preferStored && typeof params.storedCzkMinor === "number") {
    return params.storedCzkMinor;
  }
  if (params.minor === 0) return 0;
  if (typeof params.storedCzkMinor === "number" && params.storedCzkMinor !== 0) {
    return params.storedCzkMinor;
  }
  return convertMinorToCzk(
    params.minor,
    cur,
    resolved.historicalRate,
    resolved.historicalRateAmount ?? 1,
  );
}

/**
 * Výstupní DPH dokladu v CZK bez dvojího započtení zdaněných záloh (§ 37a ZDPH):
 * přednostně ze zmrazeného `vatBreakdownJson` (`sum(differenceVatCzkMinor)`),
 * jinak z autoritativní rozdílové `vatTotalCzkMinor` / `vatTotalMinor`.
 */
export function resolveInvoiceOutputVatCzkMinor(inv: {
  currency: string;
  vatTotalMinor: number;
  vatTotalCzkMinor?: number | null;
  proformaDeductionMinor?: number | null;
  vatBreakdownJson?: string | null;
  exchangeRate?: string | number | null;
  exchangeRateAmount?: number | null;
  exchangeRateMilli?: number | null;
  exchangeRateSource?: string | null;
}): number {
  const cur = (inv.currency || "CZK").trim().toUpperCase();
  if (cur !== "CZK" && !resolveTaxDocHistoricalRate(inv, cur).historicalRate) {
    return 0;
  }
  const snap = parseVatBreakdownSnapshot(inv.vatBreakdownJson);
  if (snap && snap.vatBreakdown.length > 0) {
    return snap.vatBreakdown.reduce((acc, b) => acc + b.differenceVatCzkMinor, 0);
  }
  return resolveStoredCzkMinor({
    minor: inv.vatTotalMinor,
    storedCzkMinor: inv.vatTotalCzkMinor,
    currency: cur,
    exchangeRate: inv.exchangeRate,
    exchangeRateAmount: inv.exchangeRateAmount,
    exchangeRateMilli: inv.exchangeRateMilli,
    exchangeRateSource: inv.exchangeRateSource,
    preferStored: (inv.proformaDeductionMinor ?? 0) > 0,
  });
}

/** Převede přesný kurz (rate / amount) na zpětně kompatibilní exchangeRateMilli. */
export function rateToMilli(exchangeRate: string | number, exchangeRateAmount = 1): number {
  const r = typeof exchangeRate === "string" ? Number(exchangeRate.replace(",", ".")) : exchangeRate;
  const amt = exchangeRateAmount > 0 ? exchangeRateAmount : 1;
  if (!Number.isFinite(r) || r <= 0) return 1000;
  return Math.max(1, Math.round((r / amt) * 1000));
}

function resolveEffectiveRate(
  item: LineItemCalcInput,
  vatMode: VatMode,
  vatRegime?: VatRegime,
): { rate: number; category: LineTaxCategory } {
  const isNonStandardRegime =
    vatMode !== "standard" || (vatRegime !== undefined && vatRegime !== "domestic");
  if (isNonStandardRegime) {
    const cat: LineTaxCategory =
      item.taxCategory && item.taxCategory !== "standard"
        ? item.taxCategory
        : vatRegime === "domestic_rc_92a"
          ? "domestic_rc_92a"
          : vatRegime === "eu_service_rc"
            ? "eu_service_rc"
            : vatRegime === "eu_goods_exempt"
              ? "eu_goods_exempt"
              : vatRegime === "export_goods_exempt"
                ? "export_goods_exempt"
                : vatRegime === "third_country_service"
                  ? "third_country_service"
                  : vatRegime === "exempt_without_credit"
                    ? "exempt_without_credit"
                    : vatMode === "reverse_charge"
                      ? "domestic_rc_92a"
                      : "non_vat";
    return { rate: 0, category: cat };
  }
  if (item.taxCategory && item.taxCategory !== "standard") {
    return { rate: 0, category: item.taxCategory };
  }
  return { rate: item.vatRate, category: "standard" };
}

export function calculateLineItem(
  item: LineItemCalcInput,
  vatMode: VatMode,
  defaultPriceType: PriceType = "without_vat",
  discountPercent = 0,
  vatRegime?: VatRegime,
): LineItemCalcResult {
  const { rate: effectiveVatRate, category: taxCategory } = resolveEffectiveRate(
    item,
    vatMode,
    vatRegime,
  );
  const mode = item.priceType ?? defaultPriceType;
  const discountPct = Math.min(100, Math.max(0, Math.round(discountPercent)));
  const rawLineMinor = roundMinor((item.quantityMilli * item.unitPriceMinor) / 1000);
  const discountedRawMinor =
    discountPct > 0 ? roundMinor((rawLineMinor * (100 - discountPct)) / 100) : rawLineMinor;

  if (mode === "with_vat" && effectiveVatRate > 0) {
    // § 37 ZDPH: daň = celkem - celkem / (1 + sazba/100)
    const rawSubtotalMinor = roundMinor((rawLineMinor * 100) / (100 + effectiveVatRate));
    const subtotalMinor = roundMinor((discountedRawMinor * 100) / (100 + effectiveVatRate));
    const vatMinor = discountedRawMinor - subtotalMinor;
    const netUnitPriceMinor = roundMinor((item.unitPriceMinor * 100) / (100 + effectiveVatRate));
    return {
      rawSubtotalMinor,
      netUnitPriceMinor,
      grossUnitPriceMinor: item.unitPriceMinor,
      subtotalMinor,
      vatMinor,
      totalMinor: discountedRawMinor,
      effectiveVatRate,
      taxCategory,
    };
  }

  const rawSubtotalMinor = rawLineMinor;
  const subtotalMinor = discountedRawMinor;
  const vatMinor = roundMinor((subtotalMinor * effectiveVatRate) / 100);
  const grossUnitPriceMinor =
    effectiveVatRate > 0
      ? item.unitPriceMinor + roundMinor((item.unitPriceMinor * effectiveVatRate) / 100)
      : item.unitPriceMinor;
  return {
    rawSubtotalMinor,
    netUnitPriceMinor: item.unitPriceMinor,
    grossUnitPriceMinor,
    subtotalMinor,
    vatMinor,
    totalMinor: subtotalMinor + vatMinor,
    effectiveVatRate,
    taxCategory,
  };
}

/**
 * Jednotný parser historického kurzu daňového dokladu k přijaté platbě (§ 37a ZDPH).
 * U cizí měny odmítá výchozí schéma-placeholder `1 / 1` (pokud nejde o explicitní
 * `exchangeRateSource` z množiny `"manual" | "fixed" | "inherited"`),
 * s fallbackem na `exchangeRateMilli / 1000`, pokud `exchangeRateMilli !== 1000`.
 */
export function resolveTaxDocHistoricalRate(
  td:
    | {
        exchangeRate?: string | number | null;
        exchangeRateAmount?: number | null;
        exchangeRateMilli?: number | null;
        exchangeRateSource?: string | null;
      }
    | undefined
    | null,
  currency: string,
): { historicalRate?: number; historicalRateAmount?: number } {
  if (!td) return {};
  const cur = (currency || "CZK").trim().toUpperCase();
  const isForeign = cur !== "CZK";
  const raw =
    td.exchangeRate !== undefined &&
    td.exchangeRate !== null &&
    String(td.exchangeRate).trim() !== ""
      ? Number(String(td.exchangeRate).replace(",", "."))
      : NaN;
  const amt = td.exchangeRateAmount && td.exchangeRateAmount > 0 ? td.exchangeRateAmount : 1;
  const isExplicitParitySource =
    td.exchangeRateSource === "manual" ||
    td.exchangeRateSource === "fixed" ||
    td.exchangeRateSource === "inherited";
  if (
    Number.isFinite(raw) &&
    raw > 0 &&
    !(isForeign && raw === 1 && amt === 1 && !isExplicitParitySource)
  ) {
    return { historicalRate: raw, historicalRateAmount: amt };
  }
  if (
    isForeign &&
    td.exchangeRateMilli &&
    td.exchangeRateMilli > 0 &&
    td.exchangeRateMilli !== 1000
  ) {
    return { historicalRate: td.exchangeRateMilli / 1000, historicalRateAmount: 1 };
  }
  return {};
}

/**
 * Jednotný resolver historických CZK částek odpočtu zálohy pro výpočet DPH, ukládání do DB i ISDOC export.
 * Zaručuje identický výsledek ve všech třech vrstvách (včetně skutečné historické 0 Kč u malých cizoměnových částek).
 */
export function resolveAdvanceDeductionCzk(
  d: Pick<
    AdvanceDeductionInput,
    | "baseMinor"
    | "vatMinor"
    | "baseCzkMinor"
    | "vatCzkMinor"
    | "historicalRate"
    | "historicalRateAmount"
    | "hasHistoricalCzk"
  >,
  currency: string,
  fallbackRateNumeric: number,
  fallbackRateAmount: number,
): { baseCzkMinor: number; vatCzkMinor: number; hasHistoricalCzk: boolean } {
  const cur = (currency || "CZK").trim().toUpperCase();
  const isForeign = cur !== "CZK";
  if (!isForeign) {
    return {
      baseCzkMinor: d.baseMinor,
      vatCzkMinor: d.vatMinor,
      hasHistoricalCzk: true,
    };
  }
  const hasExplicitStored =
    typeof d.baseCzkMinor === "number" &&
    typeof d.vatCzkMinor === "number" &&
    (d.hasHistoricalCzk === true ||
      (d.hasHistoricalCzk !== false &&
        (d.baseCzkMinor !== 0 ||
          d.vatCzkMinor !== 0 ||
          (d.baseMinor === 0 && d.vatMinor === 0))));
  if (hasExplicitStored) {
    return {
      baseCzkMinor: d.baseCzkMinor!,
      vatCzkMinor: d.vatCzkMinor!,
      hasHistoricalCzk: true,
    };
  }
  if (typeof d.historicalRate === "number" && Number.isFinite(d.historicalRate) && d.historicalRate > 0) {
    const hAmt = d.historicalRateAmount && d.historicalRateAmount > 0 ? d.historicalRateAmount : 1;
    return {
      baseCzkMinor: convertMinorToCzk(d.baseMinor, cur, d.historicalRate, hAmt),
      vatCzkMinor: convertMinorToCzk(d.vatMinor, cur, d.historicalRate, hAmt),
      hasHistoricalCzk: true,
    };
  }
  const fAmt = fallbackRateAmount > 0 ? fallbackRateAmount : 1;
  return {
    baseCzkMinor: convertMinorToCzk(d.baseMinor, cur, fallbackRateNumeric, fAmt),
    vatCzkMinor: convertMinorToCzk(d.vatMinor, cur, fallbackRateNumeric, fAmt),
    hasHistoricalCzk: false,
  };
}

/**
 * Sdílený výpočet rekapitulace DPH (`VatBucket[]`) ze surových sazeb plnění a odpočtů zdaněných
 * záloh dle § 37a ZDPH (včetně změny sazby DPH dle Informace GFŘ — př. 1–4, i cizoměnového LIFO historického kurzu při přeplatku).
 * Používá `calculateInvoiceTotals`, importní fallback při 1haléřovém rozdílu i ISDOC/POHODA export.
 */
export function applyAdvanceDeductionsToVatBuckets(params: {
  supplyBuckets: Map<number, { baseMinor: number; vatMinor: number; totalMinor: number }>;
  advanceDeductions?: AdvanceDeductionInput[];
  currency: string;
  rateNumeric: number;
  rateAmount: number;
  duzp?: string;
}): {
  vatBreakdown: VatBucket[];
  totalAdvanceGrossFromList: number;
  deductionsCount: number;
} {
  const byRate = new Map<number, { baseMinor: number; vatMinor: number; totalMinor: number }>();
  for (const [rate, b] of params.supplyBuckets.entries()) {
    byRate.set(rate, { ...b });
  }
  const { currency, rateNumeric, rateAmount } = params;
  const supplyDay = params.duzp ? params.duzp.slice(0, 10) : "";
  const toCzk = (m: number) => convertMinorToCzk(m, currency, rateNumeric, rateAmount);

  interface TaxedAdvanceSlice {
    order: number;
    sourceDate: string;
    originalRate: number;
    targetTaxRate?: number | null;
    baseMinor: number;
    vatMinor: number;
    totalMinor: number;
    baseCzkMinor: number;
    vatCzkMinor: number;
    hasHistoricalCzk: boolean;
  }
  const deductions = (params.advanceDeductions ?? []).filter((d) => d.totalMinor !== 0);
  const supplyPositiveRates = Array.from(byRate.entries())
    .filter(([r, b]) => r > 0 && b.baseMinor !== 0)
    .map(([r]) => r);
  const singleSupplyPositiveRate =
    supplyPositiveRates.length === 1 ? supplyPositiveRates[0] : null;

  let totalAdvanceGrossFromList = 0;
  let sliceOrder = 0;
  const allTaxedSlices: TaxedAdvanceSlice[] = [];
  for (const d of deductions) {
    totalAdvanceGrossFromList += Math.max(0, d.totalMinor);
    if (d.wasTaxed) {
      const resolvedCzk = resolveAdvanceDeductionCzk(d, currency, rateNumeric, rateAmount);
      allTaxedSlices.push({
        order: sliceOrder++,
        sourceDate: d.sourceDate ?? "",
        originalRate: d.taxRate,
        targetTaxRate: d.targetTaxRate,
        baseMinor: d.baseMinor,
        vatMinor: d.vatMinor,
        totalMinor: d.totalMinor,
        baseCzkMinor: resolvedCzk.baseCzkMinor,
        vatCzkMinor: resolvedCzk.vatCzkMinor,
        hasHistoricalCzk: resolvedCzk.hasHistoricalCzk,
      });
    }
  }

  const supplyZeroOnly =
    supplyPositiveRates.length === 0 && (byRate.get(0)?.baseMinor ?? 0) > 0;
  const targetSingleSupplyRate =
    singleSupplyPositiveRate !== null ? singleSupplyPositiveRate : supplyZeroOnly ? 0 : null;
  const positiveBaseSupplyRates = Array.from(byRate.entries())
    .filter(([, b]) => b.baseMinor > 0)
    .map(([r]) => r);
  const positiveBaseRateSet = new Set(positiveBaseSupplyRates);

  // Určíme cílovou sazbu plnění pro každý zdaněný odpočet (podporuje jednosazbová i vícesazbová
  // vyúčtování včetně explicitního `targetTaxRate` i jednoznačného mapování historických sazeb 15%/10%).
  // Používá přesně stejnou množinu sazeb s kladným čistým základem (`positiveBaseRateSet`) jako
  // `findAmbiguousAdvanceTargetRates`, aby se validace a výpočet nikdy nerozešly u vynulovaných řádků.
  const resolveSliceTargetRate = (sl: TaxedAdvanceSlice): number => {
    if (
      typeof sl.targetTaxRate === "number" &&
      positiveBaseRateSet.has(sl.targetTaxRate) &&
      (sl.targetTaxRate === sl.originalRate ||
        isStatutoryCzechVatRateChange(sl.originalRate, sl.sourceDate, sl.targetTaxRate, supplyDay))
    ) {
      return sl.targetTaxRate;
    }
    if (
      positiveBaseSupplyRates.length === 1 &&
      targetSingleSupplyRate !== null &&
      positiveBaseRateSet.has(targetSingleSupplyRate) &&
      (sl.originalRate === targetSingleSupplyRate ||
        isStatutoryCzechVatRateChange(sl.originalRate, sl.sourceDate, targetSingleSupplyRate, supplyDay))
    ) {
      return targetSingleSupplyRate;
    }
    if (!positiveBaseRateSet.has(sl.originalRate)) {
      const statutoryTargets = positiveBaseSupplyRates.filter((r) =>
        isStatutoryCzechVatRateChange(sl.originalRate, sl.sourceDate, r, supplyDay),
      );
      if (statutoryTargets.length === 1) {
        return statutoryTargets[0];
      }
    }
    return sl.originalRate;
  };

  const slicesByTarget = new Map<number, TaxedAdvanceSlice[]>();
  const rateChangedTargets = new Set<number>();
  for (const sl of allTaxedSlices) {
    const target = resolveSliceTargetRate(sl);
    const list = slicesByTarget.get(target) ?? [];
    list.push(sl);
    slicesByTarget.set(target, list);
    if (target !== sl.originalRate && byRate.has(target)) {
      rateChangedTargets.add(target);
    }
  }

  if (rateChangedTargets.size > 0) {
    const rcBuckets = new Map<
      number,
      {
        baseMinor: number;
        vatMinor: number;
        alreadyClaimedBaseMinor: number;
        alreadyClaimedVatMinor: number;
        alreadyClaimedTotalMinor: number;
        alreadyClaimedBaseCzkMinor: number;
        alreadyClaimedVatCzkMinor: number;
        differenceBaseMinor: number;
        differenceVatMinor: number;
        differenceBaseCzkMinor: number;
        differenceVatCzkMinor: number;
      }
    >();
    const ensureRc = (rate: number) => {
      let cur = rcBuckets.get(rate);
      if (!cur) {
        cur = {
          baseMinor: 0,
          vatMinor: 0,
          alreadyClaimedBaseMinor: 0,
          alreadyClaimedVatMinor: 0,
          alreadyClaimedTotalMinor: 0,
          alreadyClaimedBaseCzkMinor: 0,
          alreadyClaimedVatCzkMinor: 0,
          differenceBaseMinor: 0,
          differenceVatMinor: 0,
          differenceBaseCzkMinor: 0,
          differenceVatCzkMinor: 0,
        };
        rcBuckets.set(rate, cur);
      }
      return cur;
    };

    const handledSupplyRates = new Set<number>();

    // 1. Sazby plnění se zákonnou změnou sazby (chronologické FIFO plnění / LIFO vratka dle GFŘ př. 1–4)
    for (const targetRate of rateChangedTargets) {
      handledSupplyRates.add(targetRate);
      const origSupplyBucket = byRate.get(targetRate)!;
      const poolSlices = [...(slicesByTarget.get(targetRate) ?? [])].sort((x, y) => {
        const cmp = x.sourceDate.localeCompare(y.sourceDate);
        return cmp !== 0 ? cmp : x.order - y.order;
      });
      let remSupplyBase = origSupplyBucket.baseMinor;
      for (const sl of poolSlices) {
        const consumedBase = Math.min(Math.max(0, remSupplyBase), Math.max(0, sl.baseMinor));
        remSupplyBase -= consumedBase;
        const refundBase = sl.baseMinor - consumedBase;
        const consumedVat =
          consumedBase === sl.baseMinor
            ? sl.vatMinor
            : consumedBase === 0
              ? 0
              : roundMinor((consumedBase * sl.vatMinor) / sl.baseMinor);
        const refundVat = sl.vatMinor - consumedVat;
        const refundBaseCzk =
          refundBase === sl.baseMinor
            ? sl.baseCzkMinor
            : refundBase === 0
              ? 0
              : roundMinor((refundBase * sl.baseCzkMinor) / sl.baseMinor);
        const refundVatCzk =
          refundVat === sl.vatMinor
            ? sl.vatCzkMinor
            : refundVat === 0
              ? 0
              : roundMinor((refundVat * sl.vatCzkMinor) / sl.vatMinor);

        const b = ensureRc(sl.originalRate);
        b.baseMinor += consumedBase;
        b.vatMinor += consumedVat;
        b.alreadyClaimedBaseMinor += sl.baseMinor;
        b.alreadyClaimedVatMinor += sl.vatMinor;
        b.alreadyClaimedTotalMinor += sl.totalMinor;
        b.alreadyClaimedBaseCzkMinor += sl.baseCzkMinor;
        b.alreadyClaimedVatCzkMinor += sl.vatCzkMinor;
        b.differenceBaseMinor -= refundBase;
        b.differenceVatMinor -= refundVat;
        b.differenceBaseCzkMinor -= sl.hasHistoricalCzk ? refundBaseCzk : toCzk(refundBase);
        b.differenceVatCzkMinor -= sl.hasHistoricalCzk ? refundVatCzk : toCzk(refundVat);
      }

      if (remSupplyBase > 0) {
        const remSupplyVat =
          targetRate === 0
            ? 0
            : remSupplyBase === origSupplyBucket.baseMinor
              ? origSupplyBucket.vatMinor
              : roundMinor((remSupplyBase * targetRate) / 100);
        const b = ensureRc(targetRate);
        b.baseMinor += remSupplyBase;
        b.vatMinor += remSupplyVat;
        b.differenceBaseMinor += remSupplyBase;
        b.differenceVatMinor += remSupplyVat;
        b.differenceBaseCzkMinor += toCzk(remSupplyBase);
        b.differenceVatCzkMinor += toCzk(remSupplyVat);
      }
    }

    // 2. Ostatní sazby plnění na téže faktuře (bez změny sazby) + jejich případné stejnosazbové zálohy
    for (const [rate, supply] of byRate.entries()) {
      if (handledSupplyRates.has(rate)) continue;
      handledSupplyRates.add(rate);
      const sameSlices = slicesByTarget.get(rate) ?? [];
      const claimedBase = sameSlices.reduce((s, sl) => s + sl.baseMinor, 0);
      const claimedVat = sameSlices.reduce((s, sl) => s + sl.vatMinor, 0);
      const claimedTot = sameSlices.reduce((s, sl) => s + sl.totalMinor, 0);
      const claimedBaseCzk = sameSlices.reduce((s, sl) => s + sl.baseCzkMinor, 0);
      const claimedVatCzk = sameSlices.reduce((s, sl) => s + sl.vatCzkMinor, 0);
      const diffBase = supply.baseMinor - claimedBase;
      const diffVat = supply.vatMinor - claimedVat;
      let diffBaseCzk = toCzk(diffBase);
      if (diffBase < 0 && sameSlices.some((sl) => sl.hasHistoricalCzk)) {
        const lifo = [...sameSlices].sort((x, y) => {
          const cmp = y.sourceDate.localeCompare(x.sourceDate);
          return cmp !== 0 ? cmp : y.order - x.order;
        });
        let rem = Math.abs(diffBase);
        let acc = 0;
        for (const sl of lifo) {
          if (rem <= 0) break;
          if (sl.baseMinor <= 0) continue;
          const take = Math.min(rem, sl.baseMinor);
          acc +=
            take === sl.baseMinor
              ? sl.baseCzkMinor
              : roundMinor((take * sl.baseCzkMinor) / sl.baseMinor);
          rem -= take;
        }
        if (rem > 0) acc += toCzk(rem);
        diffBaseCzk = -acc;
      }
      let diffVatCzk = toCzk(diffVat);
      if (diffVat < 0 && sameSlices.some((sl) => sl.hasHistoricalCzk)) {
        const lifo = [...sameSlices].sort((x, y) => {
          const cmp = y.sourceDate.localeCompare(x.sourceDate);
          return cmp !== 0 ? cmp : y.order - x.order;
        });
        let rem = Math.abs(diffVat);
        let acc = 0;
        for (const sl of lifo) {
          if (rem <= 0) break;
          if (sl.vatMinor <= 0) continue;
          const take = Math.min(rem, sl.vatMinor);
          acc +=
            take === sl.vatMinor
              ? sl.vatCzkMinor
              : roundMinor((take * sl.vatCzkMinor) / sl.vatMinor);
          rem -= take;
        }
        if (rem > 0) acc += toCzk(rem);
        diffVatCzk = -acc;
      }
      const b = ensureRc(rate);
      b.baseMinor += supply.baseMinor;
      b.vatMinor += supply.vatMinor;
      b.alreadyClaimedBaseMinor += claimedBase;
      b.alreadyClaimedVatMinor += claimedVat;
      b.alreadyClaimedTotalMinor += claimedTot;
      b.alreadyClaimedBaseCzkMinor += claimedBaseCzk;
      b.alreadyClaimedVatCzkMinor += claimedVatCzk;
      b.differenceBaseMinor += diffBase;
      b.differenceVatMinor += diffVat;
      b.differenceBaseCzkMinor += diffBaseCzk;
      b.differenceVatCzkMinor += diffVatCzk;
    }

    // 3. Nezákonné / osiřelé zdaněné zálohy mimo jakoukoli sazbu plnění (vrácení v původní sazbě)
    for (const [targetRate, slices] of slicesByTarget.entries()) {
      if (handledSupplyRates.has(targetRate)) continue;
      for (const sl of slices) {
        const b = ensureRc(sl.originalRate);
        b.alreadyClaimedBaseMinor += sl.baseMinor;
        b.alreadyClaimedVatMinor += sl.vatMinor;
        b.alreadyClaimedTotalMinor += sl.totalMinor;
        b.alreadyClaimedBaseCzkMinor += sl.baseCzkMinor;
        b.alreadyClaimedVatCzkMinor += sl.vatCzkMinor;
        b.differenceBaseMinor -= sl.baseMinor;
        b.differenceVatMinor -= sl.vatMinor;
        b.differenceBaseCzkMinor -= sl.hasHistoricalCzk ? sl.baseCzkMinor : toCzk(sl.baseMinor);
        b.differenceVatCzkMinor -= sl.hasHistoricalCzk ? sl.vatCzkMinor : toCzk(sl.vatMinor);
      }
    }

    const vatBreakdown: VatBucket[] = Array.from(rcBuckets.entries()).map(([rate, b]) => ({
      rate,
      baseMinor: b.baseMinor,
      vatMinor: b.vatMinor,
      totalMinor: b.baseMinor + b.vatMinor,
      alreadyClaimedBaseMinor: b.alreadyClaimedBaseMinor,
      alreadyClaimedVatMinor: b.alreadyClaimedVatMinor,
      alreadyClaimedTotalMinor: b.alreadyClaimedTotalMinor,
      alreadyClaimedBaseCzkMinor: b.alreadyClaimedBaseCzkMinor,
      alreadyClaimedVatCzkMinor: b.alreadyClaimedVatCzkMinor,
      differenceBaseMinor: b.differenceBaseMinor,
      differenceVatMinor: b.differenceVatMinor,
      differenceTotalMinor: b.differenceBaseMinor + b.differenceVatMinor,
      baseCzkMinor: b.alreadyClaimedBaseCzkMinor + b.differenceBaseCzkMinor,
      vatCzkMinor: b.alreadyClaimedVatCzkMinor + b.differenceVatCzkMinor,
      differenceBaseCzkMinor: b.differenceBaseCzkMinor,
      differenceVatCzkMinor: b.differenceVatCzkMinor,
    }));

    vatBreakdown.sort((a, b) => b.rate - a.rate);
    return { vatBreakdown, totalAdvanceGrossFromList, deductionsCount: deductions.length };
  }

  const taxedByRate = new Map<
    number,
    {
      baseMinor: number;
      vatMinor: number;
      totalMinor: number;
      baseCzkMinor: number;
      vatCzkMinor: number;
      hasHistoricalCzk: boolean;
      slices: TaxedAdvanceSlice[];
    }
  >();

  for (const sl of allTaxedSlices) {
    const targetRate = sl.originalRate;
    const cur = taxedByRate.get(targetRate) ?? {
      baseMinor: 0,
      vatMinor: 0,
      totalMinor: 0,
      baseCzkMinor: 0,
      vatCzkMinor: 0,
      hasHistoricalCzk: false,
      slices: [],
    };
    cur.baseMinor += sl.baseMinor;
    cur.vatMinor += sl.vatMinor;
    cur.totalMinor += sl.totalMinor;
    cur.baseCzkMinor += sl.baseCzkMinor;
    cur.vatCzkMinor += sl.vatCzkMinor;
    if (sl.hasHistoricalCzk) cur.hasHistoricalCzk = true;
    cur.slices.push(sl);
    taxedByRate.set(targetRate, cur);
    if (!byRate.has(targetRate)) {
      byRate.set(targetRate, { baseMinor: 0, vatMinor: 0, totalMinor: 0 });
    }
  }

  const vatBreakdown: VatBucket[] = Array.from(byRate.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([rate, b]) => {
      const claimed = taxedByRate.get(rate) ?? {
        baseMinor: 0,
        vatMinor: 0,
        totalMinor: 0,
        baseCzkMinor: 0,
        vatCzkMinor: 0,
        hasHistoricalCzk: false,
        slices: [] as TaxedAdvanceSlice[],
      };
      const differenceBaseMinor = b.baseMinor - claimed.baseMinor;
      const differenceVatMinor = b.vatMinor - claimed.vatMinor;
      const differenceTotalMinor = differenceBaseMinor + differenceVatMinor;
      const effectiveBucketVatMinor = b.vatMinor;
      const effectiveBucketTotalMinor = b.baseMinor + effectiveBucketVatMinor;

      let differenceBaseCzkMinor: number;
      let differenceVatCzkMinor: number;
      if (differenceBaseMinor < 0 && claimed.hasHistoricalCzk && claimed.slices.length > 0) {
        const lifoSlices = [...claimed.slices].sort((x, y) => {
          const cmp = y.sourceDate.localeCompare(x.sourceDate);
          return cmp !== 0 ? cmp : y.order - x.order;
        });
        let remBase = Math.abs(differenceBaseMinor);
        let accBaseCzk = 0;
        for (const sl of lifoSlices) {
          if (remBase <= 0) break;
          if (sl.baseMinor <= 0) continue;
          const take = Math.min(remBase, sl.baseMinor);
          accBaseCzk +=
            take === sl.baseMinor
              ? sl.baseCzkMinor
              : roundMinor((take * sl.baseCzkMinor) / sl.baseMinor);
          remBase -= take;
        }
        if (remBase > 0) accBaseCzk += toCzk(remBase);
        differenceBaseCzkMinor = -accBaseCzk;
      } else {
        differenceBaseCzkMinor = toCzk(differenceBaseMinor);
      }

      if (differenceVatMinor < 0 && claimed.hasHistoricalCzk && claimed.slices.length > 0) {
        const lifoSlices = [...claimed.slices].sort((x, y) => {
          const cmp = y.sourceDate.localeCompare(x.sourceDate);
          return cmp !== 0 ? cmp : y.order - x.order;
        });
        let remVat = Math.abs(differenceVatMinor);
        let accVatCzk = 0;
        for (const sl of lifoSlices) {
          if (remVat <= 0) break;
          if (sl.vatMinor <= 0) continue;
          const take = Math.min(remVat, sl.vatMinor);
          accVatCzk +=
            take === sl.vatMinor
              ? sl.vatCzkMinor
              : roundMinor((take * sl.vatCzkMinor) / sl.vatMinor);
          remVat -= take;
        }
        if (remVat > 0) accVatCzk += toCzk(remVat);
        differenceVatCzkMinor = -accVatCzk;
      } else {
        differenceVatCzkMinor = toCzk(differenceVatMinor);
      }

      return {
        rate,
        baseMinor: b.baseMinor,
        vatMinor: effectiveBucketVatMinor,
        totalMinor: effectiveBucketTotalMinor,
        alreadyClaimedBaseMinor: claimed.baseMinor,
        alreadyClaimedVatMinor: claimed.vatMinor,
        alreadyClaimedTotalMinor: claimed.totalMinor,
        alreadyClaimedBaseCzkMinor: claimed.baseCzkMinor,
        alreadyClaimedVatCzkMinor: claimed.vatCzkMinor,
        differenceBaseMinor,
        differenceVatMinor,
        differenceTotalMinor,
        baseCzkMinor: toCzk(b.baseMinor),
        vatCzkMinor: toCzk(effectiveBucketVatMinor),
        differenceBaseCzkMinor,
        differenceVatCzkMinor,
      };
    });

  return { vatBreakdown, totalAdvanceGrossFromList, deductionsCount: deductions.length };
}

/**
 * Zákonná změna sazby DPH mezi přijetím zálohy a konečným plněním (Informace GFŘ k § 37a ZDPH, příklady 1–4):
 * aktivuje se VÝHRADNĚ pro skutečné zákonné změny sazeb v ČR (konsolidace 1. 1. 2024: 15%/10%/21% -> 12%,
 * 15%/10% -> 21%, 10% -> 0% knihy; EET 1. 5. 2020: 15%/21% -> 10%; 1. 1. 2015: 15% -> 10%),
 * přičemž při známém DUZP plnění vyžadujeme `supplyDay >= changeDate > sliceDay`.
 */
export function isStatutoryCzechVatRateChange(
  sliceRate: number,
  sliceDate: string,
  supplyRate: number,
  supplyDay = "",
): boolean {
  if (sliceRate <= 0 || sliceRate === supplyRate) return false;
  const day = sliceDate ? sliceDate.slice(0, 10) : "";
  const normSupplyDay = supplyDay ? supplyDay.slice(0, 10) : "";
  if (!day) {
    if (normSupplyDay && normSupplyDay < "2024-01-01") return false;
    return (
      ((sliceRate === 15 || sliceRate === 10) && supplyRate === 12) ||
      (sliceRate === 10 && supplyRate === 0)
    );
  }
  if (day < "2024-01-01" && (!normSupplyDay || normSupplyDay >= "2024-01-01")) {
    if ((sliceRate === 15 || sliceRate === 10 || sliceRate === 21) && supplyRate === 12) {
      return true; // 2024 konsolidace (včetně příležitostné autobusové dopravy 21 % -> 12 %)
    }
    if ((sliceRate === 15 || sliceRate === 10) && supplyRate === 21) {
      return true;
    }
    if (sliceRate === 10 && supplyRate === 0) {
      return true; // GFŘ příklad 4: knihy 10 % -> osvobozeno (0 %) od 1. 1. 2024
    }
  }
  if (
    day < "2020-05-01" &&
    (!normSupplyDay || normSupplyDay >= "2020-05-01") &&
    (sliceRate === 15 || sliceRate === 21) &&
    supplyRate === 10
  ) {
    return true;
  }
  if (
    day < "2015-01-01" &&
    (!normSupplyDay || normSupplyDay >= "2015-01-01") &&
    sliceRate === 15 &&
    supplyRate === 10
  ) {
    return true;
  }
  return false;
}

/**
 * Zjistí, zda vyúčtovací doklad obsahuje zdaněnou zálohu s nejednoznačnou zákonnou změnou sazby
 * (např. 2023 10% záloha na 2024 faktuře obsahující jak 12 %, tak 0 % plnění, nebo 2023 21% záloha
 * na 2024 faktuře obsahující jak 21 %, tak 12 % plnění bez platného explicitního `targetTaxRate`).
 */
export function findAmbiguousAdvanceTargetRates(params: {
  items: LineItemCalcInput[];
  vatMode: VatMode;
  vatRegime?: VatRegime;
  discountPercent?: number;
  priceType?: PriceType;
  advanceDeductions?: AdvanceDeductionInput[];
  duzp?: string;
}): Array<{
  sourceTaxDocumentId?: string | null;
  sourceNumber: string;
  taxRate: number;
  candidateTargetRates: number[];
}> {
  const deductions = (params.advanceDeductions ?? []).filter(
    (d) => d.wasTaxed && d.totalMinor !== 0 && d.taxRate > 0,
  );
  if (deductions.length === 0) return [];
  const supplyDay = params.duzp ? params.duzp.slice(0, 10) : "";
  const baseByRate = new Map<number, number>();
  for (const it of params.items) {
    const calc = calculateLineItem(
      it,
      params.vatMode,
      params.priceType ?? "without_vat",
      params.discountPercent ?? 0,
      params.vatRegime,
    );
    baseByRate.set(
      calc.effectiveVatRate,
      (baseByRate.get(calc.effectiveVatRate) ?? 0) + calc.subtotalMinor,
    );
  }
  const allSupplyRates = Array.from(baseByRate.entries())
    .filter(([, base]) => base > 0)
    .map(([r]) => r)
    .sort((a, b) => b - a);
  if (allSupplyRates.length < 2) return [];
  const supplyRates = new Set(allSupplyRates);

  const ambiguous: Array<{
    sourceTaxDocumentId?: string | null;
    sourceNumber: string;
    taxRate: number;
    candidateTargetRates: number[];
  }> = [];
  for (const d of deductions) {
    if (
      typeof d.targetTaxRate === "number" &&
      supplyRates.has(d.targetTaxRate) &&
      (d.targetTaxRate === d.taxRate ||
        isStatutoryCzechVatRateChange(d.taxRate, d.sourceDate ?? "", d.targetTaxRate, supplyDay))
    ) {
      continue;
    }
    const candidates = allSupplyRates.filter(
      (r) =>
        r === d.taxRate ||
        isStatutoryCzechVatRateChange(d.taxRate, d.sourceDate ?? "", r, supplyDay),
    );
    if (candidates.length > 1) {
      ambiguous.push({
        sourceTaxDocumentId: d.sourceTaxDocumentId ?? null,
        sourceNumber: d.sourceNumber ?? "",
        taxRate: d.taxRate,
        candidateTargetRates: candidates,
      });
    }
  }
  return ambiguous;
}

export function calculateInvoiceTotals(params: {
  items: LineItemCalcInput[];
  vatMode: VatMode;
  vatRegime?: VatRegime;
  roundToWhole: boolean;
  discountPercent?: number;
  priceType?: PriceType;
  proformaDeductionMinor?: number;
  advanceDeductions?: AdvanceDeductionInput[];
  currency?: string;
  exchangeRate?: string | number;
  exchangeRateAmount?: number;
  exchangeRateMilli?: number;
  duzp?: string;
}): InvoiceTotals {
  const discountPct = Math.min(100, Math.max(0, Math.round(params.discountPercent ?? 0)));
  const defaultPriceType = params.priceType ?? "without_vat";
  const currency = (params.currency ?? "CZK").trim().toUpperCase();
  const rateNumeric =
    params.exchangeRate !== undefined
      ? typeof params.exchangeRate === "string"
        ? Number(params.exchangeRate.replace(",", "."))
        : params.exchangeRate
      : params.exchangeRateMilli && params.exchangeRateMilli > 0
        ? params.exchangeRateMilli / 1000
        : 1;
  const rateAmount = params.exchangeRateAmount && params.exchangeRateAmount > 0 ? params.exchangeRateAmount : 1;

  const calculated = params.items.map((it) =>
    calculateLineItem(it, params.vatMode, defaultPriceType, discountPct, params.vatRegime),
  );

  const rawSubtotalMinor = calculated.reduce((acc, r) => acc + r.rawSubtotalMinor, 0);

  // Seskupení řádků podle sazby DPH — hlavička = přesný součet řádků (0 haléřů rozdíl).
  const byRate = new Map<number, { baseMinor: number; vatMinor: number; totalMinor: number }>();
  for (const row of calculated) {
    const bucket = byRate.get(row.effectiveVatRate) ?? {
      baseMinor: 0,
      vatMinor: 0,
      totalMinor: 0,
    };
    bucket.baseMinor += row.subtotalMinor;
    bucket.vatMinor += row.vatMinor;
    bucket.totalMinor += row.totalMinor;
    byRate.set(row.effectiveVatRate, bucket);
  }

  // Zdaněné zálohy po sazbách (§ 37a ZDPH) — uchováváme jednotlivé zálohy s datem a historickou CZK hodnotou
  // pro přesné uplatnění § 37a odst. 3 ZDPH (při přeplatku se čerpá od nejnovější zálohy — LIFO).
  const { vatBreakdown, totalAdvanceGrossFromList, deductionsCount } =
    applyAdvanceDeductionsToVatBuckets({
      supplyBuckets: byRate,
      advanceDeductions: params.advanceDeductions,
      currency,
      rateNumeric,
      rateAmount,
      duzp: params.duzp,
    });
  const toCzk = (m: number) => convertMinorToCzk(m, currency, rateNumeric, rateAmount);

  const subtotalMinor = vatBreakdown.reduce((acc, b) => acc + b.baseMinor, 0);
  const discountMinor = rawSubtotalMinor - subtotalMinor;
  const vatTotalMinor = vatBreakdown.reduce((acc, b) => acc + b.vatMinor, 0);
  const taxableSubtotalMinor = vatBreakdown.reduce((acc, b) => acc + b.differenceBaseMinor, 0);
  const taxableVatTotalMinor = vatBreakdown.reduce((acc, b) => acc + b.differenceVatMinor, 0);

  const proformaDeductionMinor =
    deductionsCount > 0
      ? totalAdvanceGrossFromList
      : Math.max(0, Math.round(params.proformaDeductionMinor ?? 0));
  const rawTotalMinor = subtotalMinor + vatTotalMinor - proformaDeductionMinor;

  let roundingMinor = 0;
  let totalMinor = rawTotalMinor;

  // § 36 odst. 5 ZDPH: zaokrouhlení celkové částky na celé Kč nevstupuje do základu daně.
  if (params.roundToWhole && currency === "CZK") {
    const roundedCzk = roundMinor(rawTotalMinor / 100) * 100;
    roundingMinor = roundedCzk - rawTotalMinor;
    totalMinor = roundedCzk;
  }

  const supplySubtotalCzkMinor = vatBreakdown.reduce((acc, b) => acc + b.baseCzkMinor, 0);
  const supplyVatCzkMinor = vatBreakdown.reduce((acc, b) => acc + b.vatCzkMinor, 0);
  const supplyTotalCzkMinor = supplySubtotalCzkMinor + supplyVatCzkMinor + (currency === "CZK" ? roundingMinor : 0);
  const taxableSubtotalCzkMinor = vatBreakdown.reduce((acc, b) => acc + b.differenceBaseCzkMinor, 0);
  const vatTotalCzkMinor = vatBreakdown.reduce((acc, b) => acc + b.differenceVatCzkMinor, 0);
  // subtotalCzkMinor odpovídá celkovému základu dodávky (stejný význam jako subtotalMinor!)
  const subtotalCzkMinor = supplySubtotalCzkMinor;
  const totalCzkMinor = toCzk(totalMinor);

  return {
    items: calculated,
    vatBreakdown,
    rawSubtotalMinor,
    discountMinor,
    subtotalMinor,
    vatTotalMinor,
    taxableSubtotalMinor,
    taxableVatTotalMinor,
    proformaDeductionMinor,
    supplySubtotalCzkMinor,
    supplyTotalCzkMinor,
    taxableSubtotalCzkMinor,
    subtotalCzkMinor,
    vatTotalCzkMinor,
    totalCzkMinor,
    roundingMinor,
    totalMinor,
  };
}

export function buildVatBreakdownSnapshot(
  totals: InvoiceTotals,
  fx: {
    currency: string;
    exchangeRate: string;
    exchangeRateAmount: number;
    exchangeRateDate: string | null;
  },
): StoredVatBreakdownSnapshot {
  return {
    version: 2,
    currency: fx.currency,
    exchangeRate: fx.exchangeRate,
    exchangeRateAmount: fx.exchangeRateAmount,
    exchangeRateDate: fx.exchangeRateDate,
    vatBreakdown: totals.vatBreakdown,
    rawSubtotalMinor: totals.rawSubtotalMinor,
    discountMinor: totals.discountMinor,
    subtotalMinor: totals.subtotalMinor,
    vatTotalMinor: totals.vatTotalMinor,
    taxableSubtotalMinor: totals.taxableSubtotalMinor,
    taxableVatTotalMinor: totals.taxableVatTotalMinor,
    proformaDeductionMinor: totals.proformaDeductionMinor,
    roundingMinor: totals.roundingMinor,
    totalMinor: totals.totalMinor,
    subtotalCzkMinor: totals.subtotalCzkMinor,
    vatTotalCzkMinor: totals.vatTotalCzkMinor,
    totalCzkMinor: totals.totalCzkMinor,
  };
}

export function parseVatBreakdownSnapshot(
  json?: string | null,
): StoredVatBreakdownSnapshot | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<StoredVatBreakdownSnapshot>;
    if (parsed && parsed.version === 2 && Array.isArray(parsed.vatBreakdown)) {
      return parsed as StoredVatBreakdownSnapshot;
    }
    return null;
  } catch {
    return null;
  }
}

const NBSP = "\u00A0";

const czIntFmt = new Intl.NumberFormat("cs-CZ", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const czDecFmt = new Intl.NumberFormat("cs-CZ", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatCzk(
  minor: number,
  options?: { alwaysDecimals?: boolean; currency?: string; includeCurrency?: boolean },
): string {
  const includeCurrency = options?.includeCurrency ?? true;
  const currency = (options?.currency ?? "CZK").toUpperCase();
  const amount = minor / 100;
  const hasFraction = Math.abs(minor % 100) !== 0;
  const formatted =
    options?.alwaysDecimals || hasFraction
      ? czDecFmt.format(amount)
      : czIntFmt.format(amount);
  const safe = formatted.replace(/\s/g, NBSP);
  if (!includeCurrency) return safe;
  const symbol =
    currency === "CZK"
      ? "Kč"
      : currency === "EUR"
        ? "€"
        : currency === "USD"
          ? "$"
          : currency;
  return `${safe}${NBSP}${symbol}`;
}

export function parseCzechAmountToMinor(raw: string | number): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? Math.round(raw * 100) : 0;
  }
  const normalized = raw.replace(/\s+/g, "").replace(",", ".");
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100);
}

export function parseCzechQuantityToMilli(raw: string | number): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? Math.round(raw * 1000) : 1000;
  }
  const normalized = raw.replace(/\s+/g, "").replace(",", ".");
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 1000);
}

export function formatQuantity(quantityMilli: number): string {
  const val = quantityMilli / 1000;
  return new Intl.NumberFormat("cs-CZ", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
  })
    .format(val)
    .replace(/\s/g, NBSP);
}

export function formatDateCz(isoDate: string): string {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}/.test(isoDate)) return "—";
  const [y, m, d] = isoDate.slice(0, 10).split("-").map(Number);
  return `${d}.${NBSP}${m}.${NBSP}${y}`;
}

export function formatShortDateCz(isoDate: string): string {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}/.test(isoDate)) return "—";
  const [, m, d] = isoDate.slice(0, 10).split("-").map(Number);
  return `${d}.${NBSP}${m}.`;
}

const CZECH_MONTHS_NOM = [
  "Leden",
  "Únor",
  "Březen",
  "Duben",
  "Květen",
  "Červen",
  "Červenec",
  "Srpen",
  "Září",
  "Říjen",
  "Listopad",
  "Prosinec",
];

const CZECH_MONTHS_SHORT = [
  "Led",
  "Úno",
  "Bře",
  "Dub",
  "Kvě",
  "Čvn",
  "Čvc",
  "Srp",
  "Zář",
  "Říj",
  "Lis",
  "Pro",
];

export function czechMonthName(monthIndex0: number): string {
  return CZECH_MONTHS_NOM[monthIndex0] ?? "";
}

export function czechMonthShort(monthIndex0: number): string {
  return CZECH_MONTHS_SHORT[monthIndex0] ?? "";
}

export function formatLongTodayCz(now = new Date()): string {
  const s = new Intl.DateTimeFormat("cs-CZ", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(now);
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

export function pluralCz(n: number, one: string, few: string, many: string): string {
  const abs = Math.abs(n);
  if (abs === 1) return `${n} ${one}`;
  if (abs >= 2 && abs <= 4) return `${n} ${few}`;
  return `${n} ${many}`;
}

export function toCzkMinor(
  minor: number,
  currency: string,
  exchangeRateMilli?: number | null,
  exchangeRate?: string | number | null,
  exchangeRateAmount?: number | null,
): number {
  if (!currency || currency.toUpperCase() === "CZK") return minor;
  if (exchangeRate !== undefined && exchangeRate !== null && String(exchangeRate).trim() !== "" && String(exchangeRate) !== "1") {
    return convertMinorToCzk(minor, currency, exchangeRate, exchangeRateAmount ?? 1);
  }
  const rate = exchangeRateMilli && exchangeRateMilli > 0 ? exchangeRateMilli : 1000;
  return roundMinor((minor * rate) / 1000);
}

/** Doklady vstupující do tržeb / fakturace na přehledu (bez nabídek, záloh a daňových dokladů k platbě). */
export function isRevenueDocType(docType: string): boolean {
  return (
    docType === "invoice" ||
    docType === "credit_note" ||
    docType === "debit_note" ||
    docType === "sales_receipt"
  );
}

/** Doklady vstupující do informativní DPH na výstupu (včetně daňového dokladu k přijaté platbě). */
export function isVatOutputDocType(docType: string): boolean {
  return (
    docType === "invoice" ||
    docType === "tax_document" ||
    docType === "credit_note" ||
    docType === "debit_note" ||
    docType === "sales_receipt"
  );
}

/** Doklady představující pohledávku k úhradě na přehledu. */
export function isReceivableDocType(docType: string): boolean {
  return docType === "invoice" || docType === "debit_note";
}

export const DOC_TYPE_LABELS: Record<
  SalesDocType,
  { cs: string; en: string; short: string; prefix: string }
> = {
  invoice: {
    cs: "FAKTURA — DAŇOVÝ DOKLAD",
    en: "INVOICE — TAX DOCUMENT",
    short: "Faktura",
    prefix: "",
  },
  proforma: {
    cs: "ZÁLOHOVÁ FAKTURA (NENÍ DAŇOVÝ DOKLAD)",
    en: "PROFORMA INVOICE",
    short: "Zálohová faktura",
    prefix: "Z-",
  },
  tax_document: {
    cs: "DAŇOVÝ DOKLAD K PŘIJATÉ PLATBĚ",
    en: "TAX DOCUMENT FOR RECEIVED PAYMENT",
    short: "Daňový doklad",
    prefix: "DD-",
  },
  credit_note: {
    cs: "OPRAVNÝ DAŇOVÝ DOKLAD — DOBROPIS",
    en: "CREDIT NOTE",
    short: "Dobropis",
    prefix: "D-",
  },
  debit_note: {
    cs: "OPRAVNÝ DAŇOVÝ DOKLAD — VRUBOPIS",
    en: "DEBIT NOTE",
    short: "Vrubopis",
    prefix: "V-",
  },
  quote: {
    cs: "CENOVÁ NABÍDKA",
    en: "PRICE QUOTE",
    short: "Cenová nabídka",
    prefix: "N-",
  },
  sales_receipt: {
    cs: "PRODEJKA — ZJEDNODUŠENÝ DAŇOVÝ DOKLAD",
    en: "SALES RECEIPT",
    short: "Prodejka",
    prefix: "P-",
  },
};
