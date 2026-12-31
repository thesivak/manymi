import path from "node:path";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { storedAmountsBreakdown, type StoredHeaderAmounts } from "@/lib/domain/stored-amounts";
import {
  DEFAULT_NOTE_AFTER,
  formatDocumentDate,
  formatDocumentMoney,
  formatDocumentQuantity,
  localizeRegistryNote,
  localizeUnit,
} from "@/lib/domain/document-language";
import { buildEpcSepaQr, buildSpayd, formatIban } from "@/lib/domain/czech";
import {
  calculateInvoiceTotals,
  convertMinorToCzk,
  roundMinor,
  type AdvanceDeductionInput,
  type PriceType,
  type SalesDocType,
  type StoredVatBreakdownSnapshot,
  type VatMode,
} from "@/lib/domain/money";
import {
  deriveRegimeFromLegacyVatMode,
  getDocumentPdfTitle,
  getStatutoryVatClauses,
  isVatTaxDocument,
  normalizeCompanyVatStatus,
  shouldDisplayDuzp,
  shouldDisplaySupplierDic,
  type CompanyVatStatus,
  type LineTaxCategory,
  type VatRegime,
} from "@/lib/domain/tax";

export interface PartySnapshot {
  name: string;
  ico: string;
  dic: string;
  vatPayer: boolean;
  vatStatus?: CompanyVatStatus;
  street: string;
  city: string;
  zip: string;
  country?: string;
  email?: string;
  phone?: string;
  registryNote?: string;
  /** Anglické znění zápisu v rejstříku pro anglické doklady. */
  registryNoteEn?: string;
}

export interface BankSnapshot {
  label?: string;
  accountNumber: string;
  iban: string;
  swift: string;
}

export interface InvoicePdfItem {
  description: string;
  quantityMilli: number;
  unit: string;
  unitPriceMinor: number;
  priceType?: PriceType;
  vatRate: number;
  taxCategory?: LineTaxCategory;
  subtotalMinor?: number;
  vatMinor?: number;
  totalMinor?: number;
}

export interface InvoicePdfData {
  number: string;
  status?: string; // draft | issued | cancelled
  quoteStatus?: string; // open | converted | ...
  paidMinor?: number;
  docType?: SalesDocType;
  printLanguage?: "cs" | "en";
  priceType?: PriceType;
  proformaDeductionMinor?: number;
  advanceDeductions?: AdvanceDeductionInput[];
  storedBreakdown?: StoredVatBreakdownSnapshot | null;
  /**
   * Uložené částky dokladu bez zmrazeného rozpisu (import, koncept). Liší-li se od výpočtu z položek,
   * vytisknou se uložené, stejně jako v seznamu, QR a MCP; vyžaduje uložené částky i u položek.
   */
  storedAmounts?: StoredHeaderAmounts | null;
  issueDate: string;
  duzp: string;
  dueDate: string;
  paymentMethod: string;
  variableSymbol: string;
  constantSymbol: string;
  specificSymbol?: string;
  orderNumber?: string;
  discountPercent?: number;
  currency: string;
  exchangeRate?: string | number;
  exchangeRateAmount?: number;
  exchangeRateDate?: string | null;
  exchangeRateSource?: string | null;
  exchangeRateMilli?: number;
  vatMode: VatMode;
  vatRegime?: VatRegime;
  pdpCode?: string;
  vatClause?: string;
  originalDocumentNumber?: string;
  originalDuzp?: string | null;
  correctionReason?: string;
  roundToWhole: boolean;
  showQr: boolean;
  spaydString: string;
  noteBefore: string;
  /** Věta o vyúčtování zálohy; tiskne se nad úvodním textem uživatele. */
  settlementNote?: string | null;
  noteAfter: string;
  supplier: PartySnapshot;
  customer: PartySnapshot;
  bank: BankSnapshot;
  items: InvoicePdfItem[];
  /** Logo dodavatele (PNG/JPEG) do hlavičky; bez něj se vypíše název firmy. */
  logo?: { data: Buffer } | null;
}

/** Rámeček, do kterého se logo vejde se zachováním poměru stran (body PDF). */
const LOGO_MAX_W = 170;
const LOGO_MAX_H = 48;

interface PdfKitImage {
  width: number;
  height: number;
  orientation?: number;
}

const PAYMENT_METHOD_LABEL: Record<"cs" | "en", Record<string, string>> = {
  cs: {
    bank_transfer: "Bankovní převod",
    cash: "Hotově",
    card: "Platební kartou",
  },
  en: {
    bank_transfer: "Bank transfer",
    cash: "Cash",
    card: "Card",
  },
};

