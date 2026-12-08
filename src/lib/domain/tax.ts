/**
 * Česká daňová a fakturační pravidla (ZDPH č. 235/2004 Sb., ZoÚ č. 563/1991 Sb.,
 * NOZ § 435, zákon č. 254/2004 Sb. o omezení plateb v hotovosti).
 *
 * Jediný zdroj pravdy pro:
 * - stav plátcovství firmy (`vat_payer | identified_person | non_vat_payer`),
 * - daňový režim dokladu (`vat_regime`) a řádkovou daňovou kategorii (`tax_category`),
 * - povinné zákonné texty a nadpisy dokladů (CZ/EN),
 * - mapování pro ISDOC 6.0.2 a Stormware POHODA XML,
 * - validaci dokladu před vystavením (`validateForIssue`).
 */

import {
  EU_COUNTRY_CODES,
  isCzechDic,
  isNonCzechEuVatId,
  isRealIsoDate,
  resolveCountryCode,
  validateDic,
} from "./czech";
import type { SalesDocType, VatMode } from "./money";

export type CompanyVatStatus = "vat_payer" | "identified_person" | "non_vat_payer";

export type VatRegime =
  | "domestic"
  | "domestic_rc_92a"
  | "eu_service_rc"
  | "eu_goods_exempt"
  | "export_goods_exempt"
  | "third_country_service"
  | "exempt_without_credit"
  | "non_vat";

export type LineTaxCategory =
  | "standard"
  | "exempt_books_71i"
  | "exempt_without_credit"
  | "domestic_rc_92a"
  | "eu_service_rc"
  | "eu_goods_exempt"
  | "export_goods_exempt"
  | "third_country_service"
  | "out_of_scope"
  | "non_vat";

/** Limit zjednodušeného daňového dokladu (§ 30 odst. 1 ZDPH): 10 000 Kč vč. DPH. */
export const SIMPLIFIED_TAX_DOC_LIMIT_MINOR = 1_000_000;

/** Denní limit plateb v hotovosti (§ 4 zákona č. 254/2004 Sb.): 270 000 Kč. */
export const CASH_PAYMENT_LIMIT_CZK_MINOR = 27_000_000;

/** Obratové limity pro povinnou registraci k DPH od 1. 1. 2025 (novela č. 461/2024 Sb., § 6 ZDPH). */
export const VAT_TURNOVER_THRESHOLDS_CZK_MINOR = {
  /** 2 000 000 Kč — plátce od 1. ledna následujícího kalendářního roku. */
  standard: 200_000_000,
  /** 2 536 500 Kč (100 000 EUR) — plátce hned následujícím dnem. */
  immediate: 253_650_000,
} as const;

export const COMPANY_VAT_STATUS_LABELS: Record<CompanyVatStatus, string> = {
  vat_payer: "Plátce DPH",
  identified_person: "Identifikovaná osoba (§ 6g–6i ZDPH)",
  non_vat_payer: "Neplátce DPH",
};

export const VAT_REGIME_LABELS: Record<VatRegime, { cs: string; en: string }> = {
  domestic: {
    cs: "Tuzemské zdanitelné plnění (standardní DPH)",
    en: "Domestic taxable supply (standard VAT)",
  },
  domestic_rc_92a: {
    cs: "Tuzemské přenesení daňové povinnosti (§ 92a–92g ZDPH)",
    en: "Domestic reverse charge (§ 92a–92g Czech VAT Act)",
  },
  eu_service_rc: {
    cs: "Poskytnutí služby do EU — přenesená daňová povinnost (§ 9 odst. 1)",
    en: "EU B2B service — Reverse charge (Art. 44 / § 9(1))",
  },
  eu_goods_exempt: {
    cs: "Dodání zboží do jiného členského státu EU — osvobozeno (§ 64)",
    en: "Intra-EU supply of goods — VAT exempt (§ 64 / Art. 138)",
  },
  export_goods_exempt: {
    cs: "Vývoz zboží mimo EU — osvobozeno (§ 66)",
    en: "Export of goods outside EU — VAT exempt (§ 66)",
  },
  third_country_service: {
    cs: "Poskytnutí služby mimo EU (§ 9 odst. 1)",
    en: "Service supplied outside EU (place of supply outside EU)",
  },
  exempt_without_credit: {
    cs: "Osvobozené plnění bez nároku na odpočet (§ 51 ZDPH)",
    en: "VAT exempt supply without right to deduct (§ 51)",
  },
  non_vat: {
    cs: "Bez DPH (neplátce / tuzemské plnění identifikované osoby)",
    en: "Without VAT (non-VAT payer)",
  },
};

