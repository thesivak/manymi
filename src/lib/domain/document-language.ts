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

/** Běžné jednotky (česky bez tečky a diakritiky) → anglicky [jednotné číslo, jinak]. */
const UNITS_EN: Record<string, readonly [string, string]> = {};
const addUnits = (forms: string, one: string, many = one) => {
  for (const form of forms.split(" ")) UNITS_EN[form] = [one, many];
};
addUnits("ks kus kusy kusu", "pcs");
addUnits("hod hodina hodiny hodin", "hr", "hrs");
addUnits("min minuta minuty minut", "min");
addUnits("den dny dni dnu", "day", "days");
addUnits("clovekoden clovekodny clovekodnu", "man-day", "man-days");
addUnits("tyden tydny tydnu", "week", "weeks");
addUnits("mes mesic mesice mesicu", "month", "months");
addUnits("rok roky roku let", "year", "years");
addUnits("ctvrtleti", "quarter", "quarters");
addUnits("bal baleni", "pack", "packs");
addUnits("kpl komplet sada sady sad", "set", "sets");
addUnits("par pary paru", "pair", "pairs");
addUnits("osoba osoby osob os", "person", "persons");
addUnits("licence licenci", "licence", "licences");
addUnits("sluzba sluzby sluzeb", "service", "services");
addUnits("strana strany stran", "page", "pages");
addUnits("normostrana normostrany normostran", "standard page", "standard pages");
addUnits("slovo slova slov", "word", "words");
addUnits("bm", "m");

/** Jednotka v jazyce dokladu: běžné české se překládají, vlastní text uživatele zůstává. */
export function localizeUnit(unit: string, quantityMilli: number, lang: DocumentLanguage): string {
  if (lang === "cs") return unit;
  const key = unit.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\.$/, "");
  const forms = Object.hasOwn(UNITS_EN, key) ? UNITS_EN[key] : undefined;
  return forms ? forms[Math.abs(quantityMilli) === 1000 ? 0 : 1] : unit;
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

type SettlementDeductions = ReadonlyArray<{ wasTaxed: boolean; sourceNumber?: string | null; totalMinor: number }>;

/** Věta o vyúčtování pro doklad s daným odpočtem; bez odpočtu prázdná. */
export function documentSettlementNote(
  lang: DocumentLanguage,
  p: { proformaNumber: string; currency: string; deductedMinor: number; deductions: SettlementDeductions },
): string {
  if (p.deductedMinor <= 0) return "";
  return settlementNote(lang, {
    ...p,
    taxDocumentNumbers: [...new Set(p.deductions.filter((d) => d.wasTaxed).map((d) => d.sourceNumber))],
  });
}

/**
 * Větu o vyúčtování zálohy skládá aplikace při tisku (příznak `settlementNote`), poznámka uživatele se
 * nikdy neprohledává ani nepřepisuje. Starší koncept (pole NULL) měl větu jako celý úvodní text: převezme
 * se, jen když se text rovná znění, které aplikace složila z jeho uložených odpočtů. Jinak je to text uživatele.
 */
export function splitSettlementNote(p: {
  settlementNote: string | null;
  noteBefore: string;
  currency: string;
  /** Číslo vyúčtované zálohy; null = doklad zálohu nevyúčtovává. */
  proformaNumber: string | null;
  deductions: SettlementDeductions;
}): { managed: boolean; noteBefore: string } {
  if (p.proformaNumber === null) return { managed: false, noteBefore: p.noteBefore };
  if (p.settlementNote !== null) return { managed: true, noteBefore: p.noteBefore };
  const untouched = storedSettlementSentences({ ...p, proformaNumber: p.proformaNumber }).includes(p.noteBefore);
  return { managed: untouched, noteBefore: untouched ? "" : p.noteBefore };
}

/** Znění věty, které aplikace složila z uložených odpočtů (v obou jazycích). */
function storedSettlementSentences(p: { proformaNumber: string; currency: string; deductions: SettlementDeductions }): string[] {
  const deductedMinor = p.deductions.reduce((a, d) => a + Math.max(0, d.totalMinor), 0);
  return DOCUMENT_LANGUAGES.map((lang) => documentSettlementNote(lang, { ...p, deductedMinor })).filter(Boolean);
}

/**
 * Úvodní text přijatý pro doklad, kterému větu skládá aplikace. Editor starší verze (otevřený přes
 * nasazení) ji posílá na začátku úvodního textu; tiskla by se dvakrát, po další platbě i s jinou
 * částkou. Odebírá se jen přesné znění na začátku, kam ji tisk stejně doplní.
 */
export function incomingSettlementNote(
  noteBefore: string,
  p: { proformaNumber: string; currency: string; deductions: SettlementDeductions },
): string {
  const sentence = storedSettlementSentences(p).find((s) => noteBefore.startsWith(s));
  return sentence ? noteBefore.slice(sentence.length).trimStart() : noteBefore;
}

/** Výchozí poděkování pod položkami, které doplňuje aplikace. */
export const DEFAULT_NOTE_AFTER = { cs: "Děkujeme za spolupráci.", en: "Thank you for your business." } as const;

const COURT_CITIES: Record<string, string> = {
  "v praze": "Prague", "v brně": "Brno", "v ostravě": "Ostrava", "v plzni": "Pilsen", "v ústí nad labem": "Ústí nad Labem",
  "v hradci králové": "Hradec Králové", "v českých budějovicích": "České Budějovice",
};

/** Rejstříky ve znění, které skládá načtení z ARES (`src/lib/domain/ares.ts`). */
const REGISTERS_EN: Record<string, string> = {
  "obchodním rejstříku": "Commercial Register",
  "spolkovém rejstříku": "Register of Associations",
  "nadačním rejstříku": "Register of Foundations",
  "rejstříku obecně prospěšných společností": "Register of Public Benefit Companies",
  "rejstříku společenství vlastníků jednotek": "Register of Unit Owners' Associations",
  "rejstříku ústavů": "Register of Institutes",
  "veřejném rejstříku": "Public Register",
};

/**
 * Doplní anglické znění zápisu z nastavení firmy do snapshotu dokladu, který ho ještě nemá. Jen když
 * je české znění stejné: jde o překlad téhož zápisu, ne o změnu údajů vystaveného dokladu.
 */
export function withRegistryNoteEn<T extends { registryNote?: string; registryNoteEn?: string }>(
  supplier: T,
  company: { registryNote: string; registryNoteEn: string | null } | null | undefined,
): T {
  if (supplier.registryNoteEn?.trim() || !company?.registryNoteEn?.trim()) return supplier;
  if ((supplier.registryNote ?? "").trim() !== company.registryNote.trim()) return supplier;
  return { ...supplier, registryNoteEn: company.registryNoteEn };
}

/**
 * Zápis v rejstříku (§ 435 OZ) v patičce anglického dokladu. Překládají se jen ustálená znění
 * (obchodní rejstřík se soudem, oddílem a vložkou; znění z ARES; živnostenský rejstřík), jiný text
 * zůstává. Anglické znění z nastavení firmy má přednost.
 */
export function localizeRegistryNote(
  note: string | null | undefined,
  lang: DocumentLanguage,
  noteEn?: string | null,
): string {
  const text = (note ?? "").trim();
  if (lang === "cs") return text;
  if (noteEn?.trim()) return noteEn.trim();
  if (!text) return text;
  const ares = /^zapsáno v (.+), sp\. zn\. (.+)$/i.exec(text);
  const register = ares ? REGISTERS_EN[ares[1]!.toLowerCase()] : undefined;
  if (ares && register) return `Registered in the ${register}, File No. ${ares[2]}`;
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