const PDF_LABELS = {
  cs: {
    supplier: "DODAVATEL",
    supplierFallback: "Dodavatel",
    customer: "ODBĚRATEL",
    ico: "IČO",
    dic: "DIČ",
    nonVat: "Neplátce DPH",
    identifiedPerson: "Identifikovaná osoba",
    issueDate: "Datum vystavení",
    duzp: "DUZP",
    paymentReceiptDate: "Datum přijetí platby (DUZP)",
    dueDate: "Datum splatnosti",
    refundDueDate: "Splatnost vrácení",
    orderNumber: "Objednávka",
    paymentMethod: "Forma úhrady",
    account: "Číslo účtu",
    iban: "IBAN",
    vs: "Variabilní symbol",
    ks: "Konstantní symbol",
    ss: "Specifický symbol",
    item: "Položka",
    qty: "Množství",
    unitPriceNet: "Cena / MJ bez DPH",
    unitPrice: "Cena / MJ",
    vat: "DPH",
    exclVat: "Bez DPH",
    total: "Celkem",
    qrPayment: "QR Platba",
    sepaQr: "SEPA QR (EUR)",
    rate: "Sazba",
    base: "Základ",
    discount: "Sleva na doklad",
    subtotalBeforeDiscount: "Mezisoučet před slevou",
    advanceDeduction: "Odpočet zaplacené zálohy",
    alreadyTaxedAdvance: "Zdaněná záloha",
    vatDifference: "Rozdíl k zdanění (§ 37a ZDPH)",
    breakdownUnavailable:
      "Rozpis podle sazeb DPH nelze z uložených částek dokladu spolehlivě určit, uvedeny jsou jen celkové částky.",
    czkVatRecap: "Rekapitulace DPH v Kč (§ 29 odst. 1 písm. k) ZDPH)",
    exchangeRateCnb: "Kurz ČNB",
    exchangeRateGeneric: "Směnný kurz",
    rounding: "Zaokrouhlení",
    totalDue: "Celkem k úhradě",
    invoiceTotal: "Celkem s DPH",
    creditedPaid: "Již uhrazeno",
    remainingDue: "Zbývá uhradit",
    totalPaidReceipt: "Celkem uhrazeno",
    totalRefund: "Celkem k vrácení",
    alreadyPaid: "Uhrazeno — neplaťte",
    endCustomer: "Koncový zákazník",
    quoteTotal: "Celkem",
    originalDoc: "Původní doklad č.",
    originalDuzp: "Původní DUZP",
    correctionReason: "Důvod opravy",
    continuation: "pokračování",
    page: "Strana",
    watermarkDraft: "KONCEPT",
    watermarkCancelled: "STORNOVÁNO",
    issuedBy: "Vystaveno v aplikaci Manymi",
  },
  en: {
    supplier: "SUPPLIER",
    supplierFallback: "Supplier",
    customer: "CUSTOMER",
    ico: "Company ID",
    dic: "VAT ID",
    nonVat: "Non-VAT payer",
    identifiedPerson: "Identified person for VAT",
    issueDate: "Issue date",
    duzp: "Tax point date",
    paymentReceiptDate: "Payment receipt date (Tax point)",
    dueDate: "Due date",
    refundDueDate: "Refund due date",
    orderNumber: "Order ref.",
    paymentMethod: "Payment method",
    account: "Account number",
    iban: "IBAN",
    vs: "Variable symbol",
    ks: "Constant symbol",
    ss: "Specific symbol",
    item: "Item",
    qty: "Quantity",
    unitPriceNet: "Unit price excl. VAT",
    unitPrice: "Unit price",
    vat: "VAT",
    exclVat: "Excl. VAT",
    total: "Total",
    qrPayment: "QR Payment",
    sepaQr: "SEPA QR (EUR)",
    rate: "Rate",
    base: "Base",
    discount: "Document discount",
    subtotalBeforeDiscount: "Subtotal before discount",
    advanceDeduction: "Advance payment deduction",
    alreadyTaxedAdvance: "Taxed advance",
    vatDifference: "Taxable difference (§ 37a)",
    breakdownUnavailable:
      "The breakdown by VAT rate cannot be reliably determined from the stored amounts; only totals are shown.",
    czkVatRecap: "VAT Summary in CZK (§ 29(1)(k) Czech VAT Act)",
    exchangeRateCnb: "CNB exchange rate",
    exchangeRateGeneric: "Exchange rate",
    rounding: "Rounding",
    totalDue: "Total due",
    invoiceTotal: "Invoice total",
    creditedPaid: "Already paid",
    remainingDue: "Remaining due",
    totalPaidReceipt: "Total paid",
    totalRefund: "Total to refund",
    alreadyPaid: "Paid — do not pay",
    endCustomer: "End customer",
    quoteTotal: "Total",
    originalDoc: "Original document No.",
    originalDuzp: "Original tax point",
    correctionReason: "Reason for correction",
    continuation: "continued",
    page: "Page",
    watermarkDraft: "DRAFT",
    watermarkCancelled: "CANCELLED",
    issuedBy: "Issued with Manymi",
  },
};

const COUNTRY_EN_MAP: Record<string, string> = {
  "česká republika": "Czech Republic",
  "česko": "Czech Republic",
  "německo": "Germany",
  "slovensko": "Slovakia",
  "rakousko": "Austria",
  "polsko": "Poland",
  "francie": "France",
  "itálie": "Italy",
  "španělsko": "Spain",
  "nizozemsko": "Netherlands",
  "belgie": "Belgium",
  "bulharsko": "Bulgaria",
  "kypr": "Cyprus",
  "estonsko": "Estonia",
  "řecko": "Greece",
  "chorvatsko": "Croatia",
  "litva": "Lithuania",
  "lucembursko": "Luxembourg",
  "lotyšsko": "Latvia",
  "malta": "Malta",
  "rumunsko": "Romania",
  "slovinsko": "Slovenia",
  "švýcarsko": "Switzerland",
  "velká británie": "United Kingdom",
  "spojené království": "United Kingdom",
  "spojené státy": "United States",
  "maďarsko": "Hungary",
  "švédsko": "Sweden",
  "dánsko": "Denmark",
  "finsko": "Finland",
  "irsko": "Ireland",
  "portugalsko": "Portugal",
};

/**
 * Řádky patičky vlevo od čísla strany. Vejde-li se vše, jeden řádek; jinak zápis v rejstříku zvlášť
 * (zalomený po slovech, delší slovo po znacích) a kontakty pod ním, aby se e-mail ani telefon
 * nedělily. Víc než `MAX_FOOTER_LINES` řádků se na stránku nevejde, zbytek nahradí „…“.
 */
export function layoutFooter(registry: string, contacts: string[], fits: (text: string) => boolean): string[] {
  const sep = "   ·   ";
  const all = [registry, ...contacts].filter(Boolean).join(sep);
  if (!all) return [];
  if (fits(all)) return [all];
  /** Nejdelší začátek textu, který se s příponou vejde (aspoň jeden znak). */
  const prefix = (text: string, suffix = "") => {
    const chars = [...text];
    const fitsFirst = (n: number) => fits(chars.slice(0, n).join("").trimEnd() + suffix);
    // Měření šířky je drahé a roste s délkou textu: horní mez se hledá zdvojováním, pak půlením.
    let low = 1;
    let high = 2;
    while (high <= chars.length && fitsFirst(high)) {
      low = high;
      high *= 2;
    }
    high = Math.min(high, chars.length + 1);
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (fitsFirst(mid)) low = mid;
      else high = mid;
    }
    return chars.slice(0, low).join("");
  };
  const shorten = (text: string) => (fits(text) ? text : `${prefix(text, "…").trimEnd()}…`);

  const joined = contacts.join(sep);
  const contactLines = !joined ? [] : fits(joined) ? [joined] : contacts.map(shorten);
  const maxRegistry = MAX_FOOTER_LINES - contactLines.length;
  const lines: string[] = [];
  for (const word of registry.split(/\s+/).filter(Boolean)) {
    // Řádek navíc stačí k poznání, že se text nevejde; zbytek už se neměří.
    if (lines.length > maxRegistry) break;
    const last = lines.at(-1);
    if (last !== undefined && fits(`${last} ${word}`)) {
      lines[lines.length - 1] = `${last} ${word}`;
      continue;
    }
    for (let rest = word; rest && lines.length <= maxRegistry; ) {
      const part = prefix(rest);
      lines.push(part);
      rest = rest.slice(part.length);
    }
  }
  if (lines.length > maxRegistry) {
    lines.length = maxRegistry;
    const last = lines[maxRegistry - 1]!;
    lines[maxRegistry - 1] = `${prefix(last, "…").trimEnd()}…`;
  }
  return [...lines, ...contactLines];
}
const MAX_FOOTER_LINES = 4;

let otherCountries: Map<string, string> | null = null;

/** Ostatní státy (česky → anglicky) podle CLDR; ruční mapa výše má přednost. */
function otherCountriesEn(): Map<string, string> {
  if (otherCountries) return otherCountries;
  const cs = new Intl.DisplayNames("cs", { type: "region", fallback: "none" });
  const en = new Intl.DisplayNames("en", { type: "region", fallback: "none" });
  const map = new Map<string, string>();
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const a of letters) {
    for (const b of letters) {
      const from = cs.of(a + b);
      const to = en.of(a + b);
      if (from && to) map.set(from.toLowerCase(), to);
    }
  }
  return (otherCountries = map);
}