export const LINE_TAX_CATEGORY_LABELS: Record<LineTaxCategory, string> = {
  standard: "Standardní sazba DPH (21 % / 12 %)",
  exempt_books_71i: "Knihy — osvobozeno s nárokem na odpočet (§ 71i, 0 %)",
  exempt_without_credit: "Osvobozeno bez nároku na odpočet (§ 51, 0 %)",
  domestic_rc_92a: "Tuzemské PDP (§ 92a–92g, 0 %)",
  eu_service_rc: "Služba do EU — PDP (§ 9 odst. 1, 0 %)",
  eu_goods_exempt: "Dodání zboží do EU (§ 64, 0 %)",
  export_goods_exempt: "Vývoz mimo EU (§ 66, 0 %)",
  third_country_service: "Služba mimo EU (§ 9 odst. 1, 0 %)",
  out_of_scope: "Mimo předmět DPH / přeúčtování (§ 36 odst. 11, 0 %)",
  non_vat: "Neplátce DPH",
};

/** Kódy předmětu plnění tuzemského PDP pro kontrolní hlášení (A.1 / B.1). */
export const PDP_SUBJECT_CODES = [
  { code: "1", label: "1 — Dodání zlata (§ 92b)" },
  { code: "1a", label: "1a — Dodání investičního zlata (§ 92b)" },
  { code: "3", label: "3 — Dodání nemovité věci (§ 92d)" },
  { code: "4", label: "4 — Stavební a montážní práce (§ 92e)" },
  { code: "5", label: "5 — Zboží z přílohy č. 5 (odpady, šrot, § 92c)" },
  { code: "11", label: "11 — Povolenky na emise skleníkových plynů (§ 92f)" },
  { code: "12", label: "12 — Obiloviny a technické plodiny (§ 92f)" },
  { code: "13", label: "13 — Kovy (§ 92f)" },
  { code: "14", label: "14 — Mobilní telefony (§ 92f)" },
  { code: "15", label: "15 — Integrované obvody (§ 92f)" },
  { code: "16", label: "16 — Přenosná zařízení pro automatizované zpracování dat (§ 92f)" },
  { code: "17", label: "17 — Videoherní konzole (§ 92f)" },
  { code: "18", label: "18 — Dodání elektřiny / plynu soustavami (§ 92f)" },
  { code: "19", label: "19 — Poskytnutí vymezených elektronických komunikací (§ 92f)" },
  { code: "20", label: "20 — Dodání nemovité věci po lhůtě (§ 92d)" },
  { code: "21", label: "21 — Poskytnutí pracovníků pro stavební práce (§ 92e)" },
] as const;

export function normalizeCompanyVatStatus(
  vatStatus?: string | null,
  vatPayer?: boolean,
): CompanyVatStatus {
  if (vatStatus === "vat_payer" || vatStatus === "identified_person" || vatStatus === "non_vat_payer") {
    return vatStatus;
  }
  return vatPayer ? "vat_payer" : "non_vat_payer";
}

export function deriveVatModeFromRegime(regime: VatRegime): VatMode {
  if (regime === "domestic") return "standard";
  if (regime === "domestic_rc_92a" || regime === "eu_service_rc") return "reverse_charge";
  return "non_vat";
}

export function deriveRegimeFromLegacyVatMode(
  vatMode?: string | null,
  vatStatus: CompanyVatStatus = "vat_payer",
  customerCountry?: string | null,
  customerDic?: string | null,
): VatRegime {
  if (vatStatus === "non_vat_payer") return "non_vat";
  if (vatMode === "non_vat") return "non_vat";
  if (vatMode === "reverse_charge") {
    const cc = resolveCountryCode(customerCountry, customerDic);
    if (cc !== "CZ" && EU_COUNTRY_CODES.has(cc)) return "eu_service_rc";
    return vatStatus === "identified_person" ? "eu_service_rc" : "domestic_rc_92a";
  }
  if (vatStatus === "identified_person") return "non_vat";
  return "domestic";
}

