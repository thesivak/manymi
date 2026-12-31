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

export interface AmountsDifference {
  stored: StoredHeaderAmounts;
  calculated: StoredHeaderAmounts;
}

/** Částky hlavičky dokladu z výpočtu, ve stejném významu jako uložené. */
export function headerAmounts(totals: InvoiceTotals): StoredHeaderAmounts {
  return {
    subtotalMinor: totals.subtotalMinor,
    vatTotalMinor: totals.taxableVatTotalMinor,
    roundingMinor: totals.roundingMinor,
    totalMinor: totals.totalMinor,
  };
}

/** Liší se uložený základ, DPH, zaokrouhlení nebo celková částka od výpočtu? Jinak null. */
export function amountsDifference(stored: StoredHeaderAmounts, totals: InvoiceTotals): AmountsDifference | null {
  const calculated = headerAmounts(totals);
  const same = (Object.keys(calculated) as Array<keyof StoredHeaderAmounts>).every((k) => calculated[k] === stored[k]);
  if (same) return null;
  const { subtotalMinor, vatTotalMinor, roundingMinor, totalMinor } = stored;
  return { stored: { subtotalMinor, vatTotalMinor, roundingMinor, totalMinor }, calculated };
}

/** `stored` = uložené částky nesouhlasí s položkami, `changed` = zobrazený výpočet už neplatí (platby zálohy). */
export type AmountsDifferenceReason = "stored" | "changed";

/** Obě varianty částek slovy (stejné znění v API, MCP i editoru). */
export function describeAmountsDifference(
  diff: AmountsDifference,
  currency: string,
  reason: AmountsDifferenceReason = "stored",
): string {
  const show = (a: StoredHeaderAmounts) =>
    `základ ${formatCzk(a.subtotalMinor, { currency })}, DPH ${formatCzk(a.vatTotalMinor, { currency })}` +
    `${a.roundingMinor !== 0 ? `, zaokrouhlení ${formatCzk(a.roundingMinor, { currency })}` : ""}, celkem ${formatCzk(a.totalMinor, { currency })}`;
  if (reason === "changed") {
    return `Částky dokladu se mezitím změnily (například platby nebo daňové doklady zálohy): zobrazeno ${show(diff.stored)}; aktuálně ${show(diff.calculated)}.`;
  }
  return `Uložené částky (${show(diff.stored)}) neodpovídají výpočtu z položek (${show(diff.calculated)}).`;
}

export interface StoredAmountsBreakdown {
  /** Základ řádku k tisku: uložený, chybí-li ve zdroji, vypočtený. */
  lineNets: number[];
  /**
   * Rozpis podle sazeb. Null = z uložených částek ho nelze spolehlivě určit; tiskne se jen základ,
   * DPH a celkem z hlavičky s upozorněním. Chybějící daň se nikdy nepřiřazuje odhadem.
   */
  breakdown: Pick<
    StoredVatBreakdownSnapshot,
    "vatBreakdown" | "rawSubtotalMinor" | "discountMinor" | "proformaDeductionMinor" | "roundingMinor" | "totalMinor"
  > | null;
}

interface RateBucket {
  baseMinor: number;
  vatMinor: number;
  totalMinor: number;
}

