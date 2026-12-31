import { formatCzk, formatDateCz, formatQuantity } from "./money";

/**
 * Jazyk dokladu (PDF a systémové texty). Čisté funkce bez DB, sdílí je doména, MCP, PDF i editor.
 * Texty zadané uživatelem (položky, jednotky, vlastní poznámky) se nepřekládají.
 */
export const DOCUMENT_LANGUAGES = ["cs", "en"] as const;
export type DocumentLanguage = (typeof DOCUMENT_LANGUAGES)[number];

/** Uložená hodnota jako jazyk; neznámá nebo prázdná = null. */
export function asDocumentLanguage(raw: string | null | undefined): DocumentLanguage | null {
  return raw === "en" || raw === "cs" ? raw : null;
}

/** Jazyk nového dokladu: zvolený na dokladu > výchozí odběratele > čeština. */
export function resolveDocumentLanguage(input: {
  explicit?: string | null;
  contactDefault?: string | null;
}): { language: DocumentLanguage; source: "explicit" | "contact" | "default" } {
  const explicit = asDocumentLanguage(input.explicit);
  if (explicit) return { language: explicit, source: "explicit" };
  const contact = asDocumentLanguage(input.contactDefault);
  if (contact) return { language: contact, source: "contact" };
  return { language: "cs", source: "default" };
}

const NBSP = "\u00a0";
const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Částka podle jazyka dokladu: „1 234,50 €“ / „1,234.50 EUR“. */
export function formatDocumentMoney(
  minor: number,
  lang: DocumentLanguage,
  options: { currency: string; alwaysDecimals?: boolean },
): string {
  if (lang === "cs") return formatCzk(minor, options);
  const digits = options.alwaysDecimals || minor % 100 !== 0 ? 2 : 0;
  const amount = new Intl.NumberFormat("en-GB", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(
    minor / 100,
  );
  return `${amount}${NBSP}${options.currency.toUpperCase()}`;
}

/** Datum podle jazyka dokladu: „15. 6. 2026“ / „15 Jun 2026“ (bez záměny dne a měsíce). */
export function formatDocumentDate(isoDate: string, lang: DocumentLanguage): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate ?? "");
  if (lang === "cs" || !match) return formatDateCz(isoDate);
  return `${Number(match[3])}${NBSP}${MONTHS_EN[Number(match[2]) - 1] ?? match[2]}${NBSP}${match[1]}`;
}

export function formatDocumentQuantity(quantityMilli: number, lang: DocumentLanguage): string {
  if (lang === "cs") return formatQuantity(quantityMilli);
  return new Intl.NumberFormat("en-GB", { maximumFractionDigits: 3 }).format(quantityMilli / 1000);
}

/** Popis řádku daňového dokladu k přijaté platbě (generuje aplikace, ne uživatel). */
export function advancePaymentItemText(lang: DocumentLanguage, proformaNumber: string, vatRate?: number): string {
  const rate = vatRate === undefined ? "" : lang === "en" ? ` (VAT rate ${vatRate} %)` : ` (sazba DPH ${vatRate} %)`;
  return lang === "en"
    ? `Payment received for proforma invoice No. ${proformaNumber}${rate}`
    : `Přijatá platba k zálohové faktuře č. ${proformaNumber}${rate}`;
}

/** Úvodní text daňového dokladu k přijaté platbě. */
export function advanceTaxDocumentNote(
  lang: DocumentLanguage,
  p: { amountMinor: number; currency: string; paymentDate: string; proformaNumber: string },
): string {
  const amount = formatDocumentMoney(p.amountMinor, lang, { currency: p.currency });
  return lang === "en"
    ? `Tax document for the payment of ${amount} received on ${p.paymentDate} for proforma invoice No. ${p.proformaNumber}. Already paid — do not pay.`
    : `Daňový doklad k přijaté platbě ${amount} ze dne ${p.paymentDate} k zálohové faktuře č. ${p.proformaNumber}. Doklad je již uhrazen — neplaťte.`;
}

/** Úvodní text vyúčtování zálohy. */
export function settlementNote(
  lang: DocumentLanguage,
  p: { proformaNumber: string; deductedMinor: number; currency: string; taxDocumentNumbers: Array<string | null | undefined> },
): string {
  const amount = formatDocumentMoney(p.deductedMinor, lang, { currency: p.currency });
  const numbers = p.taxDocumentNumbers.join(", ");
  return lang === "en"
    ? `Final settlement of proforma invoice No. ${p.proformaNumber} (advance payment deducted: ${amount}${numbers ? `, tax document No. ${numbers}` : ""}).`
    : `Vyúčtování zálohové faktury č. ${p.proformaNumber} (odpočet zálohy ${amount}${numbers ? `, daňový doklad č. ${numbers}` : ""}).`;
}

/** Výchozí poděkování pod položkami, které doplňuje aplikace. */
export const DEFAULT_NOTE_AFTER = { cs: "Děkujeme za spolupráci.", en: "Thank you for your business." } as const;

const COURT_CITIES: Record<string, string> = {
  "v praze": "Prague", "v brně": "Brno", "v ostravě": "Ostrava", "v plzni": "Pilsen", "v ústí nad labem": "Ústí nad Labem",
  "v hradci králové": "Hradec Králové", "v českých budějovicích": "České Budějovice",
};

/**
 * Zápis v rejstříku (§ 435 OZ) v patičce anglického dokladu. Překládají se jen ustálená znění
 * (obchodní rejstřík se soudem, oddílem a vložkou; živnostenský rejstřík), jiný text zůstává.
 */
export function localizeRegistryNote(note: string | null | undefined, lang: DocumentLanguage): string {
  const text = (note ?? "").trim();
  if (lang === "cs" || !text) return text;
  if (/^(fyzická osoba |podnikatel |osoba )?(je )?zaps[aá]n[ýáa]? v (živnostenském rejstříku|žr)\.?$/i.test(text)) {
    return "Registered in the Czech Trade Licensing Register";
  }
  const court =
    /^(?:společnost |firma )?(?:je )?zaps[aá]n[áýaéo]? v (?:or|obchodním rejstříku),?(?: veden(?:ém|ého|é))?(?: u)? (ms|ks|městsk(?:ým|ého|ém) soud(?:em|u|ě)|krajsk(?:ým|ého|ém) soud(?:em|u|ě)) (v[e]? [\p{L} ]+?),? odd(?:íl|\.) ?([a-z]+),? (?:vložka|vl\.|vložce) ?(?:č\. ?)?(\d[\d ]*)\.?$/iu.exec(text);
  const city = court ? COURT_CITIES[court[2]!.toLowerCase()] : undefined;
  if (!court || !city) return text;
  const kind = /^(ms|městsk)/i.test(court[1]!) ? "Municipal" : "Regional";
  return `Registered in the Commercial Register kept by the ${kind} Court in ${city}, Section ${court[3]!.toUpperCase()}, Insert ${court[4]!.trim()}`;
}