export function defaultLineTaxCategoryForRegime(
  regime: VatRegime,
  vatRate: number,
): LineTaxCategory {
  if (regime === "domestic") {
    // U 0 % v tuzemském režimu plátce nesmíme potichu dosadit osvobození — volající musí vybrat zákonný důvod.
    void vatRate;
    return "standard";
  }
  if (regime === "domestic_rc_92a") return "domestic_rc_92a";
  if (regime === "eu_service_rc") return "eu_service_rc";
  if (regime === "eu_goods_exempt") return "eu_goods_exempt";
  if (regime === "export_goods_exempt") return "export_goods_exempt";
  if (regime === "third_country_service") return "third_country_service";
  if (regime === "exempt_without_credit") return "exempt_without_credit";
  return "non_vat";
}

/** Zda má daný doklad a daňový stav charakter daňového dokladu dle ZDPH. */
export function isVatTaxDocument(
  docType: SalesDocType,
  vatStatus: CompanyVatStatus,
  vatRegime: VatRegime,
): boolean {
  if (docType === "proforma" || docType === "quote") return false;
  if (vatStatus === "non_vat_payer") return false;
  if (vatStatus === "identified_person") {
    // Identifikovaná osoba vystavuje daňový doklad pro přeshraniční služby do EU (§ 28 odst. 3 ZDPH).
    return vatRegime === "eu_service_rc";
  }
  return vatRegime !== "non_vat";
}

/** Zda se na dokladu má uvádět DUZP (zálohové faktury a nabídky nikdy DUZP nemají). */
export function shouldDisplayDuzp(
  docType: SalesDocType,
  vatStatus: CompanyVatStatus,
  vatRegime: VatRegime,
): boolean {
  if (docType === "proforma" || docType === "quote") return false;
  return isVatTaxDocument(docType, vatStatus, vatRegime);
}

/** Zda má dodavatel na dokladu uvádět své DIČ (plátce DPH vždy; IO při plnění do EU). */
export function shouldDisplaySupplierDic(
  vatStatus: CompanyVatStatus,
  vatRegime: VatRegime,
  supplierDic: string,
): boolean {
  if (!supplierDic.trim()) return false;
  if (vatStatus === "vat_payer") return true;
  if (vatStatus === "identified_person") {
    return vatRegime === "eu_service_rc" || vatRegime === "eu_goods_exempt";
  }
  return false;
}

/** Zákonný nadpis PDF dokladu — neplátce DPH NIKDY netiskne „DAŇOVÝ DOKLAD“. */
export function getDocumentPdfTitle(
  docType: SalesDocType,
  vatStatus: CompanyVatStatus,
  vatRegime: VatRegime,
  lang: "cs" | "en",
): string {
  const taxDoc = isVatTaxDocument(docType, vatStatus, vatRegime);
  if (docType === "invoice") {
    if (taxDoc) return lang === "en" ? "INVOICE — TAX DOCUMENT" : "FAKTURA — DAŇOVÝ DOKLAD";
    return lang === "en" ? "INVOICE" : "FAKTURA";
  }
  if (docType === "proforma") {
    return lang === "en"
      ? "PROFORMA INVOICE (NOT A TAX DOCUMENT)"
      : "ZÁLOHOVÁ FAKTURA (NENÍ DAŇOVÝ DOKLAD)";
  }
  if (docType === "tax_document") {
    return lang === "en"
      ? "TAX DOCUMENT FOR RECEIVED PAYMENT"
      : "DAŇOVÝ DOKLAD K PŘIJATÉ PLATBĚ";
  }
  if (docType === "credit_note") {
    if (taxDoc) {
      return lang === "en"
        ? "CORRECTIVE TAX DOCUMENT — CREDIT NOTE"
        : "OPRAVNÝ DAŇOVÝ DOKLAD — DOBROPIS";
    }
    return lang === "en" ? "CREDIT NOTE" : "DOBROPIS";
  }
  if (docType === "debit_note") {
    if (taxDoc) {
      return lang === "en"
        ? "CORRECTIVE TAX DOCUMENT — DEBIT NOTE"
        : "OPRAVNÝ DAŇOVÝ DOKLAD — VRUBOPIS";
    }
    return lang === "en" ? "DEBIT NOTE" : "VRUBOPIS";
  }
  if (docType === "quote") {
    return lang === "en" ? "PRICE QUOTE" : "CENOVÁ NABÍDKA";
  }
  if (docType === "sales_receipt") {
    if (taxDoc) {
      return lang === "en"
        ? "SALES RECEIPT — SIMPLIFIED TAX DOCUMENT"
        : "PRODEJKA — ZJEDNODUŠENÝ DAŇOVÝ DOKLAD";
    }
    return lang === "en" ? "SALES RECEIPT" : "PRODEJKA";
  }
  return lang === "en" ? "INVOICE" : "FAKTURA";
}

