import { vi } from "vitest";

/** Výřez skutečného kurzovního lístku ČNB k 30. 11. 2026 (denni_kurz.txt?date=30.11.2026). */
export const CNB_LIST_2026_11_30 = `30.11.2026 #229
země|měna|množství|kód|kurz
EMU|euro|1|EUR|24,410
Indonesie|rupie|1000|IDR|1,218
Japonsko|jen|100|JPY|14,035
Maďarsko|forint|100|HUF|6,598
Polsko|zlotý|1|PLN|5,454
USA|dolar|1|USD|22,404
Velká Británie|libra|1|GBP|29,229
`;

/** Tytéž kurzy z JSON API ČNB (cnbapi/exrates/daily?date=2026-11-30&lang=EN). */
export const CNB_API_2026_11_30 = `{"rates":[
{"validFor":"2026-11-30","order":229,"country":"EMU","currency":"euro","amount":1,"currencyCode":"EUR","rate":24.410},
{"validFor":"2026-11-30","order":229,"country":"Hungary","currency":"forint","amount":100,"currencyCode":"HUF","rate":6.598},
{"validFor":"2026-11-30","order":229,"country":"Indonesia","currency":"rupiah","amount":1000,"currencyCode":"IDR","rate":1.218},
{"validFor":"2026-11-30","order":229,"country":"Japan","currency":"yen","amount":100,"currencyCode":"JPY","rate":14.035},
{"validFor":"2026-11-30","order":229,"country":"Poland","currency":"zloty","amount":1,"currencyCode":"PLN","rate":5.454},
{"validFor":"2026-11-30","order":229,"country":"United Kingdom","currency":"pound","amount":1,"currencyCode":"GBP","rate":29.229},
{"validFor":"2026-11-30","order":229,"country":"USA","currency":"dollar","amount":1,"currencyCode":"USD","rate":22.404}
]}`;

type CnbReply = (init?: RequestInit) => Response | Promise<Response>;

/**
 * Testy nesmí čekat na ČNB: dotazy na oba zdroje dostanou uložený lístek, ostatní jdou dál.
 * Odpověď zdroje jde přepsat a nasimulovat tak výpadek. Vrací pořadí dotázaných hostů.
 */
export function stubCnbFetch(replies: { www?: CnbReply; api?: CnbReply } = {}): string[] {
  const realFetch = globalThis.fetch;
  const hosts: string[] = [];
  const byHost: Record<string, CnbReply> = {
    "www.cnb.cz": replies.www ?? (() => new Response(CNB_LIST_2026_11_30)),
    "api.cnb.cz": replies.api ?? (() => new Response(CNB_API_2026_11_30)),
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { hostname } = new URL(input instanceof Request ? input.url : String(input));
    const reply = byHost[hostname];
    if (!reply) return realFetch(input, init);
    hosts.push(hostname);
    return reply(init);
  });
  return hosts;
}

/** Chyba, jakou hodí `fetch` v Node při přerušeném spojení. */
export const connectionReset: CnbReply = () => {
  throw new TypeError("fetch failed", {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });
};

/** Server, který nikdy neodpoví; skončí až přerušením přes AbortSignal. */
export const neverResponds: CnbReply = (init) =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });
