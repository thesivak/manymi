/**
 * Členění DPH na položkách dokladů (číselník jako v iDokladu): 14 kódů pro prodej, 17 pro nákup.
 *
 * Členění je účetní údaj. Nikdy nemění sazbu, základ ani daň, ty určuje daňový režim dokladu
 * a kategorie řádku (`tax.ts`). `null` = neurčeno; `0U` / `0P` jsou naopak výslovné rozhodnutí
 * „bez vlivu na DPH“. Čistý modul bez databáze, používá ho editor, API, MCP i exporty.
 */
import { findCountryCode } from "./czech";
import type { CompanyVatStatus, LineTaxCategory, VatRegime } from "./tax";

export type VatClassificationDirection = "sale" | "purchase";

export interface VatClassificationCode {
  code: string;
  label: string;
  /** Režimy, u kterých se kód nabízí jako obvyklý. Ostatní použití jen upozorní. */
  regimes: readonly VatRegime[];
}

const ALL_REGIMES: readonly VatRegime[] = [
  "domestic",
  "domestic_rc_92a",
  "eu_service_rc",
  "eu_goods_exempt",
  "export_goods_exempt",
  "third_country_service",
  "exempt_without_credit",
  "non_vat",
];

export const SALES_VAT_CLASSIFICATIONS: readonly VatClassificationCode[] = [
  { code: "0U", label: "Doklady bez vlivu na DPH (na výstupu)", regimes: ALL_REGIMES },
  { code: "01-02", label: "Dodání zboží nebo poskytnutí služby s místem plnění v tuzemsku", regimes: ["domestic"] },
  { code: "01-02c", label: "Tuzemské plnění – cestovní služba", regimes: ["domestic"] },
  { code: "01-02p", label: "Tuzemské plnění – použité zboží", regimes: ["domestic"] },
  { code: "20", label: "Dodání zboží do jiného členského státu", regimes: ["eu_goods_exempt"] },
  { code: "21", label: "Poskytnutí služby osobě registrované k dani v jiném členském státě", regimes: ["eu_service_rc"] },
  { code: "22", label: "Vývoz zboží", regimes: ["export_goods_exempt"] },
  { code: "23", label: "Dodání nového dopravního prostředku neregistrované osobě v jiném členském státě", regimes: ["eu_goods_exempt"] },
  { code: "24", label: "Zasílání zboží do jiného členského státu", regimes: ["eu_goods_exempt"] },
  { code: "25", label: "Přenesení daňové povinnosti – dodavatel", regimes: ["domestic_rc_92a"] },
  { code: "26", label: "Ostatní uskutečněná plnění s nárokem na odpočet daně", regimes: ["domestic", "third_country_service"] },
  { code: "26z", label: "Zvláštní režim pro investiční zlato", regimes: ["domestic"] },
  { code: "31", label: "Třístranný obchod – dodání zboží prostřední osobou", regimes: ["eu_goods_exempt"] },
  { code: "50", label: "Plnění osvobozená od daně bez nároku na odpočet daně", regimes: ["domestic", "exempt_without_credit"] },
];

/** U dovozu a plnění ze třetích zemí nemá nákup vlastní režim, kódy se proto nabízejí i u ostatních. */
const IMPORT_REGIMES: readonly VatRegime[] = ["export_goods_exempt", "third_country_service", "non_vat", "domestic"];