/** Povinné zákonné doložky dle § 29 odst. 2 ZDPH pro PDF i XML. */
export function getStatutoryVatClauses(
  vatStatus: CompanyVatStatus,
  vatRegime: VatRegime,
  lineCategories: readonly LineTaxCategory[],
  lang: "cs" | "en",
  pdpCode = "",
): string[] {
  const clauses: string[] = [];
  const cats = new Set(lineCategories);

  if (vatStatus === "non_vat_payer" || (vatStatus === "identified_person" && vatRegime === "non_vat")) {
    clauses.push(
      lang === "en"
        ? vatStatus === "identified_person"
          ? "Supplier is an identified person for VAT purposes (not a domestic VAT payer)."
          : "Supplier is not a VAT payer."
        : vatStatus === "identified_person"
          ? "Dodavatel je identifikovanou osobou k DPH (pro tuzemská plnění není plátcem DPH)."
          : "Dodavatel není plátcem DPH.",
    );
    return clauses;
  }

  if (vatRegime === "domestic_rc_92a" || cats.has("domestic_rc_92a")) {
    const codePart = pdpCode ? ` (kód předmětu plnění ${pdpCode})` : "";
    clauses.push(
      lang === "en"
        ? `Reverse charge — VAT to be accounted for by the customer (§ 92a Czech VAT Act)${pdpCode ? ` (code ${pdpCode})` : ""}.`
        : `Daň odvede zákazník — režim přenesení daňové povinnosti dle § 92a–92g zákona o DPH${codePart}.`,
    );
  }
  if (vatRegime === "eu_service_rc" || cats.has("eu_service_rc")) {
    clauses.push(
      lang === "en"
        ? "Reverse charge — VAT to be accounted for by the recipient (Article 44 & 196 of Directive 2006/112/EC; § 9(1) Czech VAT Act)."
        : "Daň odvede zákazník — přenesení daňové povinnosti při poskytnutí služby do jiného členského státu EU (§ 9 odst. 1 ZDPH; Reverse charge).",
    );
  }
  if (vatRegime === "eu_goods_exempt" || cats.has("eu_goods_exempt")) {
    clauses.push(
      lang === "en"
        ? "VAT exempt intra-Community supply of goods (§ 64 Czech VAT Act; Art. 138 Directive 2006/112/EC)."
        : "Osvobozeno od DPH — dodání zboží do jiného členského státu EU dle § 64 zákona o DPH.",
    );
  }
  if (vatRegime === "export_goods_exempt" || cats.has("export_goods_exempt")) {
    clauses.push(
      lang === "en"
        ? "VAT exempt export of goods outside the EU (§ 66 Czech VAT Act)."
        : "Osvobozeno od DPH — vývoz zboží mimo EU dle § 66 zákona o DPH.",
    );
  }
  if (vatRegime === "third_country_service" || cats.has("third_country_service")) {
    clauses.push(
      lang === "en"
        ? "Supply of services outside the EU — place of supply outside the EU (§ 9(1) Czech VAT Act)."
        : "Poskytnutí služby osobě usazené mimo EU — místo plnění mimo tuzemsko (§ 9 odst. 1 ZDPH).",
    );
  }
  if (cats.has("exempt_books_71i")) {
    clauses.push(
      lang === "en"
        ? "Supply of books exempt from VAT with the right to deduct (§ 71i Czech VAT Act)."
        : "Dodání knih osvobozené od DPH s nárokem na odpočet daně dle § 71i zákona o DPH.",
    );
  }
  if (vatRegime === "exempt_without_credit" || cats.has("exempt_without_credit")) {
    clauses.push(
      lang === "en"
        ? "VAT exempt supply without right to deduct (§ 51 Czech VAT Act)."
        : "Plnění osvobozené od DPH bez nároku na odpočet daně dle § 51 zákona o DPH.",
    );
  }
  if (cats.has("out_of_scope")) {
    clauses.push(
      lang === "en"
        ? "Item outside the scope of VAT (§ 36(11) Czech VAT Act)."
        : "Položka mimo předmět DPH (přeúčtování dle § 36 odst. 11 ZDPH).",
    );
  }

  return clauses;
}

