/**
 * Historický i denní kurzovní lístek České národní banky (ČNB) dle § 4 odst. 5 ZDPH.
 *
 * Pravidla:
 * - Načítá denní kurzovní lístek ČNB pro konkrétní datum (`?date=DD.MM.YYYY`).
 * - Uchovává přesný pár `(amount, rate)` z ČNB (např. `100 HUF = 6.234 CZK`), bez ztráty přesnosti.
 * - Ukládá kurzy do sdílené DB cache `cnb_rates` + krátké paměťové L1 cache.
 * - NIKDY tiše nepodsouvá vymyšlený/záložní kurz ani `1:1` pro cizí měnu!
 */

import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { cnbRates } from "@/db/schema";
import { isRealIsoDate, todayIso } from "./czech";

export interface CnbCurrencyQuote {
  currency: string;
  amount: number;
  /** Přesný kurz ČNB jako desetinný řetězec s tečkou (např. "25.125" nebo "6.234"). */
  rate: string;
  /** Číselná hodnota `rate` za `amount` jednotek měny. */
  rateNumeric: number;
  /** Kurz za 1 jednotku měny (informativní pro UI). */
  perUnit: number;
}

export interface CnbRatesSnapshot {
  requestedDate: string;
  /** Skutečné datum vyhlášení kurzovního lístku ČNB (ISO YYYY-MM-DD). */
  publishedDate: string;
  /** Zpětně kompatibilní datum (ISO YYYY-MM-DD). */
  date: string;
  listNumber: string;
  /** Zpětně kompatibilní mapa `1 jednotka měny v Kč`. */
  rates: Record<string, number>;
  /** Přesné kotace ČNB včetně `amount` (1 / 100 / 1000). */
  quotes: Record<string, CnbCurrencyQuote>;
  source: "cnb";
}

export class CnbRateError extends Error {
  constructor(
    message: string,
    public readonly status = 502,
  ) {
    super(message);
    this.name = "CnbRateError";
  }
}

const memoryCache = new Map<string, { data: CnbRatesSnapshot; expiresAt: number }>();

function isoToCnbQueryDate(isoDate: string): string {
  const [y, m, d] = isoDate.split("-");
  return `${d}.${m}.${y}`;
}

function parseCnbHeaderDate(raw: string): string {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(raw.trim());
  if (!m) return "";
  return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/** Parsuje textový formát denního kurzovního lístku ČNB (`denni_kurz.txt`). */
export function parseCnbDailyText(text: string, requestedDate: string): CnbRatesSnapshot {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) {
    throw new CnbRateError("Kurzovní lístek ČNB vrátil neplatnou odpověď.");
  }

  const headerParts = lines[0].split(/\s+/);
  const publishedDate = parseCnbHeaderDate(headerParts[0] ?? "") || requestedDate;
  const listMatch = lines[0].match(/#(\d+)/);
  const listNumber = listMatch ? listMatch[1] : "";

  const rates: Record<string, number> = { CZK: 1 };
  const quotes: Record<string, CnbCurrencyQuote> = {
    CZK: { currency: "CZK", amount: 1, rate: "1", rateNumeric: 1, perUnit: 1 },
  };

  for (const line of lines.slice(2)) {
    const parts = line.split("|");
    if (parts.length < 5) continue;
    const amount = Number(parts[2].replace(",", "."));
    const code = parts[3].trim().toUpperCase();
    const rateRaw = parts[4].trim().replace(",", ".");
    const rateNumeric = Number(rateRaw);
    if (
      code &&
      Number.isInteger(amount) &&
      amount > 0 &&
      Number.isFinite(rateNumeric) &&
      rateNumeric > 0
    ) {
      const perUnit = Number((rateNumeric / amount).toFixed(6));
      rates[code] = perUnit;
      quotes[code] = {
        currency: code,
        amount,
        rate: rateRaw,
        rateNumeric,
        perUnit,
      };
    }
  }

  if (Object.keys(quotes).length <= 1) {
    throw new CnbRateError("V kurzovním lístku ČNB nebyly nalezeny žádné měny.");
  }

  return {
    requestedDate,
    publishedDate,
    date: publishedDate,
    listNumber,
    rates,
    quotes,
    source: "cnb",
  };
}

async function readDbCache(requestedDate: string): Promise<CnbRatesSnapshot | null> {
  if (!process.env.DATABASE_URL) return null;
  try {
    const rows = await db
      .select()
      .from(cnbRates)
      .where(eq(cnbRates.requestedDate, requestedDate));
    if (rows.length === 0) return null;

    const rates: Record<string, number> = { CZK: 1 };
    const quotes: Record<string, CnbCurrencyQuote> = {
      CZK: { currency: "CZK", amount: 1, rate: "1", rateNumeric: 1, perUnit: 1 },
    };
    for (const r of rows) {
      const rateNumeric = Number(r.rate);
      if (!Number.isFinite(rateNumeric) || rateNumeric <= 0) continue;
      const perUnit = Number((rateNumeric / r.amount).toFixed(6));
      rates[r.currency] = perUnit;
      quotes[r.currency] = {
        currency: r.currency,
        amount: r.amount,
        rate: r.rate,
        rateNumeric,
        perUnit,
      };
    }
    const first = rows[0];
    return {
      requestedDate,
      publishedDate: first.publishedDate,
      date: first.publishedDate,
      listNumber: first.listNumber,
      rates,
      quotes,
      source: "cnb",
    };
  } catch {
    return null;
  }
}

async function writeDbCache(snapshot: CnbRatesSnapshot): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  try {
    const now = new Date().toISOString();
    const values = Object.values(snapshot.quotes)
      .filter((q) => q.currency !== "CZK")
      .map((q) => ({
        id: crypto.randomUUID(),
        requestedDate: snapshot.requestedDate,
        publishedDate: snapshot.publishedDate,
        listNumber: snapshot.listNumber,
        currency: q.currency,
        amount: q.amount,
        rate: q.rate,
        fetchedAt: now,
      }));
    if (values.length === 0) return;
    await db.insert(cnbRates).values(values).onConflictDoNothing();
  } catch {
    // DB cache failure is non-fatal
  }
}