export const PURCHASE_VAT_CLASSIFICATIONS: readonly VatClassificationCode[] = [
  { code: "0P", label: "Doklady bez vlivu na DPH (na vstupu)", regimes: ALL_REGIMES },
  { code: "03-04", label: "Pořízení zboží z jiného členského státu", regimes: ["eu_goods_exempt", "eu_service_rc"] },
  { code: "05-06", label: "Přijetí služby od osoby registrované k dani v jiném členském státě", regimes: ["eu_service_rc"] },
  { code: "07-08", label: "Dovoz zboží", regimes: IMPORT_REGIMES },
  { code: "09", label: "Pořízení nového dopravního prostředku", regimes: ["eu_goods_exempt", "eu_service_rc"] },
  { code: "10-11", label: "Přenesení daňové povinnosti – odběratel", regimes: ["domestic_rc_92a"] },
  { code: "12-13", label: "Ostatní plnění, u kterých přiznává daň příjemce", regimes: ALL_REGIMES },
  { code: "30", label: "Třístranný obchod – pořízení zboží prostřední osobou", regimes: ["eu_goods_exempt", "eu_service_rc"] },
  { code: "32", label: "Dovoz zboží osvobozený podle § 71g", regimes: IMPORT_REGIMES },
  { code: "40-41", label: "Přijatá plnění od plátců – v plné výši", regimes: ["domestic"] },
  { code: "40-41k", label: "Přijatá plnění od plátců – krácený odpočet", regimes: ["domestic"] },
  { code: "40-41m", label: "Přijatá plnění od plátců – majetek – v plné výši", regimes: ["domestic"] },
  { code: "40-41mk", label: "Přijatá plnění od plátců – majetek – krácený odpočet", regimes: ["domestic"] },
  { code: "42", label: "Dovoz, správcem daně je celní úřad – v plné výši", regimes: IMPORT_REGIMES },
  { code: "42k", label: "Dovoz, správcem daně je celní úřad – krácený odpočet", regimes: IMPORT_REGIMES },
  { code: "42m", label: "Dovoz, správcem daně je celní úřad – majetek – v plné výši", regimes: IMPORT_REGIMES },
  { code: "42mk", label: "Dovoz, správcem daně je celní úřad – majetek – krácený odpočet", regimes: IMPORT_REGIMES },
];

export const vatClassificationCodes = (direction: VatClassificationDirection) =>
  direction === "sale" ? SALES_VAT_CLASSIFICATIONS : PURCHASE_VAT_CLASSIFICATIONS;

export function findVatClassification(direction: VatClassificationDirection, code: string | null | undefined) {
  return vatClassificationCodes(direction).find((c) => c.code === code) ?? null;
}

/** Popis kódů pro schéma MCP nástrojů. */
export const describeVatClassifications = (direction: VatClassificationDirection) =>
  vatClassificationCodes(direction).map((c) => `${c.code} = ${c.label}`).join("; ");

/** Chyba neplatného kódu nebo kódu opačného směru, jinak null. */
export function validateVatClassification(direction: VatClassificationDirection, code: string | null | undefined): string | null {
  if (!code || findVatClassification(direction, code)) return null;
  const allowed = vatClassificationCodes(direction).map((c) => c.code).join(", ");
  return `Neplatné členění DPH „${code}“ pro ${direction === "sale" ? "prodej" : "nákup"}. Povolené kódy: ${allowed}.`;
}

/** Neplátce členění nemá: pole se skrývá a neukládá. */
export const usesVatClassification = (vatStatus: CompanyVatStatus): boolean => vatStatus !== "non_vat_payer";

export interface SalesClassificationContext {
  vatStatus: CompanyVatStatus;
  vatRegime: VatRegime;
  taxCategory?: string | null;
  vatRate: number;
}

/**
 * Návrh členění prodeje. Null, když ho z dokladu nelze určit bez účetní: knihy, služby mimo EU
 * (kód 26 závisí na nároku na odpočet) nebo nula bez důvodu.
 */
export function defaultSalesVatClassification(ctx: SalesClassificationContext): string | null {
  if (!usesVatClassification(ctx.vatStatus)) return null;
  const category = (ctx.taxCategory || "standard") as LineTaxCategory;
  const source = category === "standard" ? ctx.vatRegime : category;
  switch (source) {
    case "domestic":
      return ctx.vatStatus === "vat_payer" && ctx.vatRate > 0 ? "01-02" : null;
    case "domestic_rc_92a":
      return "25";
    case "eu_service_rc":
      return "21";
    case "eu_goods_exempt":
      return "20";
    case "export_goods_exempt":
      return "22";
    case "exempt_without_credit":
      return "50";
    case "out_of_scope":
      return "0U";
    default:
      return null;
  }
}

export interface PurchaseClassificationContext {
  vatStatus: CompanyVatStatus;
  vatRegime: VatRegime;
  vatRate: number;
  supplierCountry?: string | null;
  supplierDic?: string | null;
}

/**
 * Návrh členění nákupu. Tuzemský nákup předpokládá plný nárok na odpočet, krácení a majetek volí
 * účetní. Dovoz a plnění ze třetích zemí se neodhaduje. Webový formulář ukládá přenesení vždy jako
 * tuzemské, u zahraničního dodavatele nebo dodavatele bez země i DIČ se proto neodvozuje nic.
 */