/**
 * Rozpis dokladu z uložených částek pro tisk, když doklad nemá `vat_breakdown_json` a uložené částky
 * se od výpočtu liší. Null = výpočet souhlasí a tiskne se přímo.
 *
 * 1. Uložené částky řádků, pokud dají hlavičku.
 * 2. Chybí-li ve zdroji částky některých řádků, doplní se z výpočtu. Zbylý rozdíl proti hlavičce smí
 *    nést jen jediná možná sazba (sazba řádků bez částek; jinak jediná sazba dokladu, u samotné DPH
 *    jediná nenulová sazba) a výsledná daň musí sazbě odpovídat.
 * 3. Jinak rozpis určit nejde (`breakdown: null`).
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
}): StoredAmountsBreakdown | null {
  const { stored, lines, totals } = params;
  const calculated = totals.items;
  const sameLines =
    lines.length === calculated.length &&
    lines.every((it, i) => it.subtotalMinor === calculated[i]!.subtotalMinor && it.vatMinor === calculated[i]!.vatMinor);
  if (sameLines && !amountsDifference(stored, totals)) return null;

  const taxed = params.vatMode === "standard";
  const rows = calculated.map((calc, i) => {
    const line = lines[i];
    const baseMissing = !line || (line.subtotalMinor === 0 && calc.subtotalMinor !== 0);
    const vatMissing = !line || (line.vatMinor === 0 && calc.vatMinor !== 0);
    return {
      rate: taxed ? calc.effectiveVatRate : 0,
      stored: { base: line?.subtotalMinor ?? 0, vat: line?.vatMinor ?? 0 },
      filled: {
        base: baseMissing ? calc.subtotalMinor : line.subtotalMinor,
        vat: vatMissing ? calc.vatMinor : line.vatMinor,
      },
      missing: baseMissing || vatMissing,
    };
  });
  const lineNets = rows.map((r) => r.filled.base);

  const bucketsOf = (key: "stored" | "filled") => {
    const byRate = new Map<number, RateBucket>();
    for (const row of rows) {
      const bucket = byRate.get(row.rate) ?? { baseMinor: 0, vatMinor: 0, totalMinor: 0 };
      bucket.baseMinor += row[key].base;
      bucket.vatMinor += row[key].vat;
      bucket.totalMinor += row[key].base + row[key].vat;
      byRate.set(row.rate, bucket);
    }
    return byRate;
  };
  const build = (supplyBuckets: Map<number, RateBucket>) =>
    applyAdvanceDeductionsToVatBuckets({
      supplyBuckets,
      advanceDeductions: params.advanceDeductions,
      duzp: params.duzp,
      currency: params.currency,
      rateNumeric: params.rateNumeric,
      rateAmount: params.rateAmount,
    }).vatBreakdown;
  const residual = (vatBreakdown: ReturnType<typeof build>) => {
    const sum = (key: "baseMinor" | "vatMinor" | "differenceVatMinor") =>
      vatBreakdown.reduce((acc, b) => acc + b[key], 0);
    const vat = stored.vatTotalMinor - sum("differenceVatMinor");
    // Import ukládá do hlavičky i plnou DPH před odečtením zdaněných záloh.
    return { base: stored.subtotalMinor - sum("baseMinor"), vat: stored.vatTotalMinor === sum("vatMinor") ? 0 : vat };
  };
  const noVatAtZeroRate = (supply: Map<number, RateBucket>) => (supply.get(0)?.vatMinor ?? 0) === 0;
  const accept = (supply: Map<number, RateBucket>): StoredAmountsBreakdown | null => {
    if (!noVatAtZeroRate(supply)) return null;
    const vatBreakdown = build(supply);
    const rest = residual(vatBreakdown);
    if (rest.base !== 0 || rest.vat !== 0) return null;
    const vatMinor = vatBreakdown.reduce((acc, b) => acc + b.vatMinor, 0);
    return {
      lineNets,
      breakdown: {
        vatBreakdown,
        // Sleva zůstává podle výpočtu, rozdíl zdroje nese základ.
        rawSubtotalMinor: totals.rawSubtotalMinor + stored.subtotalMinor - totals.subtotalMinor,
        discountMinor: totals.discountMinor,
        proformaDeductionMinor: totals.proformaDeductionMinor,
        // Vytištěné součty musí dát uloženou celkovou částku.
        roundingMinor: stored.totalMinor - (stored.subtotalMinor + vatMinor - totals.proformaDeductionMinor),
        totalMinor: stored.totalMinor,
      },
    };
  };

  const fromLines = accept(bucketsOf("stored"));
  if (fromLines) return { ...fromLines, lineNets: rows.map((r) => r.stored.base) };

  const supply = bucketsOf("filled");
  const rest = residual(build(supply));
  if (rest.base !== 0 || rest.vat !== 0) {
    const missingRates = new Set(rows.filter((r) => r.missing).map((r) => r.rate));
    const candidates = [...(missingRates.size > 0 ? missingRates : new Set(supply.keys()))];
    const baseRate = rest.base === 0 || candidates.length === 1 ? candidates[0] : undefined;
    const vatRates = candidates.filter((r) => r > 0);
    // DPH smí nést jen nenulová sazba; rozdíl základu i DPH musí patřit téže sazbě.
    const vatRate = rest.vat === 0 ? baseRate : vatRates.length === 1 ? vatRates[0] : undefined;
    const target = rest.base !== 0 && baseRate !== vatRate ? undefined : vatRate;
    const bucket = target === undefined ? undefined : supply.get(target);
    if (target === undefined || !bucket) return { lineNets, breakdown: null };
    bucket.baseMinor += rest.base;
    bucket.vatMinor += rest.vat;
    bucket.totalMinor += rest.base + rest.vat;
    const expectedVat = (bucket.baseMinor * target) / 100;
    const tolerance = rows.filter((r) => r.rate === target).length + 1;
    if (Math.abs(bucket.vatMinor - expectedVat) > tolerance) return { lineNets, breakdown: null };
  }
  return accept(supply) ?? { lineNets, breakdown: null };
}
