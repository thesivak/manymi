import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CNB_API_2026_11_30,
  CNB_LIST_2026_11_30,
  connectionReset,
  neverResponds,
  stubCnbFetch,
} from "@/__tests__/helpers/cnb-fixture";

const DATE = "2026-11-30";
type Cnb = typeof import("../cnb");
let cnb: Cnb;
let logged: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  // Čistá paměťová cache a žádná databáze.
  vi.resetModules();
  vi.stubEnv("DATABASE_URL", "");
  vi.useFakeTimers({ now: new Date("2026-12-11T12:00:00Z") });
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
  cnb = await import("../cnb");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Počká na výsledek i přes časovače (timeout, prodleva mezi koly). */
async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: Error & { status?: number } }> {
  const result = promise.then((value) => ({ value }), (error) => ({ error }));
  await vi.runAllTimersAsync();
  return result;
}

describe("kurzovní lístek ČNB — zdroje a výpadky", () => {
  it("bez výpadku stačí www.cnb.cz a druhé volání jde z paměti", async () => {
    const hosts = stubCnbFetch();
    const { value } = await settle(cnb.resolveCnbQuoteForDate("EUR", DATE));
    expect(value).toMatchObject({ rate: "24.410", amount: 1, publishedDate: DATE, listNumber: "229" });
    await settle(cnb.resolveCnbQuoteForDate("USD", DATE));
    expect(hosts).toEqual(["www.cnb.cz"]);
    expect(logged).not.toHaveBeenCalled();
  });

  it.each([
    ["ECONNRESET", connectionReset, { failure: "network", status: undefined }],
    ["timeout", neverResponds, { failure: "timeout", elapsedMs: 4000 }],
    ["HTTP 403", () => new Response("Forbidden", { status: 403 }), { failure: "http", status: 403 }],
    ["HTTP 503", () => new Response("", { status: 503 }), { failure: "http", status: 503 }],
    ["HTML místo lístku (200)", () => new Response("<html>\n<body>\nRequest Rejected\n</body>"), { failure: "parse", status: 200 }],
  ])("%s na www.cnb.cz → kurz 24.410 z api.cnb.cz a důvod v logu", async (_name, www, reason) => {
    const hosts = stubCnbFetch({ www });
    const { value } = await settle(cnb.resolveCnbQuoteForDate("EUR", DATE));
    expect(value).toMatchObject({ rate: "24.410", rateNumeric: 24.41, amount: 1, publishedDate: DATE, listNumber: "229" });
    expect(hosts).toEqual(["www.cnb.cz", "api.cnb.cz"]);
    expect(logged).toHaveBeenCalledTimes(1);
    const [message, fields] = logged.mock.calls[0];
    expect(message).toBe("CNB rate fetch failed");
    expect(fields).toMatchObject({ source: "www.cnb.cz", requestedDate: DATE, ...reason });
    // Žádný text výjimky ani část odpovědi.
    expect(Object.keys(fields as object).sort()).toEqual(["elapsedMs", "failure", "requestedDate", "source", "status"]);
  });

  it("krátký výpadek obou zdrojů překoná druhé kolo", async () => {
    let calls = 0;
    const hosts = stubCnbFetch({
      www: () => (calls++ === 0 ? connectionReset() : new Response(CNB_LIST_2026_11_30)),
      api: connectionReset,
    });
    expect((await settle(cnb.resolveCnbQuoteForDate("EUR", DATE))).value?.rate).toBe("24.410");
    expect(hosts).toEqual(["www.cnb.cz", "api.cnb.cz", "www.cnb.cz"]);
  });

  it("výpadek všech zdrojů: CnbRateError se stručným důvodem, příčinou a logem, žádný kurz", async () => {
    stubCnbFetch({ www: connectionReset, api: () => new Response("", { status: 403 }) });
    const { error } = await settle(cnb.getCnbExchangeRates(DATE));
    expect(error).toBeInstanceOf(cnb.CnbRateError);
    expect(error?.status).toBe(502);
    expect(error?.message).toBe(
      "Nepodařilo se načíst kurzovní lístek ČNB ke dni 2026-11-30 (www.cnb.cz: spojení selhalo; api.cnb.cz: HTTP 403). Zkuste to za chvíli nebo zadejte kurz ručně.",
    );
    expect(error?.cause).toBeInstanceOf(Error);
    expect(logged).toHaveBeenCalledTimes(4);

    // Neúspěch se necachuje.
    stubCnbFetch();
    expect((await settle(cnb.resolveCnbQuoteForDate("EUR", DATE))).value?.rate).toBe("24.410");
  });

  it("když žádný zdroj neodpovídá, skončí nejpozději za 12 s", async () => {
    stubCnbFetch({ www: neverResponds, api: neverResponds });
    const startedAt = Date.now();
    const { error } = await settle(cnb.getCnbExchangeRates(DATE));
    expect(error?.message).toMatch(/www\.cnb\.cz: timeout po 4 s; api\.cnb\.cz: timeout po 4 s/);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(12_000);
  });
});