/**
 * Načte kurzovní lístek ČNB platný pro dané datum (`isoDate`, výchozí dnešek v Europe/Prague).
 * Historické dny jsou neměnné a cachují se dlouhodobě; dnešní den se cachuje krátce (kvůli
 * vyhlášení ČNB ve 14:30). Při nedostupnosti ČNB vyhodí `CnbRateError` — nikdy nevrací smyšlený kurz.
 */
export async function getCnbExchangeRates(
  isoDate?: string,
  options?: { skipPersist?: boolean },
): Promise<CnbRatesSnapshot> {
  const today = todayIso();
  const requestedDate = isoDate && isRealIsoDate(isoDate) ? isoDate : today;
  if (requestedDate > today) {
    throw new CnbRateError(
      `Kurz ČNB pro budoucí datum ${requestedDate} ještě nebyl vyhlášen. Uložte doklad jako koncept nebo zadejte pevný/ruční kurz.`,
      400,
    );
  }

  const cached = memoryCache.get(requestedDate);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const isHistorical = requestedDate < today;
  if (isHistorical) {
    const fromDb = await readDbCache(requestedDate);
    if (fromDb) {
      memoryCache.set(requestedDate, { data: fromDb, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
      return fromDb;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const url = `https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt?date=${isoToCnbQueryDate(requestedDate)}`;
    const res = await fetch(url, { signal: controller.signal, cache: "no-store" });
    if (!res.ok) {
      throw new CnbRateError(`Kurzovní lístek ČNB není dostupný (HTTP ${res.status}).`);
    }
    const text = await res.text();
    const snapshot = parseCnbDailyText(text, requestedDate);

    const ttlMs = isHistorical ? 24 * 60 * 60 * 1000 : 30 * 60 * 1000;
    memoryCache.set(requestedDate, { data: snapshot, expiresAt: Date.now() + ttlMs });
    if (isHistorical && !options?.skipPersist) {
      await writeDbCache(snapshot);
    }
    return snapshot;
  } catch (err) {
    if (err instanceof CnbRateError) throw err;
    throw new CnbRateError(
      "Nepodařilo se načíst kurzovní lístek ČNB. Zkuste to za chvíli nebo zadejte kurz ručně.",
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Vrátí přesnou kotaci ČNB pro konkrétní měnu a datum (DUZP). Pro neznámou měnu vyhodí chybu. */
export async function resolveCnbQuoteForDate(
  currency: string,
  isoDate: string,
  options?: { skipPersist?: boolean },
): Promise<CnbCurrencyQuote & { publishedDate: string; listNumber: string }> {
  const code = currency.trim().toUpperCase();
  if (code === "CZK") {
    return {
      currency: "CZK",
      amount: 1,
      rate: "1",
      rateNumeric: 1,
      perUnit: 1,
      publishedDate: isoDate,
      listNumber: "",
    };
  }
  const snapshot = await getCnbExchangeRates(isoDate, options);
  const quote = snapshot.quotes[code];
  if (!quote) {
    throw new CnbRateError(
      `Měna ${code} není v denním kurzovním lístku ČNB ke dni ${snapshot.publishedDate}. Zadejte kurz ručně.`,
      400,
    );
  }
  return {
    ...quote,
    publishedDate: snapshot.publishedDate,
    listNumber: snapshot.listNumber,
  };
}

/** Vrátí kurz z mapy nebo null (nikdy tiché `?? 1` pro cizí měnu!). */
export function getRateForCurrency(
  rates: Record<string, number>,
  currency: string,
): number | null {
  const code = currency.trim().toUpperCase();
  if (code === "CZK") return 1;
  const val = rates[code];
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : null;
}