function localizeCountryForPdf(country: string | undefined, lang: "cs" | "en"): string {
  const clean = (country ?? "").trim();
  if (!clean) return "";
  if (lang === "cs") return clean;
  const key = clean.toLowerCase();
  return COUNTRY_EN_MAP[key] ?? otherCountriesEn().get(key) ?? clean;
}

const INK = "#0B1220";
const TEXT2 = "#4B5563";
const MUTED = "#6B7280";
const LINE = "#E5E7EB";
const LINE_STRONG = "#D1D5DB";
const WATERMARK_DRAFT = "#E5E7EB";
const WATERMARK_CANCELLED = "#FECACA";

export async function generateInvoicePdfBuffer(data: InvoicePdfData): Promise<Buffer> {
  const fontsDir = path.resolve(process.cwd(), "src/assets/fonts");
  const interRegular = path.join(fontsDir, "Inter-400.ttf");
  const interSemi = path.join(fontsDir, "Inter-600.ttf");
  const interBold = path.join(fontsDir, "Inter-700.ttf");
  const archivoBold = path.join(fontsDir, "Archivo-800.ttf");

  const lang = data.printLanguage === "en" ? "en" : "cs";
  const t = PDF_LABELS[lang];
  // Koncept bez čísla má pracovní označení KONCEPT-…; na anglickém tisku je DRAFT-….
  const displayNumber = lang === "en" ? data.number.replace(/^KONCEPT-/i, "DRAFT-") : data.number;
  const docType: SalesDocType = data.docType ?? "invoice";
  const currency = (data.currency || "CZK").trim().toUpperCase();
  const vatStatus = normalizeCompanyVatStatus(data.supplier.vatStatus, data.supplier.vatPayer);
  const vatRegime: VatRegime =
    data.vatRegime ??
    deriveRegimeFromLegacyVatMode(data.vatMode, vatStatus, data.customer.country, data.customer.dic);

  const rawAmount = data.exchangeRateAmount && data.exchangeRateAmount > 0 ? data.exchangeRateAmount : 1;
  const parsedRate =
    data.exchangeRate !== undefined &&
    data.exchangeRate !== null &&
    String(data.exchangeRate).trim() !== ""
      ? Number(String(data.exchangeRate).replace(",", "."))
      : NaN;
  const isExplicitFx =
    data.exchangeRateSource === "manual" ||
    data.exchangeRateSource === "fixed" ||
    data.exchangeRateSource === "inherited";
  const hasExplicitForeignRate =
    Number.isFinite(parsedRate) &&
    parsedRate > 0 &&
    !(currency !== "CZK" && parsedRate === 1 && rawAmount === 1 && !isExplicitFx);
  const exchangeRateStr = hasExplicitForeignRate
    ? String(data.exchangeRate).trim().replace(",", ".")
    : data.exchangeRateMilli && data.exchangeRateMilli > 0 && data.exchangeRateMilli !== 1000 && currency !== "CZK"
      ? (data.exchangeRateMilli / 1000).toFixed(3)
      : currency === "CZK"
        ? "1"
        : "0";
  const exchangeRateAmount = hasExplicitForeignRate ? rawAmount : 1;

  const computedTotals = calculateInvoiceTotals({
    items: data.items,
    vatMode: data.vatMode,
    vatRegime,
    roundToWhole: data.roundToWhole,
    discountPercent: data.discountPercent ?? 0,
    priceType: data.priceType ?? "without_vat",
    proformaDeductionMinor: data.proformaDeductionMinor ?? 0,
    advanceDeductions: data.advanceDeductions,
    duzp: data.duzp || data.issueDate,
    currency,
    exchangeRate: exchangeRateStr,
    exchangeRateAmount,
    exchangeRateMilli: data.exchangeRateMilli,
  });

  // Uložený doklad vykreslíme přímo ze zmrazeného rozpisu DPH (nulový rozpor s DB/XML), bez něj
  // z uložených částek; jinak (rozepsaný doklad) z výpočtu.
  const frozen =
    data.storedBreakdown && data.storedBreakdown.vatBreakdown.length > 0
      ? data.storedBreakdown
      : null;
  const fromAmounts =
    !frozen && data.storedAmounts
      ? storedAmountsBreakdown({
          stored: data.storedAmounts,
          lines: data.items.map((it) => ({
            vatRate: it.vatRate,
            subtotalMinor: it.subtotalMinor ?? 0,
            vatMinor: it.vatMinor ?? 0,
            totalMinor: it.totalMinor ?? 0,
          })),
          totals: computedTotals,
          vatMode: data.vatMode,
          advanceDeductions: data.advanceDeductions,
          duzp: data.duzp || data.issueDate,
          currency,
          rateNumeric: Number(exchangeRateStr) || 0,
          rateAmount: exchangeRateAmount,
        })
      : null;
  const stored = frozen ?? fromAmounts?.breakdown ?? null;
  // Uložené částky, ze kterých nejde určit rozpis podle sazeb: tisknou se jen součty z hlavičky.
  const headerOnly = fromAmounts && !fromAmounts.breakdown ? data.storedAmounts! : null;
  const vatBreakdown = headerOnly ? [] : stored ? stored.vatBreakdown : computedTotals.vatBreakdown;
  const rawSubtotalMinor = stored ? stored.rawSubtotalMinor : computedTotals.rawSubtotalMinor;
  const discountMinor = stored ? stored.discountMinor : computedTotals.discountMinor;
  const proformaDeductionMinor = stored
    ? stored.proformaDeductionMinor
    : computedTotals.proformaDeductionMinor;
  const roundingMinor = (headerOnly ?? stored ?? computedTotals).roundingMinor;
  const totalMinor = (headerOnly ?? stored ?? computedTotals).totalMinor;
  const money = (minor: number, alwaysDecimals = false) =>
    formatDocumentMoney(minor, lang, { currency, alwaysDecimals });
  const czk = (minor: number) => formatDocumentMoney(minor, lang, { currency: "CZK", alwaysDecimals: true });
  const date = (iso: string) => formatDocumentDate(iso, lang);

  const isSettledProforma = docType === "proforma" && data.quoteStatus === "converted";
  const creditedPaidMinor =
    data.status !== "cancelled" &&
    data.status !== "draft" &&
    !isSettledProforma &&
    docType !== "tax_document" &&
    docType !== "sales_receipt" &&
    docType !== "quote" &&
    docType !== "credit_note" &&
    totalMinor > 0 &&
    typeof data.paidMinor === "number" &&
    data.paidMinor > 0
      ? Math.min(totalMinor, data.paidMinor)
      : 0;
  const remainingDueMinor = Math.max(0, totalMinor - creditedPaidMinor);

  // QR kód vždy sestavujeme z aktuálního zbývajícího nedoplatku (pokud známe IBAN), aby po
  // částečné úhradě i po případném zrušení platby vždy souhlasil s vypsanou částkou k úhradě.
  const effectiveQrPayload = (() => {
    if (remainingDueMinor <= 0) return "";
    if (data.bank.iban) {
      const compactIban = data.bank.iban.replace(/\s+/g, "").toUpperCase();
      const msg = `${data.number}`;
      if (currency === "EUR") {
        return buildEpcSepaQr({
          iban: compactIban,
          bic: data.bank.swift || "",
          beneficiaryName: data.supplier.name,
          amountMinor: remainingDueMinor,
          currency: "EUR",
          remittanceText: msg,
        });
      }
      return buildSpayd({
        iban: compactIban,
        bic: data.bank.swift || "",
        amountMinor: remainingDueMinor,
        currency,
        dueDate: data.dueDate,
        variableSymbol: data.variableSymbol,
        constantSymbol: data.constantSymbol,
        specificSymbol: data.specificSymbol,
        message: msg,
      });
    }
    return data.spaydString;
  })();

  const canShowQr =
    data.showQr &&
    Boolean(effectiveQrPayload) &&
    data.status !== "cancelled" &&
    data.status !== "draft" &&
    !isSettledProforma &&
    data.paymentMethod === "bank_transfer" &&
    docType !== "quote" &&
    docType !== "credit_note" &&
    docType !== "tax_document" &&
    docType !== "sales_receipt" &&
    remainingDueMinor > 0;

  let qrPng: Buffer | null = null;
  if (canShowQr) {
    qrPng = await QRCode.toBuffer(effectiveQrPayload, {
      errorCorrectionLevel: "M",
      margin: 0,
      width: 220,
      color: { dark: INK, light: "#FFFFFF" },
    });
  }
  const isSepaQr = Boolean(effectiveQrPayload && effectiveQrPayload.startsWith("BCD\n"));

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 44, bottom: 68, left: 44, right: 44 },
      bufferPages: true,
      lang: lang === "en" ? "en-GB" : "cs-CZ",
      info: {
        Title: `${getDocumentPdfTitle(docType, vatStatus, vatRegime, lang)} ${displayNumber}`,
        Author: data.supplier.name || "Manymi",
        Creator: "Manymi",
      },
    });

    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.registerFont("Inter", interRegular);
    doc.registerFont("Inter-Semi", interSemi);
    doc.registerFont("Inter-Bold", interBold);
    doc.registerFont("Archivo", archivoBold);

    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const left = 44;
    const right = pageW - 44;
    const contentW = right - left;
    const contentBottom = pageH - 76;

    const drawWatermark = () => {
      if (data.status !== "draft" && data.status !== "cancelled") return;
      const text =
        data.status === "cancelled" ? t.watermarkCancelled : t.watermarkDraft;
      doc.save();
      doc.translate(pageW / 2, pageH / 2);
      doc.rotate(-32);
      doc
        .font("Archivo")
        .fontSize(52)
        .fillColor(data.status === "cancelled" ? WATERMARK_CANCELLED : WATERMARK_DRAFT)
        .fillOpacity(0.45)
        .text(text, -300, -26, { width: 600, align: "center", lineBreak: false });
      doc.restore();
      doc.fillOpacity(1);
    };

    drawWatermark();

    // 1. Header: Supplier brand left, Document title + number right
    let y = 44;
    let brandBottomY: number | null = null;
    if (data.logo?.data?.length) {
      try {
        // `openImage` je veřejné API PDFKitu, jen chybí v @types/pdfkit.
        const img = (doc as unknown as { openImage(src: Buffer): PdfKitImage }).openImage(
          data.logo.data,
        );
        // JPEG s EXIF orientací 5–8 PDFKit otočí, takže se prohodí šířka a výška.
        const rotated = (img.orientation ?? 1) > 4;
        const natW = rotated ? img.height : img.width;
        const natH = rotated ? img.width : img.height;
        const scale = Math.min(LOGO_MAX_W / natW, LOGO_MAX_H / natH);
        const w = natW * scale;
        const h = natH * scale;
        doc.image(img as unknown as Buffer, left, y, { width: w, height: h });
        brandBottomY = y + h;
      } catch {
        // Poškozený obrázek nesmí shodit PDF — vypíše se název firmy.
        brandBottomY = null;
      }
    }
    if (brandBottomY === null) {
      doc
        .font("Archivo")
        .fontSize(15)
        .fillColor(INK)
        .text(data.supplier.name || t.supplierFallback, left, y, { width: contentW * 0.5 });
      brandBottomY = doc.y;
    }

    const docLabel = getDocumentPdfTitle(docType, vatStatus, vatRegime, lang);
    doc
      .font("Inter-Semi")
      .fontSize(8)
      .fillColor(MUTED)
      .text(docLabel, left + contentW * 0.48, y, {
        width: contentW * 0.52,
        align: "right",
      });

    doc
      .font("Archivo")
      .fontSize(20)
      .fillColor(INK)
      .text(displayNumber, left + contentW * 0.48, y + 12, {
        width: contentW * 0.52,
        align: "right",
      });

    y = Math.max(brandBottomY + 10, 84);
    doc.strokeColor(INK).lineWidth(1.5).moveTo(left, y).lineTo(right, y).stroke();
    y += 14;

    // 2. Supplier | Customer columns
    const colGap = 24;
    const colW = (contentW - colGap) / 2;
    const rightColX = left + colW + colGap;

    const renderParty = (
      title: string,
      party: PartySnapshot,
      isSupplier: boolean,
      x: number,
      startY: number,
    ) => {
      let cy = startY;
      doc.font("Inter-Semi").fontSize(7.5).fillColor(MUTED).text(title.toUpperCase(), x, cy);
      cy += 11;
      const displayPartyName =
        party.name?.trim() || (!isSupplier && docType === "sales_receipt" ? t.endCustomer : "—");
      doc
        .font("Inter-Bold")
        .fontSize(10.5)
        .fillColor(INK)
        .text(displayPartyName, x, cy, { width: colW });
      cy = doc.y + 3;

      const localizedCountry = localizeCountryForPdf(party.country, lang);
      const isDomesticCz =
        !party.country ||
        party.country === "Česká republika" ||
        party.country === "Česko" ||
        party.country === "Czech Republic";
      const addrLines = [
        party.street,
        [party.zip, party.city].filter(Boolean).join(" "),
        !isDomesticCz ? localizedCountry : "",
      ].filter(Boolean);

      if (addrLines.length > 0) {
        doc
          .font("Inter")
          .fontSize(8.8)
          .fillColor(TEXT2)
          .text(addrLines.join("\n"), x, cy, { width: colW, lineGap: 1.5 });
        cy = doc.y + 4;
      }

      const idLines: string[] = [];
      if (party.ico) idLines.push(`${t.ico}: ${party.ico}`);
      if (isSupplier) {
        if (shouldDisplaySupplierDic(vatStatus, vatRegime, party.dic)) {
          idLines.push(`${t.dic}: ${party.dic}`);
        }
        if (vatStatus === "non_vat_payer") {
          idLines.push(t.nonVat);
        } else if (vatStatus === "identified_person") {
          idLines.push(t.identifiedPerson);
        }
      } else {
        // Odběratel: DIČ zobrazit VŽDY, když je vyplněno (včetně EU VAT ID bez ohledu na tuzemský příznak vatPayer!).
        if (party.dic && party.dic.trim()) {
          idLines.push(`${t.dic}: ${party.dic.trim()}`);
        } else if (!party.vatPayer && party.ico && isDomesticCz) {
          idLines.push(t.nonVat);
        }
      }

      if (idLines.length > 0) {
        doc
          .font("Inter")
          .fontSize(8.3)
          .fillColor(MUTED)
          .text(idLines.join("   ·   "), x, cy, { width: colW });
        cy = doc.y;
      }

      return cy;
    };

    const yLeft = renderParty(t.supplier, data.supplier, true, left, y);
    const yRight = renderParty(t.customer, data.customer, false, rightColX, y);
    y = Math.max(yLeft, yRight) + 14;

    // 3. Dates band
    doc.strokeColor(LINE).lineWidth(0.75).moveTo(left, y).lineTo(right, y).stroke();
    y += 8;

    const showDuzp = shouldDisplayDuzp(docType, vatStatus, vatRegime);
    const metaCells: Array<{ label: string; value: string; bold?: boolean }> = [
      { label: t.issueDate, value: date(data.issueDate) },
      ...(showDuzp
        ? [
            {
              label: docType === "tax_document" ? t.paymentReceiptDate : t.duzp,
              value: date(data.duzp),
            },
          ]
        : []),
      ...(docType !== "tax_document" && docType !== "sales_receipt"
        ? [
            {
              label: docType === "credit_note" ? t.refundDueDate : t.dueDate,
              value: date(data.dueDate),
              bold: true,
            },
          ]
        : []),
      {
        label: t.paymentMethod,
        value: PAYMENT_METHOD_LABEL[lang][data.paymentMethod] ?? data.paymentMethod,
      },
      ...(data.orderNumber?.trim()
        ? [{ label: t.orderNumber, value: data.orderNumber.trim() }]
        : []),
    ];

    const metaW = contentW / metaCells.length;
    metaCells.forEach((cell, i) => {
      const cx = left + i * metaW;
      doc.font("Inter").fontSize(7.3).fillColor(MUTED).text(cell.label, cx, y, { width: metaW - 6 });
      doc
        .font(cell.bold ? "Inter-Bold" : "Inter-Semi")
        .fontSize(9)
        .fillColor(INK)
        .text(cell.value, cx, y + 10, { width: metaW - 6 });
    });

    y += 30;

    // 4. Payment band (jen pro bankovní převod a ne pro tax_document / quote / storno / vyúčtovanou zálohu)
    const showBankBand =
      data.paymentMethod === "bank_transfer" &&
      data.status !== "cancelled" &&
      !isSettledProforma &&
      docType !== "tax_document" &&
      docType !== "quote";
    if (showBankBand) {
      doc.strokeColor(LINE).lineWidth(0.75).moveTo(left, y).lineTo(right, y).stroke();
      y += 8;

      const hasSs = Boolean(data.specificSymbol);
      const payCells: Array<{ label: string; value: string; bold?: boolean; frac: number }> = [
        { label: t.account, value: data.bank.accountNumber || "—", bold: true, frac: hasSs ? 0.23 : 0.25 },
        {
          label: t.iban,
          value: data.bank.iban ? formatIban(data.bank.iban) : "—",
          frac: hasSs ? 0.31 : 0.41,
        },
        { label: t.vs, value: data.variableSymbol || "—", bold: true, frac: hasSs ? 0.16 : 0.18 },
        { label: t.ks, value: data.constantSymbol || "—", frac: hasSs ? 0.15 : 0.16 },
        ...(hasSs
          ? [{ label: t.ss, value: data.specificSymbol!, frac: 0.15 }]
          : []),
      ];
      let px = left;
      let maxBandH = 22;
      for (const cell of payCells) {
        const w = contentW * cell.frac;
        doc.font("Inter").fontSize(7.2).fillColor(MUTED);
        const labelH = doc.heightOfString(cell.label, { width: w - 6 });
        doc.text(cell.label, px, y, { width: w - 6 });
        const valY = y + Math.max(10, Math.ceil(labelH) + 2);
        doc
          .font(cell.bold ? "Inter-Bold" : "Inter-Semi")
          .fontSize(8.8)
          .fillColor(INK)
          .text(cell.value, px, valY, { width: w - 6 });
        maxBandH = Math.max(maxBandH, valY - y + 13);
        px += w;
      }
      y += maxBandH + 6;
    } else if (isSettledProforma) {
      doc.strokeColor(LINE).lineWidth(0.75).moveTo(left, y).lineTo(right, y).stroke();
      y += 8;
      doc
        .font("Inter-Bold")
        .fontSize(8.8)
        .fillColor(INK)
        .text(
          lang === "en"
            ? "Proforma invoice settled by final invoice — do not pay."
            : "Zálohová faktura byla vyúčtována konečnou fakturou — neplaťte.",
          left,
          y,
          { width: contentW },
        );
      y += 18;
    } else if (docType === "tax_document") {
      doc.strokeColor(LINE).lineWidth(0.75).moveTo(left, y).lineTo(right, y).stroke();
      y += 8;
      doc
        .font("Inter-Bold")
        .fontSize(8.8)
        .fillColor(INK)
        .text(t.alreadyPaid, left, y, { width: contentW });
      y += 18;
    }

    doc.strokeColor(INK).lineWidth(1).moveTo(left, y).lineTo(right, y).stroke();
    y += 11;

    // 5. Opravný doklad — povinné údaje dle § 45 ZDPH
    if (
      (docType === "credit_note" || docType === "debit_note") &&
      (data.originalDocumentNumber || data.correctionReason)
    ) {
      const refParts: string[] = [];
      if (data.originalDocumentNumber) {
        refParts.push(`${t.originalDoc}: ${data.originalDocumentNumber}`);
      }
      if (data.originalDuzp) {
        refParts.push(`${t.originalDuzp}: ${date(data.originalDuzp)}`);
      }
      const reasonLine = data.correctionReason
        ? `${t.correctionReason}: ${data.correctionReason}`
        : "";
      const boxText = [refParts.join("   ·   "), reasonLine].filter(Boolean).join("\n");
      const boxH = doc.heightOfString(boxText, { width: contentW - 18 }) + 12;
      doc.rect(left, y, contentW, boxH).strokeColor(LINE_STRONG).lineWidth(0.75).stroke();
      doc
        .font("Inter-Semi")
        .fontSize(8.5)
        .fillColor(INK)
        .text(boxText, left + 9, y + 6, { width: contentW - 18 });
      y += boxH + 10;
    }

    const intro = [data.settlementNote, data.noteBefore].filter((v) => v?.trim()).join("\n");
    if (intro) {
      doc
        .font("Inter")
        .fontSize(8.6)
        .fillColor(TEXT2)
        .text(intro, left, y, { width: contentW });
      y = doc.y + 10;
    }

    // 6. Items table with proper multi-page pagination
    const showVatCol =
      vatStatus === "vat_payer" && (vatRegime === "domestic" || data.vatMode === "standard");
    const cols = showVatCol
      ? {
          desc: { x: left, w: contentW * 0.42 },
          qty: { x: left + contentW * 0.42, w: contentW * 0.13 },
          unit: { x: left + contentW * 0.55, w: contentW * 0.17 },
          vat: { x: left + contentW * 0.72, w: contentW * 0.1 },
          total: { x: left + contentW * 0.82, w: contentW * 0.18 },
        }
      : {
          desc: { x: left, w: contentW * 0.5 },
          qty: { x: left + contentW * 0.5, w: contentW * 0.14 },
          unit: { x: left + contentW * 0.64, w: contentW * 0.18 },
          vat: null,
          total: { x: left + contentW * 0.82, w: contentW * 0.18 },
        };

    const drawTableHeader = () => {
      doc.font("Inter-Semi").fontSize(7.8).fillColor(MUTED);
      doc.text(t.item, cols.desc.x, y, { width: cols.desc.w });
      doc.text(t.qty, cols.qty.x, y, { width: cols.qty.w, align: "right" });
      doc.text(showVatCol ? t.unitPriceNet : t.unitPrice, cols.unit.x, y, {
        width: cols.unit.w,
        align: "right",
      });
      if (cols.vat) {
        doc.text(t.vat, cols.vat.x, y, { width: cols.vat.w, align: "right" });
      }
      doc.text(showVatCol ? t.exclVat : t.total, cols.total.x, y, {
        width: cols.total.w,
        align: "right",
      });
      y += 13;
      doc.strokeColor(INK).lineWidth(1).moveTo(left, y).lineTo(right, y).stroke();
      y += 7;
    };

    const startNextPage = (withTableHeader: boolean) => {
      doc.addPage();
      drawWatermark();
      y = 44;
      doc
        .font("Inter-Semi")
        .fontSize(8)
        .fillColor(MUTED)
        .text(`${docLabel}  ${displayNumber}  (${t.continuation})`, left, y, {
          width: contentW,
          align: "right",
        });
      y += 15;
      doc.strokeColor(LINE).lineWidth(0.75).moveTo(left, y).lineTo(right, y).stroke();
      y += 10;
      if (withTableHeader) drawTableHeader();
    };

    drawTableHeader();

    data.items.forEach((item, idx) => {
      const calc = computedTotals.items[idx];
      const desc = item.description || "—";
      const lineNet =
        fromAmounts?.lineNets[idx] ??
        (frozen && typeof item.subtotalMinor === "number" ? item.subtotalMinor : calc.subtotalMinor);
      // § 29 odst. 1 písm. j) ZDPH: jednotková cena bez daně!
      const effectiveMode = item.priceType ?? data.priceType ?? "without_vat";
      const displayUnitPrice =
        showVatCol && effectiveMode === "with_vat" && calc.effectiveVatRate > 0
          ? roundMinor((item.unitPriceMinor * 100) / (100 + calc.effectiveVatRate))
          : item.unitPriceMinor;

      doc.font("Inter").fontSize(9);
      const descHeight = doc.heightOfString(desc, { width: cols.desc.w - 8 });
      const rowHeight = Math.max(descHeight, 13) + 13;

      if (y + rowHeight > contentBottom) {
        startNextPage(true);
      }

      const startY = y;
      doc.font("Inter").fontSize(9).fillColor(INK);
      doc.text(desc, cols.desc.x, startY, { width: cols.desc.w - 8 });
      const rowBottom = Math.max(doc.y, startY + 12);

      doc.text(`${formatDocumentQuantity(item.quantityMilli, lang)} ${localizeUnit(item.unit, item.quantityMilli, lang)}`, cols.qty.x, startY, {
        width: cols.qty.w,
        align: "right",
        lineBreak: false,
      });
      doc.text(money(displayUnitPrice), cols.unit.x, startY, {
        width: cols.unit.w,
        align: "right",
        lineBreak: false,
      });
      if (cols.vat) {
        doc.text(`${calc.effectiveVatRate} %`, cols.vat.x, startY, {
          width: cols.vat.w,
          align: "right",
          lineBreak: false,
        });
      }
      doc.font("Inter-Semi").text(money(lineNet), cols.total.x, startY, {
        width: cols.total.w,
        align: "right",
        lineBreak: false,
      });

      y = rowBottom + 6;
      doc.strokeColor(LINE).lineWidth(0.6).moveTo(left, y).lineTo(right, y).stroke();
      y += 6;
    });

    // Statutory VAT clauses (§ 29 odst. 2, § 92a, § 9(1), § 64, § 66, § 71i, § 51)
    const clauseText =
      data.vatClause?.trim() ||
      getStatutoryVatClauses(
        vatStatus,
        vatRegime,
        computedTotals.items.map((i) => i.taxCategory),
        lang,
        data.pdpCode ?? "",
      ).join(" ");

    if (clauseText) {
      doc.font("Inter-Semi").fontSize(8.3);
      const clauseH = doc.heightOfString(clauseText, { width: contentW }) + 10;
      if (y + clauseH > contentBottom) startNextPage(false);
      y += 4;
      doc.fillColor(INK).text(clauseText, left, y, { width: contentW });
      y = doc.y + 8;
    }

    // 7. Bottom split: QR left, VAT summary + advances + CZK recap + Total right
    const hasTaxedAdvances = vatBreakdown.some(
      (b) => b.alreadyClaimedBaseMinor !== 0 || b.alreadyClaimedVatMinor !== 0,
    );
    const isForeignTaxDoc = currency !== "CZK" && isVatTaxDocument(docType, vatStatus, vatRegime);

    // Odhadem spočítat výšku souhrnného bloku, aby se neroztrhl přes stránku
    const estRightH =
      (discountMinor !== 0 ? 32 : 0) +
      (showVatCol ? 24 + (headerOnly ? 46 : vatBreakdown.length * 14) : 0) +
      (hasTaxedAdvances
        ? 28 + vatBreakdown.reduce((h, b) => h + (b.alreadyClaimedTotalMinor !== 0 ? 32 : 16), 0)
        : 0) +
      (proformaDeductionMinor > 0 ? 18 : 0) +
      (roundingMinor !== 0 ? 16 : 0) +
      (creditedPaidMinor > 0 ? 28 : 0) +
      44 +
      (isForeignTaxDoc ? 48 + vatBreakdown.length * 14 : 0);
    const estBlockH = Math.max(estRightH, qrPng ? 132 : 60);

    if (y + estBlockH > contentBottom) {
      startNextPage(false);
    }

    y += 8;
    const summaryStartY = y;

    if (qrPng) {
      const qrSize = 86;
      doc
        .rect(left, summaryStartY, qrSize + 12, qrSize + 24)
        .strokeColor(LINE_STRONG)
        .lineWidth(0.75)
        .stroke();
      doc.image(qrPng, left + 6, summaryStartY + 6, { width: qrSize, height: qrSize });
      doc
        .font("Inter-Semi")
        .fontSize(7.5)
        .fillColor(INK)
        .text(isSepaQr ? t.sepaQr : t.qrPayment, left + 6, summaryStartY + qrSize + 10, {
          width: qrSize,
          align: "center",
          lineBreak: false,
        });
      if (data.bank.swift) {
        doc
          .font("Inter")
          .fontSize(7.5)
          .fillColor(MUTED)
          .text(`SWIFT: ${data.bank.swift}`, left, summaryStartY + qrSize + 30, {
            lineBreak: false,
          });
      }
    }

    const sumX = left + contentW * 0.38;
    const sumW = contentW * 0.62;
    let sy = summaryStartY;

    // Sleva na doklad (§ 29 odst. 1 písm. j) ZDPH)
    if ((data.discountPercent ?? 0) > 0 && discountMinor !== 0) {
      doc.font("Inter").fontSize(8.3).fillColor(MUTED);
      doc.text(t.subtotalBeforeDiscount, sumX, sy, { width: sumW * 0.62 });
      doc.text(money(rawSubtotalMinor), sumX + sumW * 0.62, sy, {
        width: sumW * 0.38,
        align: "right",
      });
      sy += 13;
      doc.text(`${t.discount} (${data.discountPercent} %)`, sumX, sy, { width: sumW * 0.62 });
      doc.text(money(-discountMinor), sumX + sumW * 0.62, sy, {
        width: sumW * 0.38,
        align: "right",
      });
      sy += 15;
    }

    // Rozpis podle sazeb nelze z uložených částek určit: jen součty hlavičky a výslovné upozornění.
    if (showVatCol && headerOnly) {
      for (const [label, minor] of [
        [t.exclVat, headerOnly.subtotalMinor],
        [t.vat, headerOnly.vatTotalMinor],
      ] as const) {
        doc.font("Inter").fontSize(8.3).fillColor(TEXT2);
        doc.text(label, sumX, sy, { width: sumW * 0.55 });
        doc.text(money(minor), sumX + sumW * 0.55, sy, { width: sumW * 0.45, align: "right" });
        sy += 13;
      }
      doc.font("Inter-Semi").fontSize(7.5).fillColor(INK).text(t.breakdownUnavailable, sumX, sy, { width: sumW });
      sy = doc.y + 6;
    }

    // Rekapitulace DPH v měně dokladu
    if (showVatCol && !headerOnly) {
      const colLabelW = sumW * 0.31;
      const colBaseX = sumX + colLabelW;
      const colBaseW = sumW * 0.24;
      const colVatX = colBaseX + colBaseW;
      const colVatW = sumW * 0.21;
      const colTotX = colVatX + colVatW;
      const colTotW = sumW - colLabelW - colBaseW - colVatW;

      doc.font("Inter-Semi").fontSize(7.5).fillColor(MUTED);
      doc.text(t.rate, sumX, sy, { width: colLabelW });
      doc.text(t.base, colBaseX, sy, { width: colBaseW, align: "right" });
      doc.text(t.vat, colVatX, sy, { width: colVatW, align: "right" });
      doc.text(t.total, colTotX, sy, { width: colTotW, align: "right" });
      sy += 12;
      doc.strokeColor(LINE).lineWidth(0.75).moveTo(sumX, sy).lineTo(right, sy).stroke();
      sy += 5;

      for (const bucket of vatBreakdown) {
        doc.font("Inter").fontSize(8.3).fillColor(TEXT2);
        doc.text(`${bucket.rate} %`, sumX, sy, { width: colLabelW });
        doc.text(money(bucket.baseMinor), colBaseX, sy, {
          width: colBaseW,
          align: "right",
        });
        doc.text(money(bucket.vatMinor), colVatX, sy, {
          width: colVatW,
          align: "right",
        });
        doc.text(money(bucket.totalMinor), colTotX, sy, {
          width: colTotW,
          align: "right",
        });
        sy += 13;
      }

      // § 37a ZDPH: odpočet zdaněných záloh a rozdíl k zdanění
      if (hasTaxedAdvances) {
        sy += 4;
        doc.font("Inter-Semi").fontSize(7.5).fillColor(MUTED).text(t.vatDifference, sumX, sy, { width: sumW });
        sy += 12;
        for (const bucket of vatBreakdown) {
          if (
            bucket.alreadyClaimedTotalMinor === 0 &&
            bucket.differenceBaseMinor === 0 &&
            bucket.differenceVatMinor === 0
          ) {
            continue;
          }
          if (bucket.alreadyClaimedTotalMinor !== 0) {
            const advLabel = `${bucket.rate} % ${t.alreadyTaxedAdvance}`;
            doc.font("Inter").fontSize(7.5).fillColor(MUTED);
            const advLabelH = doc.heightOfString(advLabel, { width: colLabelW - 4 });
            doc.text(advLabel, sumX, sy, { width: colLabelW - 4 });
            doc.text(money(-bucket.alreadyClaimedBaseMinor), colBaseX, sy, {
              width: colBaseW,
              align: "right",
            });
            doc.text(money(-bucket.alreadyClaimedVatMinor), colVatX, sy, {
              width: colVatW,
              align: "right",
            });
            doc.text(money(-bucket.alreadyClaimedTotalMinor), colTotX, sy, {
              width: colTotW,
              align: "right",
            });
            sy += Math.max(13, Math.ceil(advLabelH) + 3);
          }

          doc.font("Inter-Semi").fontSize(8.1).fillColor(INK);
          doc.text(`${bucket.rate} %`, sumX, sy, { width: colLabelW });
          doc.text(money(bucket.differenceBaseMinor), colBaseX, sy, {
            width: colBaseW,
            align: "right",
          });
          doc.text(money(bucket.differenceVatMinor), colVatX, sy, {
            width: colVatW,
            align: "right",
          });
          doc.text(money(bucket.differenceTotalMinor), colTotX, sy, {
            width: colTotW,
            align: "right",
          });
          sy += 14;
        }
      }
    }

    // Odpočet zaplacené zálohy z celkové částky k úhradě
    if (proformaDeductionMinor > 0) {
      sy += 2;
      doc.font("Inter-Semi").fontSize(8.3).fillColor(TEXT2);
      doc.text(t.advanceDeduction, sumX, sy, { width: sumW * 0.62 });
      doc.text(money(-proformaDeductionMinor), sumX + sumW * 0.62, sy, {
        width: sumW * 0.38,
        align: "right",
      });
      sy += 14;
    }

    if (roundingMinor !== 0) {
      doc.font("Inter").fontSize(8.3).fillColor(MUTED);
      doc.text(t.rounding, sumX, sy, { width: sumW * 0.55 });
      doc.text(money(roundingMinor, true), sumX + sumW * 0.55, sy, {
        width: sumW * 0.45,
        align: "right",
      });
      sy += 14;
    }

    if (creditedPaidMinor > 0) {
      doc.font("Inter-Semi").fontSize(8.3).fillColor(TEXT2);
      doc.text(t.invoiceTotal, sumX, sy, { width: sumW * 0.62 });
      doc.text(money(totalMinor), sumX + sumW * 0.62, sy, {
        width: sumW * 0.38,
        align: "right",
      });
      sy += 13;
      doc.text(t.creditedPaid, sumX, sy, { width: sumW * 0.62 });
      doc.text(money(-creditedPaidMinor), sumX + sumW * 0.62, sy, {
        width: sumW * 0.38,
        align: "right",
      });
      sy += 15;
    }

    sy += 4;
    doc.strokeColor(INK).lineWidth(1.5).moveTo(sumX, sy).lineTo(right, sy).stroke();
    sy += 9;

    const totalLabel =
      creditedPaidMinor > 0
        ? remainingDueMinor === 0
          ? t.alreadyPaid
          : t.remainingDue
        : docType === "tax_document"
          ? t.alreadyPaid
          : docType === "sales_receipt"
            ? t.totalPaidReceipt
            : docType === "credit_note"
              ? t.totalRefund
              : docType === "quote"
                ? t.quoteTotal
                : t.totalDue;

    const displayedFinalMinor = creditedPaidMinor > 0 ? remainingDueMinor : totalMinor;
    doc.font("Inter-Semi").fontSize(8.8).fillColor(MUTED).text(totalLabel, sumX, sy + 5);
    doc
      .font("Archivo")
      .fontSize(19)
      .fillColor(INK)
      .text(money(displayedFinalMinor), sumX, sy, {
        width: sumW,
        align: "right",
      });

    sy += 28;

    // § 29 odst. 1 písm. k) ZDPH: povinný přepočet DPH do Kč u cizoměnových daňových dokladů!
    if (isForeignTaxDoc) {
      sy += 6;
      doc.strokeColor(LINE).lineWidth(0.75).moveTo(sumX, sy).lineTo(right, sy).stroke();
      sy += 6;
      doc.font("Inter-Semi").fontSize(7.5).fillColor(INK).text(t.czkVatRecap, sumX, sy, {
        width: sumW,
      });
      sy += 11;
      const rateDatePart = data.exchangeRateDate ? ` (${date(data.exchangeRateDate)})` : "";
      const rateLabel =
        !data.exchangeRateSource || data.exchangeRateSource === "cnb"
          ? t.exchangeRateCnb
          : t.exchangeRateGeneric;
      doc
        .font("Inter")
        .fontSize(7.5)
        .fillColor(MUTED)
        .text(
          `${rateLabel}: ${exchangeRateAmount} ${currency} = ${exchangeRateStr} ${lang === "en" ? "CZK" : "Kč"}${rateDatePart}`,
          sumX,
          sy,
          { width: sumW },
        );
      sy += 12;

      // Hlavička sloupců CZK rekapitulace
      doc.font("Inter-Semi").fontSize(7.3).fillColor(MUTED);
      doc.text(t.rate, sumX, sy, { width: sumW * 0.22 });
      doc.text(`${t.base} (CZK)`, sumX + sumW * 0.22, sy, { width: sumW * 0.39, align: "right" });
      doc.text(`${t.vat} (CZK)`, sumX + sumW * 0.61, sy, { width: sumW * 0.39, align: "right" });
      sy += 11;

      for (const bucket of vatBreakdown) {
        doc.font("Inter").fontSize(8).fillColor(TEXT2);
        doc.text(`${bucket.rate} %`, sumX, sy, { width: sumW * 0.22 });
        doc.text(czk(bucket.differenceBaseCzkMinor), sumX + sumW * 0.22, sy, {
          width: sumW * 0.39,
          align: "right",
        });
        doc.text(czk(bucket.differenceVatCzkMinor), sumX + sumW * 0.61, sy, {
          width: sumW * 0.39,
          align: "right",
        });
        sy += 12;
      }
      const headerCzk = (minor: number) =>
        convertMinorToCzk(minor, currency, Number(exchangeRateStr) || 0, exchangeRateAmount);
      const czkDiffBaseTotal = headerOnly
        ? headerCzk(headerOnly.subtotalMinor)
        : vatBreakdown.reduce((a, b) => a + b.differenceBaseCzkMinor, 0);
      const czkDiffVatTotal = headerOnly
        ? headerCzk(headerOnly.vatTotalMinor)
        : vatBreakdown.reduce((a, b) => a + b.differenceVatCzkMinor, 0);
      doc.font("Inter-Semi").fontSize(8.2).fillColor(INK);
      doc.text(`${t.total} (CZK)`, sumX, sy, { width: sumW * 0.22 });
      doc.text(czk(czkDiffBaseTotal), sumX + sumW * 0.22, sy, {
        width: sumW * 0.39,
        align: "right",
      });
      doc.text(czk(czkDiffVatTotal), sumX + sumW * 0.61, sy, {
        width: sumW * 0.39,
        align: "right",
      });
      sy += 14;
    }

    y = Math.max(sy + 10, qrPng ? summaryStartY + 126 : sy + 10);

    // 8. Note after with left editorial ink bar
    const effectiveNoteAfter =
      lang === "en" && data.noteAfter.trim() === DEFAULT_NOTE_AFTER.cs ? DEFAULT_NOTE_AFTER.en : data.noteAfter;
    if (effectiveNoteAfter) {
      doc.font("Inter").fontSize(8.8);
      const noteH = doc.heightOfString(effectiveNoteAfter, { width: contentW - 12 }) + 8;
      if (y + noteH > contentBottom) startNextPage(false);
      const noteStartY = y;
      doc.fillColor(TEXT2).text(effectiveNoteAfter, left + 12, noteStartY + 1, {
        width: contentW - 12,
      });
      const noteEndY = doc.y;
      doc
        .strokeColor(INK)
        .lineWidth(2)
        .moveTo(left, noteStartY)
        .lineTo(left, noteEndY)
        .stroke();
    }

    // 9. Footer + page numbers on EVERY buffered page (with bottom margin temporarily 0 to prevent extra pages!)
    const pageRange = doc.bufferedPageRange();
    doc.font("Inter").fontSize(7.3);
    const footerLines = layoutFooter(
      localizeRegistryNote(data.supplier.registryNote, lang, data.supplier.registryNoteEn),
      [data.supplier.email, data.supplier.phone].filter((v): v is string => Boolean(v?.trim())),
      (text) => doc.widthOfString(text) <= contentW - 76,
    );
    if (footerLines.length === 0) footerLines.push(t.issuedBy);

    for (let i = 0; i < pageRange.count; i++) {
      doc.switchToPage(pageRange.start + i);
      const prevBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const footerY = doc.page.height - 46;
      doc
        .strokeColor(LINE)
        .lineWidth(0.75)
        .moveTo(left, footerY - 7)
        .lineTo(right, footerY - 7)
        .stroke();
      doc
        .font("Inter")
        .fontSize(7.3)
        .fillColor(MUTED);
      footerLines.forEach((line, n) => doc.text(line, left, footerY + n * 9.5, { lineBreak: false }));
      doc.text(`${t.page} ${i + 1} / ${pageRange.count}`, right - 72, footerY, {
        width: 72,
        align: "right",
        lineBreak: false,
      });
      doc.page.margins.bottom = prevBottom;
    }

    doc.end();
  });
}
