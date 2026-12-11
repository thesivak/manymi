import { vi } from "vitest";

/** Výřez skutečného kurzovního lístku ČNB k 30. 11. 2026 (denni_kurz.txt?date=30.11.2026). */
export const CNB_LIST_2026_11_30 = `30.11.2026 #229
země|měna|množství|kód|kurz
EMU|euro|1|EUR|24,410
Japonsko|jen|100|JPY|14,035
Maďarsko|forint|100|HUF|6,598
Polsko|zlotý|1|PLN|5,454
USA|dolar|1|USD|22,404
Velká Británie|libra|1|GBP|29,229
`;

/** Testy nesmí čekat na ČNB: dotazy na www.cnb.cz dostanou uložený lístek, ostatní jdou dál. */
export function stubCnbFetch() {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return new URL(url).hostname === "www.cnb.cz" ? new Response(CNB_LIST_2026_11_30) : realFetch(input, init);
  });
}
