import {
  applyAdvanceDeductionsToVatBuckets,
  calculateInvoiceTotals,
  formatCzk,
  type InvoiceTotals,
  type PriceType,
  type StoredVatBreakdownSnapshot,
  type VatMode,
} from "./money";

/**
 * Uložené částky dokladu a jejich vztah k výpočtu z položek. Čisté funkce bez DB, sdílí je doména,
 * PDF i editor: import přebírá zaokrouhlení zdroje (100,00 místo 3 × 33,33 = 99,99), takže uložená
 * a vypočtená částka se mohou lišit. Všude platí uložená, dokud ji někdo výslovně nepřepočte.
 */
export interface StoredHeaderAmounts {
  subtotalMinor: number;
  /** DPH k odvodu (po odečtení zdaněných záloh), stejně jako `invoices.vat_total_minor`. */
  vatTotalMinor: number;
  roundingMinor: number;
  totalMinor: number;
}

export interface StoredLineAmounts {
  vatRate: number;
  subtotalMinor: number;
  vatMinor: number;
  totalMinor: number;
}

type CalcParams = Parameters<typeof calculateInvoiceTotals>[0];

export type DraftCalculation = CalcParams & {
  vatRegime: NonNullable<CalcParams["vatRegime"]>;
  priceType: PriceType;
  discountPercent: number;
  currency: string;
};

/**
 * Vedou oba vstupy ke stejnému výpočtu? Porovnává se výpočet, ne přítomnost polí v požadavku
 * (editor posílá vždy celý doklad). Kurz se neporovnává, částky v měně dokladu na něm nezávisí.
 */
export function sameDraftCalculation(before: DraftCalculation, after: DraftCalculation): boolean {
  const lineInputs = (c: DraftCalculation) =>
    c.items.map((it) => [it.quantityMilli, it.unitPriceMinor, it.priceType ?? c.priceType]);
  const key = (c: DraftCalculation) => {
    const t = calculateInvoiceTotals(c);
    return JSON.stringify([
      c.currency.trim().toUpperCase(),
      c.discountPercent,
      c.vatMode,
      c.vatRegime,
      c.roundToWhole,
      lineInputs(c),
      t.items.map((it) => [it.effectiveVatRate, it.subtotalMinor, it.vatMinor, it.totalMinor]),
      [t.subtotalMinor, t.vatTotalMinor, t.taxableSubtotalMinor, t.taxableVatTotalMinor],
      [t.proformaDeductionMinor, t.roundingMinor, t.totalMinor],
      (c.advanceDeductions ?? []).map((d) => d.targetTaxRate ?? null),
    ]);
  };
  return key(before) === key(after);
}

function sumByRate(lines: StoredLineAmounts[], vatMode: VatMode) {
  const byRate = new Map<number, { baseMinor: number; vatMinor: number; totalMinor: number }>();
  for (const it of lines) {
    const rate = vatMode === "standard" ? it.vatRate : 0;
    const row = byRate.get(rate) ?? { baseMinor: 0, vatMinor: 0, totalMinor: 0 };
    row.baseMinor += it.subtotalMinor;
    row.vatMinor += it.vatMinor;
    row.totalMinor += it.totalMinor;
    byRate.set(rate, row);
  }
  return byRate;
}

export interface AmountsDifference {
  stored: StoredHeaderAmounts;
  calculated: StoredHeaderAmounts;
}

/** Liší se uložený základ, DPH, zaokrouhlení nebo celková částka od výpočtu? Jinak null. */
export function amountsDifference(stored: StoredHeaderAmounts, totals: InvoiceTotals): AmountsDifference | null {
  const calculated: StoredHeaderAmounts = {
    subtotalMinor: totals.subtotalMinor,
    vatTotalMinor: totals.taxableVatTotalMinor,
    roundingMinor: totals.roundingMinor,
    totalMinor: totals.totalMinor,
  };
  const same = (Object.keys(calculated) as Array<keyof StoredHeaderAmounts>).every((k) => calculated[k] === stored[k]);
  if (same) return null;
  const { subtotalMinor, vatTotalMinor, roundingMinor, totalMinor } = stored;
  return { stored: { subtotalMinor, vatTotalMinor, roundingMinor, totalMinor }, calculated };
}

/** Obě varianty částek slovy (stejné znění v API, MCP i editoru). */
export function describeAmountsDifference(diff: AmountsDifference, currency: string): string {
  const show = (a: StoredHeaderAmounts) =>
    `základ ${formatCzk(a.subtotalMinor, { currency })}, DPH ${formatCzk(a.vatTotalMinor, { currency })}` +
    `${a.roundingMinor !== 0 ? `, zaokrouhlení ${formatCzk(a.roundingMinor, { currency })}` : ""}, celkem ${formatCzk(a.totalMinor, { currency })}`;
  return `Uložené částky (${show(diff.stored)}) neodpovídají výpočtu z položek (${show(diff.calculated)}).`;
}

/**
 * Rozpis dokladu z uložených částek pro tisk, když doklad nemá `vat_breakdown_json` a uložené částky
 * se od výpočtu liší. Null = výpočet souhlasí a tiskne se přímo. `lineAmounts` = uložené částky
 * řádků dávají dohromady hlavičku, lze je vytisknout.
 */
export function storedAmountsBreakdown(params: {
  stored: StoredHeaderAmounts;
  lines: StoredLineAmounts[];
  totals: InvoiceTotals;
  vatMode: VatMode;
  advanceDeductions?: CalcParams["advanceDeductions"];
  duzp?: string;
  currency: string;
  rateNumeric: number;
  rateAmount: number;
}): (Pick<
  StoredVatBreakdownSnapshot,
  "vatBreakdown" | "rawSubtotalMinor" | "discountMinor" | "proformaDeductionMinor" | "roundingMinor" | "totalMinor"
> & { lineAmounts: boolean }) | null {
  const { stored, lines, totals } = params;
  const sameLines =
    lines.length === totals.items.length &&
    lines.every((it, i) => it.subtotalMinor === totals.items[i]!.subtotalMinor && it.vatMinor === totals.items[i]!.vatMinor);
  if (sameLines && !amountsDifference(stored, totals)) return null;

  const buckets = (supplyBuckets: ReturnType<typeof sumByRate>) =>
    applyAdvanceDeductionsToVatBuckets({
      supplyBuckets,
      advanceDeductions: params.advanceDeductions,
      duzp: params.duzp,
      currency: params.currency,
      rateNumeric: params.rateNumeric,
      rateAmount: params.rateAmount,
    }).vatBreakdown;
  const sum = (key: "baseMinor" | "vatMinor" | "differenceVatMinor") =>
    vatBreakdown.reduce((acc, b) => acc + b[key], 0);

  let vatBreakdown = buckets(sumByRate(lines, params.vatMode));
  const lineAmounts =
    sum("baseMinor") === stored.subtotalMinor &&
    (sum("differenceVatMinor") === stored.vatTotalMinor || sum("vatMinor") === stored.vatTotalMinor);
  if (!lineAmounts) {
    // Zdroj nedodal částky řádků: rozdíl hlavičky proti výpočtu nese nejvyšší pásmo sazby.
    const supply = sumByRate(
      totals.items.map((it) => ({ ...it, vatRate: it.effectiveVatRate })),
      params.vatMode,
    );
    const largest = [...supply.values()].sort((a, b) => Math.abs(b.totalMinor) - Math.abs(a.totalMinor))[0];
    if (largest) {
      const base = stored.subtotalMinor - totals.subtotalMinor;
      const vat = stored.vatTotalMinor - totals.taxableVatTotalMinor;
      largest.baseMinor += base;
      largest.vatMinor += vat;
      largest.totalMinor += base + vat;
    }
    vatBreakdown = buckets(supply);
  }
  const baseMinor = sum("baseMinor");
  return {
    vatBreakdown,
    lineAmounts,
    // Sleva zůstává podle výpočtu, rozdíl zdroje nese základ.
    rawSubtotalMinor: totals.rawSubtotalMinor + baseMinor - totals.subtotalMinor,
    discountMinor: totals.discountMinor,
    proformaDeductionMinor: totals.proformaDeductionMinor,
    // Vytištěné součty musí dát uloženou celkovou částku.
    roundingMinor: stored.totalMinor - (baseMinor + sum("vatMinor") - totals.proformaDeductionMinor),
    totalMinor: stored.totalMinor,
  };
}