export function defaultPurchaseVatClassification(ctx: PurchaseClassificationContext): string | null {
  if (!usesVatClassification(ctx.vatStatus)) return null;
  const domesticSupplier = findCountryCode(ctx.supplierCountry, ctx.supplierDic) === "CZ";
  switch (ctx.vatRegime) {
    case "domestic":
      return ctx.vatStatus === "vat_payer" && ctx.vatRate > 0 && domesticSupplier ? "40-41" : null;
    case "domestic_rc_92a":
      return ctx.vatStatus === "vat_payer" && domesticSupplier ? "10-11" : null;
    case "eu_service_rc":
      return "05-06";
    case "eu_goods_exempt":
      return "03-04";
    default:
      return null;
  }
}

/**
 * Ruční volba k převzetí do kopie, šablony nebo navazujícího dokladu: kód shodný s návrhem se
 * nepřenáší, aby se na novém dokladu po změně režimu určil znovu.
 */
export function manualSalesVatClassification(
  code: string | null | undefined,
  ctx: SalesClassificationContext,
): string | null {
  return code && code !== defaultSalesVatClassification(ctx) ? code : null;
}

/** Upozornění pro účetní: chybějící nebo neobvyklé členění. Doklad kvůli němu nejde odmítnout. */
export function vatClassificationWarnings(
  direction: VatClassificationDirection,
  vatStatus: CompanyVatStatus,
  vatRegime: VatRegime,
  items: Array<{ description: string; vatClassification: string | null }>,
): string[] {
  if (!usesVatClassification(vatStatus) || vatRegime === "non_vat") return [];
  const names = (list: typeof items) => list.map((it) => `„${it.description}“`).join(", ");
  const missing = items.filter((it) => !it.vatClassification);
  const unusual = items.filter((it) => {
    const found = findVatClassification(direction, it.vatClassification);
    return found && !found.regimes.includes(vatRegime);
  });
  return [
    ...(missing.length > 0 ? [`Členění DPH není určené u položek: ${names(missing)}. Doplňte ho podle účetní.`] : []),
    ...(unusual.length > 0 ? [`Členění DPH neodpovídá daňovému režimu dokladu u položek: ${names(unusual)}. Zkontrolujte ho.`] : []),
  ];
}

export interface PohodaVatClass {
  ids: string;
  classificationVATType?: "inland" | "nonSubsume";
}

/**
 * Zkratky členění v POHODĚ. Zkratka patří konkrétní účetní agendě, proto se předvyplňují jen běžné
 * a firma si je v Nastavení doplní nebo změní. Kód bez zkratky se do XML nezapíše.
 */
export const DEFAULT_POHODA_VAT_IDS: Readonly<Record<string, string>> = {
  "0U": "UN",
  "01-02": "UD",
  "20": "UDdodEU",
  "21": "UDslEU",
  "22": "UDvyvoz",
  "25": "UDpdp",
  "50": "UDosv",
  "0P": "PN",
  "40-41": "PD",
};

export type PohodaVatMap = Record<string, string>;

export const MAX_POHODA_IDS_LENGTH = 20;

/** Uložené zkratky firmy; neznámé kódy a prázdné hodnoty se vynechají. */
export function parsePohodaVatMap(json: string | null | undefined): PohodaVatMap {
  try {
    const raw = JSON.parse(json || "{}") as Record<string, unknown>;
    return Object.fromEntries(
      [...SALES_VAT_CLASSIFICATIONS, ...PURCHASE_VAT_CLASSIFICATIONS].flatMap(({ code }) => {
        const value = raw[code];
        return typeof value === "string" && value.trim() ? [[code, value.trim()]] : [];
      }),
    );
  } catch {
    return {};
  }
}

export function pohodaVatClassFor(code: string | null | undefined, map: PohodaVatMap = {}): PohodaVatClass | null {
  if (!code) return null;
  const ids = map[code] ?? DEFAULT_POHODA_VAT_IDS[code];
  if (!ids) return null;
  if (code === "0U" || code === "0P") return { ids, classificationVATType: "nonSubsume" };
  return code === "01-02" && ids === "UD" ? { ids, classificationVATType: "inland" } : { ids };
}