/** Výchozí mapování členění DPH pro Stormware POHODA XML (standardní kódy POHODA). */
export function getPohodaClassificationVat(
  vatStatus: CompanyVatStatus,
  vatRegime: VatRegime,
): { ids: string; classificationVATType?: "inland" | "nonSubsume" } {
  if (vatStatus === "non_vat_payer" || vatRegime === "non_vat") {
    return { ids: "UN", classificationVATType: "nonSubsume" };
  }
  switch (vatRegime) {
    case "domestic":
      return { ids: "UD", classificationVATType: "inland" };
    case "domestic_rc_92a":
      return { ids: "UDpdp" };
    case "eu_service_rc":
      return { ids: "UDslEU" };
    case "eu_goods_exempt":
      return { ids: "UDdodEU" };
    case "export_goods_exempt":
      return { ids: "UDvyvoz" };
    case "third_country_service":
      return { ids: "UDsl3z" };
    case "exempt_without_credit":
      return { ids: "UDosv" };
    default:
      return { ids: "UD", classificationVATType: "inland" };
  }
}

export function getPohodaLineClassificationVat(
  vatStatus: CompanyVatStatus,
  taxCategory: LineTaxCategory,
): { ids: string; classificationVATType?: "inland" | "nonSubsume" } {
  if (vatStatus === "non_vat_payer" || taxCategory === "non_vat" || taxCategory === "out_of_scope") {
    return { ids: "UN", classificationVATType: "nonSubsume" };
  }
  switch (taxCategory) {
    case "domestic_rc_92a":
      return { ids: "UDpdp" };
    case "eu_service_rc":
      return { ids: "UDslEU" };
    case "eu_goods_exempt":
      return { ids: "UDdodEU" };
    case "export_goods_exempt":
      return { ids: "UDvyvoz" };
    case "third_country_service":
      return { ids: "UDsl3z" };
    case "exempt_without_credit":
    case "exempt_books_71i":
      return { ids: "UDosv" };
    default:
      return { ids: "UD", classificationVATType: "inland" };
  }
}

export interface IssueValidationInput {
  docType: SalesDocType;
  vatStatus: CompanyVatStatus;
  vatRegime: VatRegime;
  pdpCode?: string;
  issueDate: string;
  duzp: string;
  dueDate: string;
  paymentMethod: string;
  currency: string;
  exchangeRate: number;
  exchangeRateAmount: number;
  exchangeRateDate?: string | null;
  exchangeRateSource?: string | null;
  totalMinor: number;
  totalCzkMinor: number;
  supplier: {
    name: string;
    dic: string;
    ico: string;
    street?: string;
    city?: string;
    zip?: string;
    registryNote?: string;
  };
  customer: {
    name: string;
    dic: string;
    ico: string;
    street?: string;
    city?: string;
    zip?: string;
    country?: string;
  };
  originalDocumentNumber?: string;
  correctionReason?: string;
  closedThroughDuzp?: string | null;
  items: Array<{
    description: string;
    quantityMilli: number;
    unitPriceMinor: number;
    vatRate: number;
    taxCategory: LineTaxCategory;
  }>;
}