describe("parsery ČNB", () => {
  it("oba zdroje dávají totožný výsledek", () => {
    const fromText = cnb.parseCnbDailyText(CNB_LIST_2026_11_30, DATE);
    expect(cnb.parseCnbApiJson(CNB_API_2026_11_30, DATE)).toEqual(fromText);
    expect(Object.keys(fromText.quotes)).toHaveLength(8);
  });

  it("JSON: množství 100/1000 a přesný řetězec kurzu", () => {
    const { quotes } = cnb.parseCnbApiJson(CNB_API_2026_11_30, DATE);
    expect(quotes.HUF).toEqual({ currency: "HUF", amount: 100, rate: "6.598", rateNumeric: 6.598, perUnit: 0.06598 });
    expect(quotes.JPY).toMatchObject({ amount: 100, rate: "14.035" });
    expect(quotes.IDR).toMatchObject({ amount: 1000, rate: "1.218", perUnit: 0.001218 });
    expect(quotes.EUR.rate).toBe("24.410");
  });

  it("víkend: datum vyhlášení je poslední pracovní den", () => {
    const friday = CNB_API_2026_11_30.replaceAll("2026-11-30", "2026-11-27");
    expect(cnb.parseCnbApiJson(friday, "2026-11-29")).toMatchObject({
      requestedDate: "2026-11-29", publishedDate: "2026-11-27",
    });
  });

  it.each([
    ["není JSON", "<html>"],
    ["null", "null"],
    ["prázdné", '{"rates":[]}'],
    ["bez data", '{"rates":[{"order":1,"amount":1,"currencyCode":"EUR","rate":24.41}]}'],
    ["pozdější datum", CNB_API_2026_11_30.replaceAll("2026-11-30", "2026-12-01")],
    ["různé dny", CNB_API_2026_11_30.replace("2026-11-30", "2026-11-27")],
    ["různá čísla lístku", CNB_API_2026_11_30.replace('"order":229', '"order":228')],
    ["opakovaná měna", CNB_API_2026_11_30.replace('"USD"', '"EUR"')],
    ["jeden nulový kurz", CNB_API_2026_11_30.replace("24.410", "0")],
    ["jeden záporný kurz", CNB_API_2026_11_30.replace("24.410", "-24.41")],
    ["jeden kurz není číslo", CNB_API_2026_11_30.replace("24.410", "null")],
    ["bez čísla lístku", CNB_API_2026_11_30.replaceAll('"order":229,', "")],
    ["bez použitelných kurzů", '{"rates":[{"validFor":"2026-11-30","order":1,"amount":0,"currencyCode":"EUR","rate":24.41}]}'],
  ])("JSON odmítne odpověď: %s", (_name, body) => {
    expect(() => cnb.parseCnbApiJson(body, DATE)).toThrow(cnb.CnbRateError);
  });

  it.each([
    ["datum vyhlášení", "30.11.2026", "?"],
    ["číslo lístku", " #229", ""],
    ["useknutý řádek", "GBP|29,229", "GB"],
    ["opakovaná měna", "|USD|", "|EUR|"],
    ["nulové množství", "|1000|IDR|", "|0|IDR|"],
  ])("text odmítne vadný lístek: %s", (_name, from, to) => {
    expect(() => cnb.parseCnbDailyText(CNB_LIST_2026_11_30.replace(from, to), DATE)).toThrow(cnb.CnbRateError);
  });
});
