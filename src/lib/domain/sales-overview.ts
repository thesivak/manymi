import { resolveStoredCzkMinor } from "./money";

export interface SoldItemRow {
  description: string;
  unit: string;
  quantityMilli: number;
  subtotalMinor: number;
  totalMinor: number;
  currency: string;
  exchangeRate: string | null;
  exchangeRateAmount: number | null;
  exchangeRateMilli: number | null;
  exchangeRateSource: string | null;
}

export interface SalesOverviewRow {
  name: string;
  unit: string;
  quantityMilli: number;
  /** Tržba bez DPH v Kč (cizoměnové položky přepočtené uloženým kurzem dokladu). */
  subtotalMinor: number;
  /** Tržba s DPH v Kč. */
  totalMinor: number;
}

/**
 * Přehled prodeje podle položek. Částky jsou vždy v Kč: položky cizoměnových dokladů se
 * přepočtou kurzem svého dokladu, aby se EUR nesčítala s Kč pod popiskem „Kč“.
 */
export function aggregateSalesOverview(rows: SoldItemRow[]): SalesOverviewRow[] {
  const map = new Map<string, SalesOverviewRow>();
  for (const row of rows) {
    const key = `${row.description.trim().toLowerCase()}|${row.unit}`;
    const prev = map.get(key) ?? {
      name: row.description,
      unit: row.unit,
      quantityMilli: 0,
      subtotalMinor: 0,
      totalMinor: 0,
    };
    const toCzk = (minor: number) => resolveStoredCzkMinor({ ...row, minor, storedCzkMinor: null });
    prev.quantityMilli += row.quantityMilli;
    prev.subtotalMinor += toCzk(row.subtotalMinor);
    prev.totalMinor += toCzk(row.totalMinor);
    map.set(key, prev);
  }
  return [...map.values()].sort((a, b) => b.totalMinor - a.totalMinor);
}