export interface IssueValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Komplexní validace dokladu před vystavením podle českých zákonů (ZDPH, ZoÚ, NOZ § 435,
 * zákon č. 254/2004 Sb.). Sdíleno napříč webem, akcemi, pravidelnými fakturami i MCP.
 */
export function validateForIssue(input: IssueValidationInput): IssueValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const currency = input.currency.trim().toUpperCase();
  const isTax = isVatTaxDocument(input.docType, input.vatStatus, input.vatRegime);

  // 1. Reálná kalendářní data
  if (!isRealIsoDate(input.issueDate)) {
    errors.push("Datum vystavení není platné kalendářní datum.");
  }
  if (shouldDisplayDuzp(input.docType, input.vatStatus, input.vatRegime) && !isRealIsoDate(input.duzp)) {
    errors.push("Datum uskutečnění zdanitelného plnění (DUZP) není platné kalendářní datum.");
  }
  if (input.docType !== "tax_document" && !isRealIsoDate(input.dueDate)) {
    errors.push("Datum splatnosti není platné kalendářní datum.");
  }
  if (
    input.docType !== "tax_document" &&
    isRealIsoDate(input.issueDate) &&
    isRealIsoDate(input.dueDate) &&
    input.dueDate < input.issueDate
  ) {
    errors.push("Datum splatnosti nesmí předcházet datu vystavení.");
  }

  // 2. Uzávěrka období (pro plátce dle DUZP, pro neplátce dle data vystavení; nabídky nezamyká)
  if (input.closedThroughDuzp && input.docType !== "quote") {
    const lockDate = isTax ? input.duzp : input.issueDate;
    if (isRealIsoDate(lockDate) && lockDate <= input.closedThroughDuzp) {
      errors.push(
        `Období do ${input.closedThroughDuzp} je účetně uzavřeno (uzávěrka). Doklad k datu ${lockDate} nelze vystavit.`,
      );
    }
  }

  // 3. Dodavatel, odběratel a položky (§ 29 a § 30a ZDPH, § 11 ZoÚ, NOZ § 435)
  if (!input.supplier.name.trim()) {
    errors.push("V nastavení firmy chybí obchodní firma nebo jméno dodavatele.");
  }
  if (
    input.docType !== "quote" &&
    !(input.supplier.street?.trim() || input.supplier.city?.trim())
  ) {
    errors.push(
      "V nastavení firmy chybí sídlo (ulice nebo obec) dodavatele (§ 29 odst. 1 písm. a) ZDPH / § 435 NOZ).",
    );
  }
  if (!input.customer.name.trim() && input.docType !== "sales_receipt") {
    errors.push("Vyplňte název odběratele.");
  }
  if (
    isTax &&
    input.docType !== "sales_receipt" &&
    !(input.customer.street?.trim() || input.customer.city?.trim())
  ) {
    errors.push(
      "Běžný daňový doklad musí dle § 29 odst. 1 písm. b) ZDPH obsahovat sídlo nebo adresu odběratele (ulici nebo obec).",
    );
  }
  if (input.items.length === 0) {
    errors.push("Doklad musí obsahovat alespoň jednu položku.");
  }

  // 4. Stav plátcovství dodavatele vs. daňový režim a typ dokladu
  if (input.vatStatus === "non_vat_payer") {
    if (input.vatRegime !== "non_vat") {
      errors.push("Neplátce DPH smí vystavovat doklady pouze v režimu bez DPH.");
    }
    if (input.docType === "tax_document") {
      errors.push("Neplátce DPH nemůže vystavit daňový doklad k přijaté platbě.");
    }
  } else if (input.vatStatus === "identified_person") {
    const allowedForIo: VatRegime[] = ["non_vat", "eu_service_rc", "third_country_service"];
    if (!allowedForIo.includes(input.vatRegime)) {
      errors.push(
        "Identifikovaná osoba smí vystavovat tuzemské doklady bez DPH nebo služby do EU/mimo EU v režimu přenesení daňové povinnosti.",
      );
    }
    if (input.docType === "tax_document" && input.vatRegime === "non_vat") {
      errors.push("Identifikovaná osoba nevystavuje tuzemský daňový doklad k přijaté platbě.");
    }
    if (input.vatRegime === "eu_service_rc" && !isCzechDic(input.supplier.dic)) {
      errors.push("Identifikovaná osoba musí při poskytnutí služby do EU uvést své platné české DIČ.");
    }
  } else {
    // vat_payer
    if (input.vatRegime === "non_vat") {
      errors.push(
        "Plátce DPH nemůže vystavit doklad v režimu neplátce („non_vat“). Zvolte „Osvobozené plnění (§ 51)“ nebo řádkovou kategorii „Mimo předmět DPH (§ 36 odst. 11)“.",
      );
    }
    if (isTax && !isCzechDic(input.supplier.dic)) {
      errors.push("Plátce DPH musí mít v nastavení firmy vyplněné platné české DIČ (např. CZ12345678).");
    }
  }

  // 5. Specifické kontroly přeshraničních a PDP režimů (hlavičkových i řádkových!)
  if (input.customer.dic.trim() && !validateDic(input.customer.dic)) {
    errors.push(`DIČ odběratele (${input.customer.dic}) nemá platný evropský formát.`);
  }
  const hasLocalRcLine = input.items.some((it) => it.taxCategory === "domestic_rc_92a");
  const hasEuLine = input.items.some(
    (it) => it.taxCategory === "eu_service_rc" || it.taxCategory === "eu_goods_exempt",
  );
  const hasCrossBorderOrRcLine = input.items.some(
    (it) =>
      it.taxCategory === "domestic_rc_92a" ||
      it.taxCategory === "eu_service_rc" ||
      it.taxCategory === "eu_goods_exempt" ||
      it.taxCategory === "export_goods_exempt" ||
      it.taxCategory === "third_country_service",
  );

  if (input.vatRegime === "domestic_rc_92a" || hasLocalRcLine) {
    if (input.vatStatus !== "vat_payer") {
      errors.push("Tuzemské přenesení daňové povinnosti (§ 92a) smí uplatnit pouze plátce DPH.");
    }
    if (!isCzechDic(input.customer.dic)) {
      errors.push("Tuzemské přenesení daňové povinnosti (§ 92a) vyžaduje platné české DIČ odběratele.");
    }
    if (!input.pdpCode?.trim()) {
      warnings.push("Pro kontrolní hlášení (oddíl A.1) doporučujeme vyplnit kód předmětu plnění PDP.");
    }
  }
  if (input.vatRegime === "eu_service_rc" || input.vatRegime === "eu_goods_exempt" || hasEuLine) {
    if (!isNonCzechEuVatId(input.customer.dic)) {
      errors.push(
        "Pro fakturaci do jiného členského státu EU (služby § 9 odst. 1 / zboží § 64) musí odběratel mít platné unijní VAT ID mimo ČR.",
      );
    }
    const custCountry = resolveCountryCode(input.customer.country, input.customer.dic);
    if (custCountry === "CZ" || !EU_COUNTRY_CODES.has(custCountry)) {
      errors.push("Země odběratele musí být jiný členský stát EU než Česká republika.");
    }
  }

  // 6. Kontrola řádkové sazby 0 % a kategorií v tuzemském režimu plátce
  if (input.vatStatus === "vat_payer" && input.vatRegime === "domestic" && input.docType !== "proforma" && input.docType !== "quote") {
    for (const [idx, it] of input.items.entries()) {
      if (it.taxCategory === "non_vat") {
        errors.push(`Položka #${idx + 1}: plátce DPH nemůže použít kategorii „non_vat“.`);
      }
      if (it.vatRate === 0 && it.taxCategory === "standard") {
        errors.push(
          `Položka #${idx + 1} („${it.description}“) má 0 % DPH bez zákonného důvodu. Zvolte sazbu 21 % / 12 %, nebo vyberte kategorii (např. knihy § 71i, osvobozeno § 51, PDP, mimo předmět DPH).`,
        );
      }
      if (it.vatRate !== 0 && it.vatRate !== 12 && it.vatRate !== 21) {
        errors.push(`Položka #${idx + 1}: neplatná česká sazba DPH (${it.vatRate} %).`);
      }
    }
  }

  // 7. Zjednodušený daňový doklad (§ 30 ZDPH): max 10 000 Kč vč. DPH, zákaz PDP/EU i na úrovni řádků
  if (input.docType === "sales_receipt" && input.vatStatus === "vat_payer") {
    if (input.vatRegime !== "domestic" || hasCrossBorderOrRcLine) {
      errors.push(
        "Zjednodušený daňový doklad (prodejku) nelze dle § 30 odst. 2 ZDPH vystavit v režimu PDP ani pro přeshraniční plnění.",
      );
    }
    if (Math.abs(input.totalCzkMinor) > SIMPLIFIED_TAX_DOC_LIMIT_MINOR) {
      errors.push(
        "Zjednodušený daňový doklad (prodejka) smí mít dle § 30 odst. 1 ZDPH celkovou částku nejvýše 10 000 Kč vč. DPH. Pro vyšší částku vystavte běžnou fakturu.",
      );
    }
  }

  // 8. Opravný daňový doklad (§ 42–45 ZDPH)
  if ((input.docType === "credit_note" || input.docType === "debit_note") && isTax) {
    if (!input.originalDocumentNumber?.trim()) {
      errors.push("Opravný daňový doklad musí dle § 45 odst. 1 ZDPH obsahovat číslo původního dokladu.");
    }
    if (!input.correctionReason?.trim()) {
      errors.push("Opravný daňový doklad musí dle § 45 odst. 1 písm. c) ZDPH obsahovat důvod opravy.");
    }
  }
  if (input.docType === "credit_note" && input.totalMinor > 0) {
    errors.push("Dobropis musí mít zápornou (nebo nulovou) celkovou částku. Pro navýšení ceny vystavte vrubopis.");
  }
  if (input.docType === "debit_note" && input.totalMinor < 0) {
    errors.push("Vrubopis musí mít kladnou celkovou částku. Pro snížení ceny vystavte dobropis.");
  }

  // 9. Cizí měna a ověřený kurz (§ 4 odst. 5 a § 29 odst. 1 písm. k) ZDPH)
  if (currency !== "CZK") {
    if (!Number.isFinite(input.exchangeRate) || input.exchangeRate <= 0 || !Number.isInteger(input.exchangeRateAmount) || input.exchangeRateAmount < 1) {
      errors.push(`Pro cizí měnu ${currency} chybí platný směnný kurz.`);
    }
    if (isTax && input.exchangeRateSource === "fallback") {
      errors.push(
        `Daňový doklad v měně ${currency} nelze vystavit se záložním kurzem. Načtěte kurz ČNB ke dni DUZP nebo zadejte ruční/pevný účetní kurz.`,
      );
    }
    if (isTax && !input.exchangeRateDate) {
      errors.push(`U daňového dokladu v měně ${currency} musí být uvedeno datum kurzu.`);
    }
  }

  // 10. Hotovostní limit (§ 4 zákona č. 254/2004 Sb. — 270 000 Kč/den)
  if (input.paymentMethod === "cash" && Math.abs(input.totalCzkMinor) > CASH_PAYMENT_LIMIT_CZK_MINOR) {
    if (input.docType === "sales_receipt") {
      errors.push(
        "Hotovostní úhrada přesahuje zákonný denní limit 270 000 Kč (§ 4 zákona č. 254/2004 Sb.). Použijte bezhotovostní platbu.",
      );
    } else {
      warnings.push(
        "Částka dokladu přesahuje zákonný limit 270 000 Kč pro platby v hotovosti (§ 4 zákona č. 254/2004 Sb.).",
      );
    }
  }

  // 11. NOZ § 435 — údaj o zápisu v obchodním / živnostenském rejstříku (nebo o nezapsání)
  if (input.docType !== "quote" && !input.supplier.registryNote?.trim()) {
    errors.push(
      "V nastavení firmy chybí údaj o zápisu v obchodním nebo živnostenském rejstříku (§ 435 občanského zákoníku).",
    );
  }

  return { ok: errors.length === 0, errors, warnings };
}
