/**
 * Historický i denní kurzovní lístek České národní banky (ČNB) dle § 4 odst. 5 ZDPH.
 *
 * Pravidla:
 * - Načítá denní kurzovní lístek ČNB pro konkrétní datum z `www.cnb.cz`; když neodpoví,
 *   zkusí druhý oficiální zdroj ČNB `api.cnb.cz`. Oba dávají shodný výsledek.
 * - Uchovává přesný pár `(amount, rate)` z ČNB (např. `100 HUF = 6.234 CZK`), bez ztráty přesnosti.
 * - Ukládá kurzy do sdílené DB cache `cnb_rates` + krátké paměťové L1 cache.
 * - NIKDY tiše nepodsouvá vymyšlený/záložní kurz ani `1:1` pro cizí měnu!
 */

import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { safeDbErrorFields } from "@/db/errors";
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
    options?: ErrorOptions,
  ) {
    super(message, options);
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

/**
 * Sjednotí zápis kurzu na aspoň 3 desetinná místa jako v kurzovním lístku. JSON API posílá
 * číslo, které koncové nuly ztratí (24.41), textový lístek je má ("24,410").
 */
function normalizeRate(raw: string): string | null {
  const m = /^(\d+)(?:[.,](\d+))?$/.exec(raw.trim());
  return m ? `${m[1]}.${(m[2] ?? "").padEnd(3, "0")}` : null;
}

/** Společná kontrola a sestavení lístku pro oba zdroje ČNB i databázovou cache. */
function buildSnapshot(
  requestedDate: string,
  publishedDate: string,
  listNumber: string,
  rows: Array<{ code: string; amount: number; rate: string }>,
): CnbRatesSnapshot {
  // Bez platného data vyhlášení nevíme, ke kterému dni kurz patří.
  if (!isRealIsoDate(publishedDate) || publishedDate > requestedDate) {
    throw new CnbRateError("Kurzovní lístek ČNB vrátil neplatné datum vyhlášení.");
  }
  if (!/^\d+$/.test(listNumber)) {
    throw new CnbRateError("Kurzovní lístek ČNB nemá platné číslo.");
  }

  const rates: Record<string, number> = { CZK: 1 };
  const quotes: Record<string, CnbCurrencyQuote> = {
    CZK: { currency: "CZK", amount: 1, rate: "1", rateNumeric: 1, perUnit: 1 },
  };
  // Jediný vadný nebo opakovaný řádek znamená, že lístku nelze věřit jako celku.
  for (const row of rows) {
    const rate = normalizeRate(row.rate);
    const rateNumeric = Number(rate);
    if (
      !/^[A-Z]{3}$/.test(row.code) ||
      quotes[row.code] ||
      !rate ||
      !Number.isFinite(rateNumeric) ||
      rateNumeric <= 0 ||
      !Number.isSafeInteger(row.amount) ||
      row.amount <= 0
    ) {
      throw new CnbRateError("Kurzovní lístek ČNB obsahuje neplatný řádek.");
    }
    const perUnit = Number((rateNumeric / row.amount).toFixed(6));
    rates[row.code] = perUnit;
    quotes[row.code] = { currency: row.code, amount: row.amount, rate, rateNumeric, perUnit };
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

/** Parsuje textový formát denního kurzovního lístku ČNB (`denni_kurz.txt`). */
export function parseCnbDailyText(text: string, requestedDate: string): CnbRatesSnapshot {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) {
    throw new CnbRateError("Kurzovní lístek ČNB vrátil neplatnou odpověď.");
  }
  const publishedDate = parseCnbHeaderDate(lines[0].split(/\s+/)[0] ?? "");
  const listNumber = lines[0].match(/#(\d+)/)?.[1] ?? "";
  const rows = lines
    .slice(2)
    .map((line) => line.split("|"))
    .map((parts) => ({ code: (parts[3] ?? "").trim(), amount: Number(parts[2]), rate: parts[4] ?? "" }));
  return buildSnapshot(requestedDate, publishedDate, listNumber, rows);
}

/** Parsuje odpověď JSON API ČNB (`api.cnb.cz/cnbapi/exrates/daily`). */
export function parseCnbApiJson(text: string, requestedDate: string): CnbRatesSnapshot {
  let body: { rates?: unknown } | null;
  try {
    body = JSON.parse(text);
  } catch (err) {
    throw new CnbRateError("API ČNB vrátilo neplatnou odpověď.", 502, { cause: err });
  }
  if (!Array.isArray(body?.rates) || body.rates.length === 0) {
    throw new CnbRateError("API ČNB vrátilo neplatnou odpověď.");
  }
  const items = body.rates as Array<Record<string, unknown> | null>;
  const { validFor, order } = items[0] ?? {};
  if (items.some((r) => r?.validFor !== validFor || r?.order !== order)) {
    throw new CnbRateError("API ČNB vrátilo kurzy z různých lístků.");
  }
  return buildSnapshot(
    requestedDate,
    String(validFor ?? ""),
    String(order ?? ""),
    items.map((r) => ({
      code: String(r?.currencyCode ?? "").trim(),
      amount: typeof r?.amount === "number" ? r.amount : NaN,
      rate: String(r?.rate ?? ""),
    })),
  );
}

async function readDbCache(requestedDate: string): Promise<CnbRatesSnapshot | null> {
  if (!process.env.DATABASE_URL) return null;
  try {
    const rows = await db
      .select()
      .from(cnbRates)
      .where(eq(cnbRates.requestedDate, requestedDate));
    if (rows.length === 0) return null;

    // Lístek se ukládá jedním zápisem; řádky z různých zápisů se nesmí složit dohromady.
    const [first] = rows;
    const consistent = rows.every(
      (r) =>
        r.publishedDate === first.publishedDate &&
        r.listNumber === first.listNumber &&
        r.fetchedAt === first.fetchedAt,
    );
    if (!consistent) {
      console.warn("CNB rate cache ignored", { requestedDate, reason: "inconsistent" });
      return null;
    }
    return buildSnapshot(
      requestedDate,
      first.publishedDate,
      first.listNumber,
      rows.map((r) => ({ code: r.currency, amount: r.amount, rate: r.rate })),
    );
  } catch (err) {
    if (err instanceof CnbRateError) console.warn("CNB rate cache ignored", { requestedDate, reason: "invalid" });
    else console.warn("CNB rate cache read failed", { requestedDate, code: safeDbErrorFields(err).code });
    return null;
  }
}

/** Nahradí v cache celý lístek pro dané datum, nebo nic. */
async function writeDbCache(snapshot: CnbRatesSnapshot): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  const { requestedDate, publishedDate, listNumber } = snapshot;
  try {
    const fetchedAt = new Date().toISOString();
    const values = Object.values(snapshot.quotes)
      .filter((q) => q.currency !== "CZK")
      .map((q) => ({
        id: crypto.randomUUID(),
        requestedDate,
        publishedDate,
        listNumber,
        currency: q.currency,
        amount: q.amount,
        rate: q.rate,
        fetchedAt,
      }))
      .sort((a, b) => (a.currency < b.currency ? -1 : 1));
    await db.transaction(async (tx) => {
      // Zámek na datum: bez něj by dva zápisy prošly DELETE zároveň a řádky různých měn se smíchaly.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cnb_rates:${requestedDate}`}, 0))`);
      await tx.delete(cnbRates).where(eq(cnbRates.requestedDate, requestedDate));
      await tx.insert(cnbRates).values(values);
    });
  } catch (err) {
    // Výpadek cache doklad neblokuje, kurz už máme.
    console.warn("CNB rate cache write failed", { requestedDate, code: safeDbErrorFields(err).code });
  }
}

const CNB_SOURCES = [
  {
    host: "www.cnb.cz",
    url: (isoDate: string) =>
      `https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt?date=${isoToCnbQueryDate(isoDate)}`,
    parse: parseCnbDailyText,
  },
  {
    host: "api.cnb.cz",
    url: (isoDate: string) => `https://api.cnb.cz/cnbapi/exrates/daily?date=${isoDate}&lang=EN`,
    parse: parseCnbApiJson,
  },
];

/** Dvě kola přes oba zdroje; celkem nejvýše 12 s, aby se vešla do limitu serverless funkce. */
const CNB_ROUNDS = 2;
const CNB_ATTEMPT_TIMEOUT_MS = 4_000;
const CNB_TOTAL_BUDGET_MS = 12_000;
const CNB_MIN_ATTEMPT_MS = 1_000;
const CNB_RETRY_DELAY_MS = 300;

async function fetchCnbSnapshot(requestedDate: string): Promise<CnbRatesSnapshot> {
  const deadline = Date.now() + CNB_TOTAL_BUDGET_MS;
  const reasons = new Map<string, string>();
  let lastError: unknown;

  for (let round = 0; round < CNB_ROUNDS; round++) {
    if (round > 0) await new Promise((resolve) => setTimeout(resolve, CNB_RETRY_DELAY_MS));
    for (const source of CNB_SOURCES) {
      const startedAt = Date.now();
      const timeoutMs = Math.min(CNB_ATTEMPT_TIMEOUT_MS, deadline - startedAt);
      if (timeoutMs < CNB_MIN_ATTEMPT_MS) break;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let status: number | undefined;
      try {
        const res = await fetch(source.url(requestedDate), { signal: controller.signal, cache: "no-store" });
        status = res.status;
        if (!res.ok) throw new CnbRateError(`Kurzovní lístek ČNB není dostupný (HTTP ${status}).`);
        return source.parse(await res.text(), requestedDate);
      } catch (err) {
        lastError = err;
        const failure = controller.signal.aborted
          ? "timeout"
          : status === undefined
            ? "network"
            : status < 200 || status > 299
              ? "http"
              : err instanceof CnbRateError
                ? "parse"
                : "network";
        // Bez textu výjimky: může obsahovat část odpovědi nebo adresu.
        console.error("CNB rate fetch failed", {
          source: source.host,
          requestedDate,
          failure,
          status,
          elapsedMs: Date.now() - startedAt,
        });
        reasons.set(
          source.host,
          {
            timeout: `timeout po ${Math.round(timeoutMs / 1000)} s`,
            network: "spojení selhalo",
            http: `HTTP ${status}`,
            parse: "neplatná odpověď",
          }[failure],
        );
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const detail = [...reasons].map(([host, reason]) => `${host}: ${reason}`).join("; ");
  throw new CnbRateError(
    `Nepodařilo se načíst kurzovní lístek ČNB ke dni ${requestedDate} (${detail}). Zkuste to za chvíli nebo zadejte kurz ručně.`,
    502,
    { cause: lastError },
  );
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

  const snapshot = await fetchCnbSnapshot(requestedDate);
  const ttlMs = isHistorical ? 24 * 60 * 60 * 1000 : 30 * 60 * 1000;
  memoryCache.set(requestedDate, { data: snapshot, expiresAt: Date.now() + ttlMs });
  if (isHistorical && !options?.skipPersist) {
    await writeDbCache(snapshot);
  }
  return snapshot;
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
