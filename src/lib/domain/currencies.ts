/**
 * Měny, ve kterých lze vystavit doklad: CZK a měny denního kurzovního lístku ČNB (bez XDR,
 * která není platební měnou). Jediný seznam pro kontakty, doklady (UI, REST API) i MCP, takže
 * překlep typu „ZZZ“ skončí hned chybou, ne až nulovým kurzem při vystavení.
 *
 * Nepodporovaná měna = chyba vstupu (400). Dočasný výpadek ČNB u podporované měny je jiný
 * případ: koncept se uloží s varováním a kurz se doplní při vystavení.
 */
export const SUPPORTED_CURRENCIES = [
  "CZK",
  "EUR",
  "USD",
  "GBP",
  "CHF",
  "PLN",
  "HUF",
  "AUD",
  "BRL",
  "CAD",
  "CNY",
  "DKK",
  "HKD",
  "IDR",
  "ILS",
  "INR",
  "ISK",
  "JPY",
  "KRW",
  "MXN",
  "MYR",
  "NOK",
  "NZD",
  "PHP",
  "RON",
  "SEK",
  "SGD",
  "THB",
  "TRY",
  "ZAR",
] as const;

export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

const SUPPORTED = new Set<string>(SUPPORTED_CURRENCIES);

/** Podporovaný kód měny velkými písmeny, jinak null (neplatný tvar i neznámá měna). */
export function normalizeCurrencyCode(raw: string): SupportedCurrency | null {
  const cur = raw.trim().toUpperCase();
  return SUPPORTED.has(cur) ? (cur as SupportedCurrency) : null;
}

export function isSupportedCurrency(raw: string): boolean {
  return normalizeCurrencyCode(raw) !== null;
}

/** Srozumitelná chyba pro nepodporovanou měnu (stejné znění v UI, REST i MCP). */
export function unsupportedCurrencyMessage(raw: string): string {
  const shown = raw.trim().toUpperCase() || "(prázdná)";
  return `Měna ${shown} není podporovaná. Doklad lze vystavit v CZK nebo v měně kurzovního lístku ČNB: ${SUPPORTED_CURRENCIES.join(", ")}.`;
}

const CURRENCY_SYMBOLS: Partial<Record<SupportedCurrency, string>> = {
  CZK: "Kč",
  EUR: "€",
  USD: "$",
  GBP: "£",
  PLN: "zł",
  CHF: "Fr.",
  HUF: "Ft",
};

/** Nabídka měn pro výběry v UI; aktuální hodnota mimo seznam (starší data) zůstane v nabídce. */
export function currencyOptions(current?: string | null): Array<{ code: string; label: string }> {
  const options: Array<{ code: string; label: string }> = SUPPORTED_CURRENCIES.map((code) => ({
    code,
    label: CURRENCY_SYMBOLS[code] ? `${code} (${CURRENCY_SYMBOLS[code]})` : code,
  }));
  const cur = (current ?? "").trim().toUpperCase();
  return !cur || SUPPORTED.has(cur) ? options : [...options, { code: cur, label: cur }];
}

/**
 * Měna nového dokladu bez výslovné volby: výchozí měna odběratele (jinak měna jeho výchozího
 * účtu) > výchozí měna firmy > CZK.
 * Stejné pravidlo používá stránka nové faktury, editor (po změně odběratele) i MCP create_invoice.
 */
export function resolveDocumentCurrency(params: {
  explicit?: string | null;
  contactDefault?: string | null;
  /** Měna výchozího účtu odběratele; použije se, když odběratel nemá výchozí měnu. */
  contactAccountCurrency?: string | null;
  companyDefault?: string | null;
}): { currency: SupportedCurrency; source: "explicit" | "contact" | "company" | "fallback" } {
  const explicit = params.explicit ? normalizeCurrencyCode(params.explicit) : null;
  if (explicit) return { currency: explicit, source: "explicit" };
  const contact =
    (params.contactDefault ? normalizeCurrencyCode(params.contactDefault) : null) ??
    (params.contactAccountCurrency ? normalizeCurrencyCode(params.contactAccountCurrency) : null);
  if (contact) return { currency: contact, source: "contact" };
  const company = params.companyDefault ? normalizeCurrencyCode(params.companyDefault) : null;
  if (company) return { currency: company, source: "company" };
  return { currency: "CZK", source: "fallback" };
}
