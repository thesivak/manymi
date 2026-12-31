/**
 * Exporty účetních dokladů splňující české zákonné a formátové standardy:
 * - ISDOC 6.0.2 XML (validní oproti oficiálnímu schématu isdoc-invoice-6.0.2.xsd)
 * - Stormware POHODA XML v2.0 (vydané faktury, dobropisy/vrubopisy, zálohy, přijaté faktury, pokladní doklady)
 * - CSV export (UTF-8 s BOM, středník pro český Excel, CZK přepočet a ochrana proti CSV injection)
 */

import { extractCzechBankCode, extractVariableSymbol, resolveCountryCode } from "./czech";
import {
  allocateProportionally,
  applyAdvanceDeductionsToVatBuckets,
  calculateInvoiceTotals,
  calculateLineItem,
  convertMinorToCzk,
  parseVatBreakdownSnapshot,
  resolveAdvanceDeductionCzk,
  resolveTaxDocHistoricalRate,
  roundMinor,
  type AdvanceDeductionInput,
  type StoredVatBreakdownSnapshot,
  type VatBucket,
  type VatMode,
} from "./money";
import {
  findVatClassification,
  pohodaVatClassFor,
  type PohodaVatClass,
  type PohodaVatMap,
} from "./vat-classification";
import {
  deriveRegimeFromLegacyVatMode,
  getPohodaClassificationVat,
  getPohodaLineClassificationVat,
  isVatTaxDocument,
  normalizeCompanyVatStatus,
  shouldDisplayDuzp,
  shouldDisplaySupplierDic,
  type CompanyVatStatus,
  type LineTaxCategory,
  type VatRegime,
} from "./tax";
import type { SalesDocType } from "./money";

function escXml(val: string | number | null | undefined): string {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function escCsv(val: string | number | null | undefined): string {
  let s = String(val ?? "");
  // Ochrana proti vložení vzorce do tabulkového procesoru (CSV injection); čísla ponecháme.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(,\d+)?$/.test(s)) s = `'${s}`;
  if (s.includes(";") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function fmtMoney(minor: number): string {
  return (minor / 100).toFixed(2);
}

/** Rozdělí českou ulici („Vodičkova 710/31“) na StreetName a BuildingNumber pro ISDOC XSD. */
function splitStreetAndBuilding(rawStreet: string): { streetName: string; buildingNumber: string } {
  const s = (rawStreet ?? "").trim();
  if (!s) return { streetName: "", buildingNumber: "" };
  const m = /^(.*?)\s+(\d+[A-Za-z]?(?:\/\d+[A-Za-z]?)?)$/.exec(s);
  if (m) {
    return { streetName: m[1].trim(), buildingNumber: m[2].trim() };
  }
  return { streetName: s, buildingNumber: "" };
}

function splitCzechAccount(accountNumber: string): { accountNo: string; bankCode: string } {
  const clean = (accountNumber ?? "").trim();
  if (clean.includes("/")) {
    const [left, right] = clean.split("/");
    return {
      accountNo: (left ?? "").trim(),
      bankCode: (right ?? "").replace(/\D/g, "").slice(0, 4),
    };
  }
  return { accountNo: clean, bankCode: "" };
}

export interface ExportableInvoice {
  id: string;
  number: string;
  docType: string;
  status: string;
  issueDate: string;
  duzp: string;
  dueDate: string;
  paymentMethod?: string;
  variableSymbol: string;
  constantSymbol: string;
  specificSymbol?: string;
  orderNumber?: string;
  currency: string;
  exchangeRateMilli?: number;
  exchangeRate?: string | number;
  exchangeRateAmount?: number;
  exchangeRateDate?: string | null;
  exchangeRateSource?: string | null;
  vatMode: VatMode;
  vatRegime?: VatRegime;
  pdpCode?: string;
  vatClause?: string;
  originalDocumentNumber?: string;
  originalDocType?: string;
  originalDuzp?: string | null;
  originalIssueDate?: string | null;
  correctionReason?: string;
  roundToWhole: boolean;
  discountPercent: number;
  subtotalMinor: number;
  vatTotalMinor: number;
  totalMinor: number;
  paidMinor: number;
  roundingMinor?: number;
  proformaDeductionMinor?: number;
  priceType?: string;
  vatBreakdownJson?: string | null;
  advanceDeductions?: AdvanceDeductionInput[];
  supplier: {
    name: string;
    ico: string;
    dic: string;
    vatPayer?: boolean;
    vatStatus?: CompanyVatStatus;
    street: string;
    city: string;
    zip: string;
    country?: string;
  };
  customer: {
    name: string;
    ico: string;
    dic: string;
    vatPayer?: boolean;
    street: string;
    city: string;
    zip: string;
    country?: string;
    email?: string;
  };
  bank: {
    label?: string;
    accountNumber: string;
    iban: string;
    swift: string;
  };
  items: Array<{
    description: string;
    quantityMilli: number;
    unit: string;
    unitPriceMinor: number;
    priceType?: string;
    vatRate: number;
    taxCategory?: LineTaxCategory;
    pdpCode?: string;
    vatClassification?: string | null;
    subtotalMinor: number;
    vatMinor: number;
    totalMinor: number;
  }>;
}

export interface ExportablePurchase {
  id: string;
  docType: string;
  number: string;
  externalNumber: string;
  description: string;
  receivedDate: string;
  issueDate: string;
  duzp: string;
  dueDate: string;
  variableSymbol: string;
  paymentMethod: string;
  currency: string;
  exchangeRate?: string;
  exchangeRateAmount?: number;
  exchangeRateSource?: string | null;
  vatMode: string;
  vatRegime?: string;
  status?: string;
  subtotalMinor: number;
  vatTotalMinor: number;
  totalMinor: number;
  subtotalCzkMinor?: number;
  vatTotalCzkMinor?: number;
  totalCzkMinor?: number;
  itemsJson?: string;
  supplier: {
    name: string;
    ico?: string;
    dic?: string;
    street?: string;
    city?: string;
    zip?: string;
    country?: string;
  };
}

export interface ExportableCashVoucher {
  id: string;
  number: string;
  direction: string; // in | out
  status?: string;
  invoiceId?: string | null;
  purchaseId?: string | null;
  cashAccountIds?: string;
  amountMinor: number;
  vatRate?: number;
  subtotalMinor?: number;
  vatMinor?: number;
  itemsJson?: string | null;
  currency: string;
  exchangeRate?: string | number;
  exchangeRateAmount?: number;
  exchangeRateSource?: string | null;
  issuedAt: string;
  counterpartyName: string;
  description: string;
}

function resolveFxParams(inv: ExportableInvoice): {
  isForeign: boolean;
  currency: string;
  rateNumeric: number;
  rateStr: string;
  rateAmount: number;
} {
  const currency = (inv.currency || "CZK").trim().toUpperCase();
  if (currency === "CZK") {
    return { isForeign: false, currency: "CZK", rateNumeric: 1, rateStr: "1", rateAmount: 1 };
  }
  const resolved = resolveTaxDocHistoricalRate(inv, currency);
  if (resolved.historicalRate && resolved.historicalRate > 0) {
    const rateNumeric = resolved.historicalRate;
    const rateAmount = resolved.historicalRateAmount ?? 1;
    const rawStr = inv.exchangeRate ? String(inv.exchangeRate).trim().replace(",", ".") : "";
    const rawNum = rawStr ? Number(rawStr) : NaN;
    const rateStr =
      Number.isFinite(rawNum) && rawNum === rateNumeric && (inv.exchangeRateAmount ?? 1) === rateAmount
        ? rawStr
        : rateNumeric.toFixed(3);
    return { isForeign: true, currency, rateNumeric, rateStr, rateAmount };
  }
  // Cizoměnový doklad bez ověřeného kurzu nesmí tiše použít 1:1 paritu — vrátíme 0 (CZK částky zůstanou 0).
  return { isForeign: true, currency, rateNumeric: 0, rateStr: "0", rateAmount: 1 };
}

/**
 * Rekapitulace DPH po sazbách: přednostně ze zmrazeného `vat_breakdown_json`,
 * jinak z uložených řádků a hlavičky dokladu (100% soulad s vystaveným dokladem).
 */
function resolveVatBreakdown(inv: ExportableInvoice): {
  buckets: VatBucket[];
  snapshot: StoredVatBreakdownSnapshot | null;
} {
  const fx = resolveFxParams(inv);
  const snapshot = parseVatBreakdownSnapshot(inv.vatBreakdownJson);
  if (snapshot && snapshot.vatBreakdown.length > 0) {
    return { buckets: snapshot.vatBreakdown, snapshot };
  }

  const computed = calculateInvoiceTotals({
    items: inv.items.map((it) => ({
      quantityMilli: it.quantityMilli,
      unitPriceMinor: it.unitPriceMinor,
      vatRate: it.vatRate,
      priceType:
        it.priceType === "with_vat"
          ? "with_vat"
          : it.priceType === "without_vat"
            ? "without_vat"
            : undefined,
      taxCategory: it.taxCategory,
    })),
    vatMode: inv.vatMode,
    vatRegime: inv.vatRegime,
    roundToWhole: false,
    discountPercent: inv.discountPercent,
    priceType: inv.priceType === "with_vat" ? "with_vat" : "without_vat",
    advanceDeductions: inv.advanceDeductions,
    duzp: inv.duzp || inv.issueDate,
    currency: fx.currency,
    exchangeRate: fx.rateNumeric,
    exchangeRateAmount: fx.rateAmount,
  }).vatBreakdown;

  const sumBase = computed.reduce((a, r) => a + r.baseMinor, 0);
  const sumDiffBase = computed.reduce((a, r) => a + r.differenceBaseMinor, 0);
  const sumVat = computed.reduce((a, r) => a + r.vatMinor, 0);
  const sumDiffVat = computed.reduce((a, r) => a + r.differenceVatMinor, 0);
  if (
    (sumBase === inv.subtotalMinor || sumDiffBase === inv.subtotalMinor) &&
    (sumVat === inv.vatTotalMinor || sumDiffVat === inv.vatTotalMinor)
  ) {
    return { buckets: computed, snapshot: null };
  }

  // Fallback pro historické/importované doklady se specifickým zaokrouhlením ze zdroje:
  // používá naprosto stejný výpočet § 37a (vč. LIFO historického kurzu) jako `calculateInvoiceTotals`.
  const byRate = new Map<number, { baseMinor: number; vatMinor: number; totalMinor: number }>();
  for (const it of inv.items) {
    const rate = inv.vatMode === "standard" ? it.vatRate : 0;
    const row = byRate.get(rate) ?? { baseMinor: 0, vatMinor: 0, totalMinor: 0 };
    row.baseMinor += it.subtotalMinor;
    row.vatMinor += it.vatMinor;
    row.totalMinor += it.totalMinor;
    byRate.set(rate, row);
  }
  const { vatBreakdown } = applyAdvanceDeductionsToVatBuckets({
    supplyBuckets: byRate,
    advanceDeductions: inv.advanceDeductions,
    duzp: inv.duzp || inv.issueDate,
    currency: fx.currency,
    rateNumeric: fx.rateNumeric,
    rateAmount: fx.rateAmount,
  });
  return { buckets: vatBreakdown, snapshot: null };
}

/**
 * Určí, zda zdaněné zálohy (§ 37a ZDPH) přeskupily sazby nebo základ/DPH napříč sazbami
 * oproti samotným položkám plnění (porovnání po jednotlivých sazbách, nikoli jen agregátní DPH).
 */
function isRateChangedSettlement(inv: ExportableInvoice, buckets: VatBucket[]): boolean {
  if (!(inv.advanceDeductions ?? []).some((d) => d.wasTaxed && d.totalMinor !== 0)) {
    return false;
  }
  const refByRate = new Map<number, { base: number; vat: number }>();
  if ((inv.discountPercent ?? 0) > 0) {
    const fx = resolveFxParams(inv);
    const noAdv = calculateInvoiceTotals({
      items: inv.items.map((it) => ({
        quantityMilli: it.quantityMilli,
        unitPriceMinor: it.unitPriceMinor,
        vatRate: it.vatRate,
        priceType:
          it.priceType === "with_vat"
            ? "with_vat"
            : it.priceType === "without_vat"
              ? "without_vat"
              : undefined,
        taxCategory: it.taxCategory,
      })),
      vatMode: inv.vatMode,
      vatRegime: inv.vatRegime,
      roundToWhole: false,
      discountPercent: inv.discountPercent,
      priceType: inv.priceType === "with_vat" ? "with_vat" : "without_vat",
      duzp: inv.duzp || inv.issueDate,
      currency: fx.currency,
      exchangeRate: fx.rateNumeric,
      exchangeRateAmount: fx.rateAmount,
    }).vatBreakdown;
    for (const b of noAdv) {
      if (b.baseMinor === 0 && b.vatMinor === 0) continue;
      refByRate.set(b.rate, { base: b.baseMinor, vat: b.vatMinor });
    }
  } else {
    for (const it of inv.items) {
      const r = inv.vatMode === "standard" && it.taxCategory !== "non_vat" ? it.vatRate : 0;
      const cur = refByRate.get(r) ?? { base: 0, vat: 0 };
      cur.base += it.subtotalMinor;
      cur.vat += it.vatMinor;
      refByRate.set(r, cur);
    }
  }
  const bucketByRate = new Map<number, { base: number; vat: number }>();
  for (const b of buckets) {
    if (b.baseMinor === 0 && b.vatMinor === 0) continue;
    const cur = bucketByRate.get(b.rate) ?? { base: 0, vat: 0 };
    cur.base += b.baseMinor;
    cur.vat += b.vatMinor;
    bucketByRate.set(b.rate, cur);
  }
  const allRates = new Set([...refByRate.keys(), ...bucketByRate.keys()]);
  for (const r of allRates) {
    const ref = refByRate.get(r) ?? { base: 0, vat: 0 };
    const b = bucketByRate.get(r) ?? { base: 0, vat: 0 };
    if (ref.base !== b.base || ref.vat !== b.vat) return true;
  }
  return false;
}

function mapIsdocDocumentType(docType: string, originalDocType?: string): string {
  switch (docType) {
    case "invoice":
      return "1";
    case "credit_note":
      return originalDocType === "tax_document" ? "6" : "2";
    case "debit_note":
      return "3";
    case "proforma":
      return "4";
    case "tax_document":
      return "5";
    case "sales_receipt":
      return "7";
    default:
      return "1";
  }
}

function mapIsdocPaymentMeansCode(method?: string): string {
  if (method === "cash") return "10";
  if (method === "card") return "48";
  return "42";
}

/**
 * Generuje XSD-validní ISDOC 6.0.2 XML fakturu (ověřováno přes xmllint vůči isdoc-invoice-6.0.2.xsd).
 */
export function buildIsdocXml(inv: ExportableInvoice): string {
  if (inv.docType === "quote") {
    throw new Error("Cenovou nabídku nelze exportovat do ISDOC XML.");
  }
  const docTypeCode = mapIsdocDocumentType(inv.docType, inv.originalDocType);
  // ISDOC 6.0.2 pravidlo A.6: dobropis (DocumentType 2 a 6) vykazuje částky kladně (znaménko nese typ dokladu).
  const creditSign = (docTypeCode === "2" || docTypeCode === "6") && inv.totalMinor < 0 ? -1 : 1;
  const fx = resolveFxParams(inv);
  const toCzk = (m: number) => convertMinorToCzk(m, fx.currency, fx.rateNumeric, fx.rateAmount);

  const vatStatus = normalizeCompanyVatStatus(inv.supplier.vatStatus, inv.supplier.vatPayer);
  const vatRegime: VatRegime =
    inv.vatRegime ??
    deriveRegimeFromLegacyVatMode(inv.vatMode, vatStatus, inv.customer.country, inv.customer.dic);
  const vatApplicable = isVatTaxDocument(inv.docType as SalesDocType, vatStatus, vatRegime);
  const showSupplierDic = shouldDisplaySupplierDic(vatStatus, vatRegime, inv.supplier.dic);
  const includeTaxPoint = shouldDisplayDuzp(inv.docType as SalesDocType, vatStatus, vatRegime);
  const isLocalRc = vatRegime === "domestic_rc_92a";
  const isPaidAdvanceTaxDoc = inv.docType === "tax_document";

  const { buckets } = resolveVatBreakdown(inv);

  const subtotalMinor =
    buckets.length > 0
      ? buckets.reduce((a, b) => a + b.baseMinor * creditSign, 0)
      : inv.subtotalMinor * creditSign;
  const vatTotalMinor = buckets.reduce((a, b) => a + b.vatMinor * creditSign, 0);
  const taxInclusiveMinor = subtotalMinor + vatTotalMinor;
  const claimedBaseMinor = buckets.reduce((a, b) => a + b.alreadyClaimedBaseMinor * creditSign, 0);
  const claimedVatMinor = buckets.reduce((a, b) => a + b.alreadyClaimedVatMinor * creditSign, 0);
  const claimedInclusiveMinor = claimedBaseMinor + claimedVatMinor;
  const diffBaseMinor = subtotalMinor - claimedBaseMinor;
  const diffInclusiveMinor = taxInclusiveMinor - claimedInclusiveMinor;
  const roundingMinor = (inv.roundingMinor ?? 0) * creditSign;
  // Daňový doklad k přijaté platbě je již uhrazen: vykázán jako zaplacená záloha s PayableAmount = 0.00!
  const depositMinor = isPaidAdvanceTaxDoc
    ? taxInclusiveMinor
    : Math.max(0, (inv.proformaDeductionMinor ?? 0) * creditSign - claimedInclusiveMinor);
  const payableMinor = isPaidAdvanceTaxDoc ? 0 : inv.totalMinor * creditSign;

  const supplierAddr = splitStreetAndBuilding(inv.supplier.street);
  const customerAddr = splitStreetAndBuilding(inv.customer.street);
  const supplierCc = resolveCountryCode(inv.supplier.country, inv.supplier.dic);
  const customerCc = resolveCountryCode(inv.customer.country, inv.customer.dic);

  const rateChangedSettlement = isRateChangedSettlement(inv, buckets);

  const linesXml = rateChangedSettlement
    ? buckets
        .filter((b) => b.baseMinor !== 0 || b.vatMinor !== 0)
        .map((b, idx) => {
          const lineNetMinor = b.baseMinor * creditSign;
          const lineGrossMinor = (b.baseMinor + b.vatMinor) * creditSign;
          const lineNetCzk = b.baseCzkMinor * creditSign;
          const lineVatCzk = b.vatCzkMinor * creditSign;
          const lineGrossCzk = lineNetCzk + lineVatCzk;
          const baseDesc = inv.items[0]?.description || `Vyúčtování plnění ${inv.number}`;
          return `    <InvoiceLine>
      <ID>${idx + 1}</ID>
      <InvoicedQuantity unitCode="ks">1.000</InvoicedQuantity>${
        fx.isForeign
          ? `\n      <LineExtensionAmountCurr>${fmtMoney(lineNetMinor)}</LineExtensionAmountCurr>`
          : ""
      }
      <LineExtensionAmount>${fmtMoney(lineNetCzk)}</LineExtensionAmount>${
        fx.isForeign
          ? `\n      <LineExtensionAmountTaxInclusiveCurr>${fmtMoney(lineGrossMinor)}</LineExtensionAmountTaxInclusiveCurr>`
          : ""
      }
      <LineExtensionAmountTaxInclusive>${fmtMoney(lineGrossCzk)}</LineExtensionAmountTaxInclusive>
      <LineExtensionTaxAmount>${fmtMoney(lineVatCzk)}</LineExtensionTaxAmount>
      <UnitPrice>${fmtMoney(lineNetCzk)}</UnitPrice>
      <UnitPriceTaxInclusive>${fmtMoney(lineGrossCzk)}</UnitPriceTaxInclusive>
      <ClassifiedTaxCategory>
        <Percent>${b.rate}</Percent>
        <VATCalculationMethod>0</VATCalculationMethod>
        <VATApplicable>${vatApplicable ? "true" : "false"}</VATApplicable>
      </ClassifiedTaxCategory>
      <Item>
        <Description>${escXml(`${baseDesc} (sazba ${b.rate} % dle § 37a ZDPH)`)}</Description>
      </Item>
    </InvoiceLine>`;
        })
        .join("\n")
    : inv.items
        .map((it, idx) => {
      const rate = inv.vatMode === "standard" && it.taxCategory !== "non_vat" ? it.vatRate : 0;
      const lineVatMethod = (it.priceType ?? inv.priceType) === "with_vat" ? "1" : "0";
      const lineNetMinor = it.subtotalMinor * creditSign;
      const lineGrossMinor = it.totalMinor * creditSign;
      const qtyUnits = it.quantityMilli !== 0 ? it.quantityMilli / 1000 : 1;
      // Jednotková cena bez DPH i s DPH v CZK (požadavek ISDOC XSD):
      // při dokladové slevě odvodíme jednotkovou cenu ze zlevněného řádku, aby seděla rovnice
      // InvoicedQuantity × UnitPrice = LineExtensionAmount.
      const hasDocDiscount = (inv.discountPercent ?? 0) > 0 && it.quantityMilli !== 0;
      const signedUnitPrice = it.unitPriceMinor * creditSign;
      const unitNetForeign = hasDocDiscount
        ? roundMinor(lineNetMinor / qtyUnits)
        : (it.priceType ?? inv.priceType) === "with_vat" && rate > 0
          ? roundMinor((signedUnitPrice * 100) / (100 + rate))
          : signedUnitPrice;
      const unitGrossForeign = hasDocDiscount
        ? roundMinor(lineGrossMinor / qtyUnits)
        : (it.priceType ?? inv.priceType) === "with_vat"
          ? signedUnitPrice
          : unitNetForeign + roundMinor((unitNetForeign * rate) / 100);
      const unitNetCzk = toCzk(unitNetForeign);
      const unitGrossCzk = toCzk(unitGrossForeign);
      const lineNetCzk = toCzk(lineNetMinor);
      const lineGrossCzk = toCzk(lineGrossMinor);
      const lineVatCzk = lineGrossCzk - lineNetCzk;
      const lineIsLocalRc = isLocalRc || it.taxCategory === "domestic_rc_92a";
      const linePdpCode = (it.pdpCode || inv.pdpCode || "").trim();

      return `    <InvoiceLine>
      <ID>${idx + 1}</ID>
      <InvoicedQuantity unitCode="${escXml(it.unit)}">${qtyUnits.toFixed(3)}</InvoicedQuantity>${
        fx.isForeign
          ? `\n      <LineExtensionAmountCurr>${fmtMoney(lineNetMinor)}</LineExtensionAmountCurr>`
          : ""
      }
      <LineExtensionAmount>${fmtMoney(lineNetCzk)}</LineExtensionAmount>${
        fx.isForeign
          ? `\n      <LineExtensionAmountTaxInclusiveCurr>${fmtMoney(lineGrossMinor)}</LineExtensionAmountTaxInclusiveCurr>`
          : ""
      }
      <LineExtensionAmountTaxInclusive>${fmtMoney(lineGrossCzk)}</LineExtensionAmountTaxInclusive>
      <LineExtensionTaxAmount>${fmtMoney(lineVatCzk)}</LineExtensionTaxAmount>
      <UnitPrice>${fmtMoney(unitNetCzk)}</UnitPrice>
      <UnitPriceTaxInclusive>${fmtMoney(unitGrossCzk)}</UnitPriceTaxInclusive>
      <ClassifiedTaxCategory>
        <Percent>${rate}</Percent>
        <VATCalculationMethod>${lineVatMethod}</VATCalculationMethod>
        <VATApplicable>${vatApplicable ? "true" : "false"}</VATApplicable>${
          lineIsLocalRc && linePdpCode
            ? `\n        <LocalReverseCharge>\n          <LocalReverseChargeCode>${escXml(linePdpCode)}</LocalReverseChargeCode>\n        </LocalReverseCharge>`
            : ""
        }
      </ClassifiedTaxCategory>
      <Item>
        <Description>${escXml(it.description)}</Description>
      </Item>
    </InvoiceLine>`;
    })
    .join("\n");

  const taxedDeductions = (inv.advanceDeductions ?? []).filter((d) => d.wasTaxed);
  const taxedDepositsXml =
    taxedDeductions.length > 0
      ? `\n  <TaxedDeposits>\n${taxedDeductions
          .map((d) => {
            const resolvedCzk = resolveAdvanceDeductionCzk(d, inv.currency, fx.rateNumeric, fx.rateAmount);
            const baseCzk = resolvedCzk.baseCzkMinor * creditSign;
            const grossCzk = (resolvedCzk.baseCzkMinor + resolvedCzk.vatCzkMinor) * creditSign;
            return `    <TaxedDeposit>
      <ID>${escXml(d.sourceNumber || "DD")}</ID>
      <VariableSymbol>${escXml(d.sourceVariableSymbol?.trim() || extractVariableSymbol(d.sourceNumber || "", "tax_document") || "0")}</VariableSymbol>${
        fx.isForeign
          ? `\n      <TaxableDepositAmountCurr>${fmtMoney(d.baseMinor * creditSign)}</TaxableDepositAmountCurr>`
          : ""
      }
      <TaxableDepositAmount>${fmtMoney(baseCzk)}</TaxableDepositAmount>${
        fx.isForeign
          ? `\n      <TaxInclusiveDepositAmountCurr>${fmtMoney(d.totalMinor * creditSign)}</TaxInclusiveDepositAmountCurr>`
          : ""
      }
      <TaxInclusiveDepositAmount>${fmtMoney(grossCzk)}</TaxInclusiveDepositAmount>
      <ClassifiedTaxCategory>
        <Percent>${d.taxRate}</Percent>
        <VATCalculationMethod>1</VATCalculationMethod>
        <VATApplicable>true</VATApplicable>
      </ClassifiedTaxCategory>
    </TaxedDeposit>`;
          })
          .join("\n")}\n  </TaxedDeposits>`
      : "";

  const hasAnyLocalRcLine =
    isLocalRc || inv.items.some((it) => it.taxCategory === "domestic_rc_92a");
  let sumBaseCzk = 0;
  let sumVatCzk = 0;
  let sumInclCzk = 0;
  let sumClaimedBaseCzk = 0;
  let sumClaimedInclCzk = 0;
  let sumDiffBaseCzk = 0;
  let sumDiffInclCzk = 0;

  const taxSubTotalsXml = buckets
    .map((b) => {
      const hasClaimed = b.alreadyClaimedBaseMinor !== 0 || b.alreadyClaimedVatMinor !== 0;
      const clBaseCzk =
        (hasClaimed && typeof b.alreadyClaimedBaseCzkMinor === "number"
          ? b.alreadyClaimedBaseCzkMinor
          : toCzk(b.alreadyClaimedBaseMinor)) * creditSign;
      const clVatCzk =
        (hasClaimed && typeof b.alreadyClaimedVatCzkMinor === "number"
          ? b.alreadyClaimedVatCzkMinor
          : toCzk(b.alreadyClaimedVatMinor)) * creditSign;
      const clInclCzk = clBaseCzk + clVatCzk;
      const dfBaseCzk =
        (typeof b.differenceBaseCzkMinor === "number"
          ? b.differenceBaseCzkMinor
          : toCzk(b.differenceBaseMinor)) * creditSign;
      const dfVatCzk =
        (typeof b.differenceVatCzkMinor === "number"
          ? b.differenceVatCzkMinor
          : toCzk(b.differenceVatMinor)) * creditSign;
      const dfInclCzk = dfBaseCzk + dfVatCzk;
      // U vyúčtovací faktury se zdaněnými zálohami zaručíme aritmetickou identitu ISDOC:
      // TaxableAmount - AlreadyClaimedTaxableAmount === DifferenceTaxableAmount (i při různých historických kurzech!)
      const baseCzk = hasClaimed
        ? clBaseCzk + dfBaseCzk
        : (b.baseCzkMinor || toCzk(b.baseMinor)) * creditSign;
      const vatCzk = hasClaimed
        ? clVatCzk + dfVatCzk
        : (b.vatCzkMinor || toCzk(b.vatMinor)) * creditSign;
      const inclCzk = baseCzk + vatCzk;

      sumBaseCzk += baseCzk;
      sumVatCzk += vatCzk;
      sumInclCzk += inclCzk;
      sumClaimedBaseCzk += clBaseCzk;
      sumClaimedInclCzk += clInclCzk;
      sumDiffBaseCzk += dfBaseCzk;
      sumDiffInclCzk += dfInclCzk;

      return `    <TaxSubTotal>${
        fx.isForeign
          ? `\n      <TaxableAmountCurr>${fmtMoney(b.baseMinor * creditSign)}</TaxableAmountCurr>`
          : ""
      }
      <TaxableAmount>${fmtMoney(baseCzk)}</TaxableAmount>${
        fx.isForeign
          ? `\n      <TaxAmountCurr>${fmtMoney(b.vatMinor * creditSign)}</TaxAmountCurr>`
          : ""
      }
      <TaxAmount>${fmtMoney(vatCzk)}</TaxAmount>${
        fx.isForeign
          ? `\n      <TaxInclusiveAmountCurr>${fmtMoney(b.totalMinor * creditSign)}</TaxInclusiveAmountCurr>`
          : ""
      }
      <TaxInclusiveAmount>${fmtMoney(inclCzk)}</TaxInclusiveAmount>${
        fx.isForeign
          ? `\n      <AlreadyClaimedTaxableAmountCurr>${fmtMoney(b.alreadyClaimedBaseMinor * creditSign)}</AlreadyClaimedTaxableAmountCurr>`
          : ""
      }
      <AlreadyClaimedTaxableAmount>${fmtMoney(clBaseCzk)}</AlreadyClaimedTaxableAmount>${
        fx.isForeign
          ? `\n      <AlreadyClaimedTaxAmountCurr>${fmtMoney(b.alreadyClaimedVatMinor * creditSign)}</AlreadyClaimedTaxAmountCurr>`
          : ""
      }
      <AlreadyClaimedTaxAmount>${fmtMoney(clVatCzk)}</AlreadyClaimedTaxAmount>${
        fx.isForeign
          ? `\n      <AlreadyClaimedTaxInclusiveAmountCurr>${fmtMoney(b.alreadyClaimedTotalMinor * creditSign)}</AlreadyClaimedTaxInclusiveAmountCurr>`
          : ""
      }
      <AlreadyClaimedTaxInclusiveAmount>${fmtMoney(clInclCzk)}</AlreadyClaimedTaxInclusiveAmount>${
        fx.isForeign
          ? `\n      <DifferenceTaxableAmountCurr>${fmtMoney(b.differenceBaseMinor * creditSign)}</DifferenceTaxableAmountCurr>`
          : ""
      }
      <DifferenceTaxableAmount>${fmtMoney(dfBaseCzk)}</DifferenceTaxableAmount>${
        fx.isForeign
          ? `\n      <DifferenceTaxAmountCurr>${fmtMoney(b.differenceVatMinor * creditSign)}</DifferenceTaxAmountCurr>`
          : ""
      }
      <DifferenceTaxAmount>${fmtMoney(dfVatCzk)}</DifferenceTaxAmount>${
        fx.isForeign
          ? `\n      <DifferenceTaxInclusiveAmountCurr>${fmtMoney(b.differenceTotalMinor * creditSign)}</DifferenceTaxInclusiveAmountCurr>`
          : ""
      }
      <DifferenceTaxInclusiveAmount>${fmtMoney(dfInclCzk)}</DifferenceTaxInclusiveAmount>
      <TaxCategory>
        <Percent>${b.rate}</Percent>
        <VATApplicable>${vatApplicable ? "true" : "false"}</VATApplicable>${
          hasAnyLocalRcLine && b.rate === 0
            ? "\n        <LocalReverseChargeFlag>true</LocalReverseChargeFlag>"
            : ""
        }
      </TaxCategory>
    </TaxSubTotal>`;
    })
    .join("\n");

  const origRefDate = inv.originalIssueDate || inv.originalDuzp;
  const originalRefXml =
    (docTypeCode === "2" || docTypeCode === "3" || docTypeCode === "6") && inv.originalDocumentNumber
      ? `\n  <OriginalDocumentReferences>\n    <OriginalDocumentReference>\n      <ID>${escXml(inv.originalDocumentNumber)}</ID>${
          origRefDate ? `\n      <IssueDate>${escXml(origRefDate)}</IssueDate>` : ""
        }\n    </OriginalDocumentReference>\n  </OriginalDocumentReferences>`
      : "";

  const paymentCode = mapIsdocPaymentMeansCode(inv.paymentMethod);
  const acctParts = splitCzechAccount(inv.bank.accountNumber);
  const bankCode = acctParts.bankCode || extractCzechBankCode(inv.bank.accountNumber, inv.bank.iban);
  const paymentDetailsXml =
    paymentCode === "10"
      ? `      <Details>
        <DocumentID>${escXml(inv.number)}</DocumentID>
        <IssueDate>${escXml(inv.issueDate)}</IssueDate>
      </Details>`
      : `      <Details>
        <PaymentDueDate>${escXml(inv.dueDate)}</PaymentDueDate>
        <ID>${escXml(acctParts.accountNo || inv.bank.accountNumber)}</ID>
        <BankCode>${escXml(bankCode)}</BankCode>
        <Name>${escXml(inv.bank.label || "Bankovní účet")}</Name>
        <IBAN>${escXml(inv.bank.iban)}</IBAN>
        <BIC>${escXml(inv.bank.swift)}</BIC>${
          inv.variableSymbol ? `\n        <VariableSymbol>${escXml(inv.variableSymbol)}</VariableSymbol>` : ""
        }${
          inv.constantSymbol ? `\n        <ConstantSymbol>${escXml(inv.constantSymbol)}</ConstantSymbol>` : ""
        }${
          inv.specificSymbol ? `\n        <SpecificSymbol>${escXml(inv.specificSymbol)}</SpecificSymbol>` : ""
        }
      </Details>`;

  // Hlavičkové CZK sumy odvozujeme přímo ze součtů TaxSubTotal (shoda s ISDOC A.9–A.13, nulový 1haléřový drift)
  const subtotalCzk = sumBaseCzk;
  const taxInclusiveCzk = sumInclCzk;
  const claimedBaseCzk = sumClaimedBaseCzk;
  const claimedInclusiveCzk = sumClaimedInclCzk;
  const diffBaseCzk = sumDiffBaseCzk;
  const diffInclusiveCzk = sumDiffInclCzk;
  const roundingCzk = toCzk(roundingMinor);
  const depositCzk = isPaidAdvanceTaxDoc ? taxInclusiveCzk : toCzk(depositMinor);
  const payableCzk = isPaidAdvanceTaxDoc ? 0 : diffInclusiveCzk - depositCzk + roundingCzk;

  const isdocNoteParts = [inv.vatClause, inv.correctionReason].filter((s) => Boolean(s?.trim()));
  const isdocNoteXml =
    isdocNoteParts.length > 0 ? `\n  <Note>${escXml(isdocNoteParts.join(" | "))}</Note>` : "";

  const paymentMeansXml = isPaidAdvanceTaxDoc
    ? ""
    : `\n  <PaymentMeans>
    <Payment>
      <PaidAmount>${fmtMoney(fx.isForeign ? payableMinor : payableCzk)}</PaidAmount>
      <PaymentMeansCode>${paymentCode}</PaymentMeansCode>
${paymentDetailsXml}
    </Payment>
  </PaymentMeans>`;

  return `<?xml version="1.0" encoding="utf-8"?>
<Invoice xmlns="http://isdoc.cz/namespace/2013" version="6.0.2">
  <DocumentType>${docTypeCode}</DocumentType>
  <ID>${escXml(inv.number)}</ID>
  <UUID>${escXml(inv.id)}</UUID>
  <IssuingSystem>Manymi</IssuingSystem>
  <IssueDate>${escXml(inv.issueDate)}</IssueDate>${
    includeTaxPoint ? `\n  <TaxPointDate>${escXml(inv.duzp)}</TaxPointDate>` : ""
  }
  <VATApplicable>${vatApplicable ? "true" : "false"}</VATApplicable>
  <ElectronicPossibilityAgreementReference />${isdocNoteXml}
  <LocalCurrencyCode>CZK</LocalCurrencyCode>${
    fx.isForeign ? `\n  <ForeignCurrencyCode>${escXml(fx.currency)}</ForeignCurrencyCode>` : ""
  }
  <CurrRate>${escXml(fx.rateStr)}</CurrRate>
  <RefCurrRate>${fx.rateAmount}</RefCurrRate>
  <AccountingSupplierParty>
    <Party>
      <PartyIdentification>
        <ID>${escXml(inv.supplier.ico)}</ID>
      </PartyIdentification>
      <PartyName>
        <Name>${escXml(inv.supplier.name)}</Name>
      </PartyName>
      <PostalAddress>
        <StreetName>${escXml(supplierAddr.streetName)}</StreetName>
        <BuildingNumber>${escXml(supplierAddr.buildingNumber)}</BuildingNumber>
        <CityName>${escXml(inv.supplier.city)}</CityName>
        <PostalZone>${escXml(inv.supplier.zip)}</PostalZone>
        <Country>
          <IdentificationCode>${escXml(supplierCc)}</IdentificationCode>
          <Name>${escXml(inv.supplier.country || "Česká republika")}</Name>
        </Country>
      </PostalAddress>${
        showSupplierDic && inv.supplier.dic
          ? `\n      <PartyTaxScheme>\n        <CompanyID>${escXml(inv.supplier.dic)}</CompanyID>\n        <TaxScheme>VAT</TaxScheme>\n      </PartyTaxScheme>`
          : ""
      }
    </Party>
  </AccountingSupplierParty>
  <AccountingCustomerParty>
    <Party>
      <PartyIdentification>
        <ID>${escXml(inv.customer.ico)}</ID>
      </PartyIdentification>
      <PartyName>
        <Name>${escXml(inv.customer.name)}</Name>
      </PartyName>
      <PostalAddress>
        <StreetName>${escXml(customerAddr.streetName)}</StreetName>
        <BuildingNumber>${escXml(customerAddr.buildingNumber)}</BuildingNumber>
        <CityName>${escXml(inv.customer.city)}</CityName>
        <PostalZone>${escXml(inv.customer.zip)}</PostalZone>
        <Country>
          <IdentificationCode>${escXml(customerCc)}</IdentificationCode>
          <Name>${escXml(inv.customer.country || "Česká republika")}</Name>
        </Country>
      </PostalAddress>${
        inv.customer.dic
          ? `\n      <PartyTaxScheme>\n        <CompanyID>${escXml(inv.customer.dic)}</CompanyID>\n        <TaxScheme>VAT</TaxScheme>\n      </PartyTaxScheme>`
          : ""
      }
    </Party>
  </AccountingCustomerParty>${originalRefXml}
  <InvoiceLines>
${linesXml}
  </InvoiceLines>${taxedDepositsXml}
  <TaxTotal>
${taxSubTotalsXml}${
    fx.isForeign ? `\n    <TaxAmountCurr>${fmtMoney(vatTotalMinor)}</TaxAmountCurr>` : ""
  }
    <TaxAmount>${fmtMoney(sumVatCzk)}</TaxAmount>
  </TaxTotal>
  <LegalMonetaryTotal>
    <TaxExclusiveAmount>${fmtMoney(subtotalCzk)}</TaxExclusiveAmount>${
      fx.isForeign
        ? `\n    <TaxExclusiveAmountCurr>${fmtMoney(subtotalMinor)}</TaxExclusiveAmountCurr>`
        : ""
    }
    <TaxInclusiveAmount>${fmtMoney(taxInclusiveCzk)}</TaxInclusiveAmount>${
      fx.isForeign
        ? `\n    <TaxInclusiveAmountCurr>${fmtMoney(taxInclusiveMinor)}</TaxInclusiveAmountCurr>`
        : ""
    }
    <AlreadyClaimedTaxExclusiveAmount>${fmtMoney(claimedBaseCzk)}</AlreadyClaimedTaxExclusiveAmount>${
      fx.isForeign
        ? `\n    <AlreadyClaimedTaxExclusiveAmountCurr>${fmtMoney(claimedBaseMinor)}</AlreadyClaimedTaxExclusiveAmountCurr>`
        : ""
    }
    <AlreadyClaimedTaxInclusiveAmount>${fmtMoney(claimedInclusiveCzk)}</AlreadyClaimedTaxInclusiveAmount>${
      fx.isForeign
        ? `\n    <AlreadyClaimedTaxInclusiveAmountCurr>${fmtMoney(claimedInclusiveMinor)}</AlreadyClaimedTaxInclusiveAmountCurr>`
        : ""
    }
    <DifferenceTaxExclusiveAmount>${fmtMoney(diffBaseCzk)}</DifferenceTaxExclusiveAmount>${
      fx.isForeign
        ? `\n    <DifferenceTaxExclusiveAmountCurr>${fmtMoney(diffBaseMinor)}</DifferenceTaxExclusiveAmountCurr>`
        : ""
    }
    <DifferenceTaxInclusiveAmount>${fmtMoney(diffInclusiveCzk)}</DifferenceTaxInclusiveAmount>${
      fx.isForeign
        ? `\n    <DifferenceTaxInclusiveAmountCurr>${fmtMoney(diffInclusiveMinor)}</DifferenceTaxInclusiveAmountCurr>`
        : ""
    }
    <PayableRoundingAmount>${fmtMoney(roundingCzk)}</PayableRoundingAmount>${
      fx.isForeign
        ? `\n    <PayableRoundingAmountCurr>${fmtMoney(roundingMinor)}</PayableRoundingAmountCurr>`
        : ""
    }
    <PaidDepositsAmount>${fmtMoney(depositCzk)}</PaidDepositsAmount>${
      fx.isForeign
        ? `\n    <PaidDepositsAmountCurr>${fmtMoney(depositMinor)}</PaidDepositsAmountCurr>`
        : ""
    }
    <PayableAmount>${fmtMoney(payableCzk)}</PayableAmount>${
      fx.isForeign
        ? `\n    <PayableAmountCurr>${fmtMoney(payableMinor)}</PayableAmountCurr>`
        : ""
    }
  </LegalMonetaryTotal>${paymentMeansXml}
</Invoice>
`;
}

// ---------------------------------------------------------------------------
// Stormware POHODA XML v2.0
// ---------------------------------------------------------------------------

function pohodaCurrencyTag(inv: ExportableInvoice): "homeCurrency" | "foreignCurrency" {
  return resolveFxParams(inv).isForeign ? "foreignCurrency" : "homeCurrency";
}

function mapPohodaPaymentType(method?: string): string {
  if (method === "cash") return "cash";
  if (method === "card") return "creditcard";
  return "draft";
}

function mapPohodaInvoiceType(inv: ExportableInvoice, vatStatus: CompanyVatStatus): string {
  if (inv.docType === "proforma") return "issuedAdvanceInvoice";
  if (inv.docType === "credit_note") {
    return vatStatus === "vat_payer" ? "issuedCorrectiveTax" : "issuedCreditNotice";
  }
  if (inv.docType === "debit_note") {
    return vatStatus === "vat_payer" ? "issuedCorrectiveTax" : "issuedDebitNote";
  }
  return "issuedInvoice";
}

function pohodaSummaryXml(inv: ExportableInvoice): string {
  const { buckets } = resolveVatBreakdown(inv);
  const fx = resolveFxParams(inv);
  const toCzk = (minor: number) => convertMinorToCzk(minor, fx.currency, fx.rateNumeric, fx.rateAmount);
  // Přítomnostní kontrola (`typeof === "number"`) zachová i přesnou cizoměnovou 0 Kč nebo čistý
  // kurzový rozdíl a zahrne i historické české sazby (15 %, 10 % -> snížená; >= 18 % -> základní).
  const high = { base: 0, vat: 0, sum: 0 };
  const low = { base: 0, vat: 0, sum: 0 };
  const none = { base: 0, vat: 0, sum: 0 };
  for (const b of buckets) {
    const base =
      typeof b.differenceBaseCzkMinor === "number"
        ? b.differenceBaseCzkMinor
        : toCzk(b.differenceBaseMinor);
    const vat =
      typeof b.differenceVatCzkMinor === "number"
        ? b.differenceVatCzkMinor
        : toCzk(b.differenceVatMinor);
    const target = b.rate <= 0 ? none : b.rate >= 18 ? high : low;
    target.base += base;
    target.vat += vat;
    target.sum += base + vat;
  }
  const roundMinor = inv.roundingMinor ?? 0;

  const home = `        <inv:homeCurrency>
          <typ:priceNone>${fmtMoney(none.base)}</typ:priceNone>
          <typ:priceLow>${fmtMoney(low.base)}</typ:priceLow>
          <typ:priceLowVAT>${fmtMoney(low.vat)}</typ:priceLowVAT>
          <typ:priceLowSum>${fmtMoney(low.sum)}</typ:priceLowSum>
          <typ:priceHigh>${fmtMoney(high.base)}</typ:priceHigh>
          <typ:priceHighVAT>${fmtMoney(high.vat)}</typ:priceHighVAT>
          <typ:priceHighSum>${fmtMoney(high.sum)}</typ:priceHighSum>${
            roundMinor !== 0
              ? `\n          <typ:round>\n            <typ:priceRound>${fmtMoney(toCzk(roundMinor))}</typ:priceRound>\n          </typ:round>`
              : ""
          }
        </inv:homeCurrency>`;
  if (!fx.isForeign) return home;
  return `${home}
        <inv:foreignCurrency>
          <typ:currency><typ:ids>${escXml(fx.currency)}</typ:ids></typ:currency>
          <typ:rate>${escXml(fx.rateStr)}</typ:rate>
          <typ:amount>${fx.rateAmount}</typ:amount>
          <typ:priceSum>${fmtMoney(inv.totalMinor)}</typ:priceSum>
        </inv:foreignCurrency>`;
}

function truncatePohodaText(text: string, maxLen = 90): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

type PurchaseItemRow = {
  description: string;
  quantityMilli: number;
  unitPriceMinor: number;
  priceType?: "with_vat" | "without_vat";
  vatRate: number;
  vatClassification: string | null;
  /** Částky uložené při zápisu nebo importu; ručně zapsané nákupy je nemají. */
  subtotalMinor?: number;
  vatMinor?: number;
};

type PurchaseLine = PurchaseItemRow & { subtotalMinor: number; vatMinor: number };

function parsePurchaseItems(itemsJson: string | null | undefined): PurchaseItemRow[] {
  try {
    const raw = JSON.parse(itemsJson || "[]") as Array<Partial<PurchaseItemRow>>;
    if (!Array.isArray(raw)) return [];
    return raw.map((it) => ({
      description: it.description ?? "",
      quantityMilli: it.quantityMilli ?? 1000,
      unitPriceMinor: it.unitPriceMinor ?? 0,
      priceType: it.priceType === "with_vat" ? "with_vat" : "without_vat",
      vatRate: it.vatRate ?? 21,
      vatClassification: it.vatClassification ?? null,
      subtotalMinor: it.subtotalMinor,
      vatMinor: it.vatMinor,
    }));
  } catch {
    return [];
  }
}

/** Položky nákupu se základem a daní: uložené částky mají přednost, jinak se dopočítají z ceny. */
function purchaseLines(
  p: Pick<ExportablePurchase, "itemsJson" | "vatMode" | "vatRegime" | "subtotalMinor">,
): PurchaseLine[] {
  const lines = parsePurchaseItems(p.itemsJson).map((it) => {
    if (typeof it.subtotalMinor === "number" && typeof it.vatMinor === "number") return it as PurchaseLine;
    const { subtotalMinor, vatMinor } = calculateLineItem(
      it, p.vatMode as VatMode, "without_vat", 0, (p.vatRegime as VatRegime) || undefined,
    );
    return { ...it, subtotalMinor, vatMinor };
  });
  // Starší dobropisy mají zápornou hlavičku, ale kladné položky.
  if (p.subtotalMinor < 0 && lines.reduce((s, it) => s + it.subtotalMinor, 0) > 0) {
    return lines.map((it) => ({ ...it, subtotalMinor: -it.subtotalMinor, vatMinor: -it.vatMinor }));
  }
  return lines;
}

/** Zkratka POHODY pro celý doklad, pokud mají všechny položky stejné členění a to má zkratku. */
function uniformPohodaClass(
  items: Array<{ vatClassification?: string | null }>,
  vatMap: PohodaVatMap,
): PohodaVatClass | null {
  const first = items[0]?.vatClassification;
  if (!first || items.some((it) => it.vatClassification !== first)) return null;
  return pohodaVatClassFor(first, vatMap);
}

const pohodaClassXml = (ns: string, c: PohodaVatClass, indent: string) =>
  `<${ns}:classificationVAT>\n${indent}  <typ:ids>${escXml(c.ids)}</typ:ids>${
    c.classificationVATType
      ? `\n${indent}  <typ:classificationVATType>${c.classificationVATType}</typ:classificationVATType>`
      : ""
  }\n${indent}</${ns}:classificationVAT>`;

type RateSums = { baseDoc: number; vatDoc: number; baseCzk: number; vatCzk: number };

/**
 * Upraví součty skupin tak, aby daly přesně `target`. Haléřový rozdíl nese největší skupina; větší
 * rozdíl znamená, že cílový součet nevznikl z položek, a dělí se v jejich poměru.
 */
function reconcileParts(values: number[], target: number, tolerance: number): number[] {
  const total = values.reduce((s, v) => s + v, 0);
  const diff = target - total;
  if (diff === 0) return values;
  if (Math.abs(diff) > tolerance && (values.every((v) => v >= 0) || values.every((v) => v <= 0))) {
    const sign = Math.sign(target) || 1;
    return allocateProportionally(Math.abs(target), values.map(Math.abs)).map((v) => v * sign);
  }
  const largest = values.reduce((best, v, i) => (Math.abs(v) > Math.abs(values[best]!) ? i : best), 0);
  return values.map((v, i) => (i === largest ? v + diff : v));
}

/** Rozdělí součty jedné sazby podle členění. Každá skupina má základ a daň svých položek. */
function splitByClassification(
  sums: RateSums,
  items: PurchaseLine[],
  toCzk: (minor: number) => number,
): Array<{ sums: RateSums; code: string | null }> {
  const groups = new Map<string | null, { base: number; vat: number }>();
  for (const it of items) {
    const group = groups.get(it.vatClassification) ?? { base: 0, vat: 0 };
    group.base += it.subtotalMinor;
    group.vat += it.vatMinor;
    groups.set(it.vatClassification, group);
  }
  const parts = [...groups.values()];
  if (parts.length < 2) return [{ sums, code: [...groups.keys()][0] ?? null }];
  const tolerance = Math.max(2, items.length);
  const baseDoc = reconcileParts(parts.map((g) => g.base), sums.baseDoc, tolerance);
  const vatDoc = reconcileParts(parts.map((g) => g.vat), sums.vatDoc, tolerance);
  const baseCzk = reconcileParts(baseDoc.map(toCzk), sums.baseCzk, tolerance);
  const vatCzk = reconcileParts(vatDoc.map(toCzk), sums.vatCzk, tolerance);
  return [...groups.keys()].map((code, i) => ({
    sums: { baseDoc: baseDoc[i]!, vatDoc: vatDoc[i]!, baseCzk: baseCzk[i]!, vatCzk: vatCzk[i]! },
    code,
  }));
}

/** Řádky, jejichž členění DPH nemá zkratku POHODY (do XML by se nezapsalo). */
export function findUnmappedPohodaLines(
  list: ExportableInvoice[],
  purchases: ExportablePurchase[],
  vatMap: PohodaVatMap,
): Array<{ number: string; code: string }> {
  const found = new Map<string, { number: string; code: string }>();
  const check = (number: string, items: Array<{ vatClassification?: string | null }>) => {
    for (const { vatClassification: code } of items) {
      if (code && !pohodaVatClassFor(code, vatMap)) found.set(`${number}|${code}`, { number, code });
    }
  };
  for (const inv of list) check(inv.number, inv.items);
  for (const p of purchases) {
    if (p.status !== "cancelled") check(p.number, parsePurchaseItems(p.itemsJson));
  }
  return [...found.values()];
}

/**
 * CSV po položkách s členěním DPH pro účetní (prodej i nákup). ISDOC pro členění nemá pole, tento
 * přehled ho nahrazuje. Částky jsou v měně dokladu, u prodeje po slevě dokladu.
 */
export function buildVatLinesCsv(
  list: ExportableInvoice[],
  purchases: ExportablePurchase[],
  vatMap: PohodaVatMap,
): string {
  const header = [
    "Směr", "Doklad", "Číslo dodavatele", "Řádek", "DUZP", "Protistrana", "DIČ", "Popis", "Základ", "DPH",
    "Měna", "Sazba", "Režim DPH", "Členění DPH", "Popis členění", "Zkratka POHODA",
  ];
  const money = (minor: number) => (minor / 100).toFixed(2).replace(".", ",");
  const classColumns = (direction: "sale" | "purchase", code: string | null | undefined) => [
    code ?? "",
    findVatClassification(direction, code)?.label ?? "",
    pohodaVatClassFor(code, vatMap)?.ids ?? "",
  ];
  const sales = list
    .filter((inv) => inv.status === "issued" && inv.docType !== "quote" && inv.docType !== "proforma")
    .flatMap((inv) =>
      inv.items.map((it, i) => [
        "prodej", inv.number, "", i + 1, inv.duzp, inv.customer.name, inv.customer.dic, it.description,
        money(it.subtotalMinor), money(it.vatMinor), inv.currency || "CZK", it.vatRate, inv.vatRegime ?? inv.vatMode,
        ...classColumns("sale", it.vatClassification),
      ]),
    );
  const bought = purchases
    .filter((p) => p.status !== "cancelled")
    .flatMap((p) =>
      purchaseLines(p).map((it, i) => [
        "nákup", p.number, p.externalNumber, i + 1, p.duzp, p.supplier.name, p.supplier.dic ?? "", it.description,
        money(it.subtotalMinor), money(it.vatMinor), p.currency || "CZK", it.vatRate,
        p.vatRegime ?? p.vatMode, ...classColumns("purchase", it.vatClassification),
      ]),
    );
  return `\uFEFF${[header, ...sales, ...bought].map((row) => row.map(escCsv).join(";")).join("\n")}\n`;
}

/**
 * Generuje Stormware POHODA XML v2.0 dávku.
 * - Vydané faktury, dobropisy/vrubopisy (`issuedCorrectiveTax` / `issuedCreditNotice`) a zálohy.
 * - Daňové doklady k přijaté platbě (`tax_document`) exportuje jako interní daňové doklady
 *   (`<int:intDoc>`), aby se DPH přiznala v období přijetí platby a zároveň se nezdvojily výnosy
 *   v knize vydaných faktur!
 * - Volitelně zahrne přijaté faktury (`receivedInvoice`) se správným rozpadem 21/12/0 %
 *   a samostatné pokladní doklady (`voucher`, bez duplicit navázaných na faktury).
 */
export function buildPohodaXml(
  companyIco: string,
  list: ExportableInvoice[],
  extra?: {
    purchases?: ExportablePurchase[];
    cashVouchers?: ExportableCashVoucher[];
    /** Zkratky členění DPH firmy pro POHODU (Nastavení → Export). */
    vatMap?: PohodaVatMap;
  },
): string {
  const vatMap = extra?.vatMap ?? {};
  const eligibleSales = list.filter(
    (inv) => inv.status === "issued" && inv.docType !== "quote" && inv.docType !== "tax_document",
  );
  const advanceTaxDocs = list.filter(
    (inv) => inv.status === "issued" && inv.docType === "tax_document",
  );

  const proformaNumberById = new Map<string, string>(
    list
      .filter((inv) => inv.docType === "proforma" && Boolean(inv.id))
      .map((inv) => [inv.id, inv.number]),
  );

  // České sazby DPH v Stormware POHODA type.xsd (`third` / `historyThird` jsou dle XSD pouze SK verze!):
  // 21 % -> high, 12 % (od 2024) nebo 15 % (před 2024) -> low, historické snížené (15 %, 10 %, < 18 %) -> historyLow + percentVAT,
  // historické základní (>= 18 %, mimo 21 %) -> historyHigh + percentVAT.
  const mapPohodaVatRate = (
    rate: number,
    wasTaxed: boolean,
    refDate?: string,
    ns: "inv" | "int" | "vch" = "inv",
  ): { rateVAT: string; percentVatXml: string } => {
    if (!wasTaxed || rate <= 0) return { rateVAT: "none", percentVatXml: "" };
    if (rate === 21) return { rateVAT: "high", percentVatXml: "" };
    const isPre2024 = Boolean(refDate && refDate.slice(0, 10) < "2024-01-01");
    if (rate === 12 && !isPre2024) return { rateVAT: "low", percentVatXml: "" };
    if (rate === 15 && isPre2024) return { rateVAT: "low", percentVatXml: "" };
    return {
      rateVAT: rate >= 18 ? "historyHigh" : "historyLow",
      percentVatXml: `\n          <${ns}:percentVAT>${rate}</${ns}:percentVAT>`,
    };
  };

  const salesXml = eligibleSales.map((inv, idx) => {
    const vatStatus = normalizeCompanyVatStatus(inv.supplier.vatStatus, inv.supplier.vatPayer);
    const vatRegime: VatRegime =
      inv.vatRegime ??
      deriveRegimeFromLegacyVatMode(inv.vatMode, vatStatus, inv.customer.country, inv.customer.dic);
    const invType = mapPohodaInvoiceType(inv, vatStatus);
    // Jednotné členění položek patří na hlavičku, odchylky na řádky; bez členění platí režim dokladu.
    const classVat =
      uniformPohodaClass(inv.items, vatMap) ?? getPohodaClassificationVat(vatStatus, vatRegime);
    const curTag = pohodaCurrencyTag(inv);
    const payType = mapPohodaPaymentType(inv.paymentMethod);
    const showTaxDate = shouldDisplayDuzp(inv.docType as SalesDocType, vatStatus, vatRegime);

    const advanceItemsXml = (inv.advanceDeductions ?? [])
      .filter((d) => d.totalMinor !== 0)
      .map((d) => {
        // POHODA XML očekává v <inv:sourceDocument><typ:number> číslo původní zálohové faktury
        // (nikoli daňového dokladu k přijaté platbě); u ručního odpočtu bez zálohy element vynecháme.
        const pfNumber =
          d.sourceProformaNumber?.trim() ||
          (d.sourceProformaId ? proformaNumberById.get(d.sourceProformaId)?.trim() : "") ||
          (d.sourceProformaId && !d.sourceTaxDocumentId ? d.sourceNumber?.trim() : "") ||
          "";
        const sourceDocXml = pfNumber
          ? `\n          <inv:sourceDocument>\n            <typ:number>${escXml(pfNumber)}</typ:number>\n          </inv:sourceDocument>`
          : "";
        const vatInfo = mapPohodaVatRate(d.taxRate, d.wasTaxed, inv.duzp || inv.issueDate);
        return `        <inv:invoiceAdvancePaymentItem>${sourceDocXml}
          <inv:quantity>1.000</inv:quantity>
          <inv:payVAT>true</inv:payVAT>
          <inv:rateVAT>${vatInfo.rateVAT}</inv:rateVAT>${vatInfo.percentVatXml}
          <inv:${curTag}>
            <typ:unitPrice>${fmtMoney(-Math.abs(d.totalMinor))}</typ:unitPrice>
            <typ:price>${fmtMoney(-Math.abs(d.baseMinor))}</typ:price>
            <typ:priceVAT>${fmtMoney(-Math.abs(d.vatMinor))}</typ:priceVAT>
            <typ:priceSum>${fmtMoney(-Math.abs(d.totalMinor))}</typ:priceSum>
          </inv:${curTag}>
        </inv:invoiceAdvancePaymentItem>`;
      })
      .join("\n");

    return `  <dat:dataPackItem id="INV-${idx + 1}" version="2.0">
    <inv:invoice version="2.0">
      <inv:invoiceHeader>
        <inv:invoiceType>${invType}</inv:invoiceType>
        <inv:number><typ:numberRequested>${escXml(inv.number)}</typ:numberRequested></inv:number>
        <inv:symVar>${escXml(inv.variableSymbol)}</inv:symVar>${
          inv.originalDocumentNumber
            ? `\n        <inv:originalDocument>${escXml(inv.originalDocumentNumber)}</inv:originalDocument>`
            : ""
        }
        <inv:date>${escXml(inv.issueDate)}</inv:date>${
          showTaxDate ? `\n        <inv:dateTax>${escXml(inv.duzp)}</inv:dateTax>` : ""
        }
        <inv:dateAccounting>${escXml(showTaxDate ? inv.duzp : inv.issueDate)}</inv:dateAccounting>
        <inv:dateDue>${escXml(inv.dueDate)}</inv:dateDue>
        <inv:classificationVAT>
          <typ:ids>${escXml(classVat.ids)}</typ:ids>${
            classVat.classificationVATType
              ? `\n          <typ:classificationVATType>${classVat.classificationVATType}</typ:classificationVATType>`
              : ""
          }
        </inv:classificationVAT>
        <inv:text>${escXml(truncatePohodaText(inv.items[0]?.description || `Faktura ${inv.number}`))}</inv:text>
        <inv:partnerIdentity>
          <typ:address>
            <typ:company>${escXml(inv.customer.name)}</typ:company>
            <typ:city>${escXml(inv.customer.city)}</typ:city>
            <typ:street>${escXml(inv.customer.street)}</typ:street>
            <typ:zip>${escXml(inv.customer.zip)}</typ:zip>
            <typ:ico>${escXml(inv.customer.ico)}</typ:ico>
            <typ:dic>${escXml(inv.customer.dic)}</typ:dic>
          </typ:address>
        </inv:partnerIdentity>${
          inv.orderNumber ? `\n        <inv:numberOrder>${escXml(inv.orderNumber)}</inv:numberOrder>` : ""
        }
        <inv:paymentType>
          <typ:paymentType>${payType}</typ:paymentType>
        </inv:paymentType>${
          inv.constantSymbol ? `\n        <inv:symConst>${escXml(inv.constantSymbol)}</inv:symConst>` : ""
        }${
          inv.specificSymbol ? `\n        <inv:symSpec>${escXml(inv.specificSymbol)}</inv:symSpec>` : ""
        }
      </inv:invoiceHeader>
      <inv:invoiceDetail>
${(() => {
  const { buckets: saleBuckets } = resolveVatBreakdown(inv);
  const isRateChanged = isRateChangedSettlement(inv, saleBuckets);
  if (isRateChanged) {
    const baseDesc = inv.items[0]?.description || `Vyúčtování plnění ${inv.number}`;
    return saleBuckets
      .filter((b) => b.baseMinor !== 0 || b.vatMinor !== 0)
      .map((b) => {
        const lineVatInfo = mapPohodaVatRate(b.rate, b.rate > 0, inv.duzp || inv.issueDate);
        return `        <inv:invoiceItem>
          <inv:text>${escXml(truncatePohodaText(`${baseDesc} (${b.rate} % § 37a)`))}</inv:text>
          <inv:quantity>1.000</inv:quantity>
          <inv:unit>ks</inv:unit>
          <inv:payVAT>false</inv:payVAT>
          <inv:rateVAT>${lineVatInfo.rateVAT}</inv:rateVAT>${lineVatInfo.percentVatXml}
          <inv:${curTag}>
            <typ:unitPrice>${fmtMoney(b.baseMinor)}</typ:unitPrice>
            <typ:price>${fmtMoney(b.baseMinor)}</typ:price>
            <typ:priceVAT>${fmtMoney(b.vatMinor)}</typ:priceVAT>
            <typ:priceSum>${fmtMoney(b.baseMinor + b.vatMinor)}</typ:priceSum>
          </inv:${curTag}>
        </inv:invoiceItem>`;
      })
      .join("\n");
  }
  return inv.items
    .map((it) => {
      const isWithVat = (it.priceType ?? inv.priceType) === "with_vat";
      const rate = inv.vatMode === "standard" && it.taxCategory !== "non_vat" ? it.vatRate : 0;
      const itemClass = pohodaVatClassFor(it.vatClassification, vatMap);
      const lineClass = itemClass
        ? itemClass.ids !== classVat.ids
          ? itemClass
          : null
        : vatRegime === "domestic" && it.taxCategory && it.taxCategory !== "standard"
          ? getPohodaLineClassificationVat(vatStatus, it.taxCategory)
          : null;
      const lineClassXml = lineClass
        ? `\n          <inv:classificationVAT>\n            <typ:ids>${escXml(lineClass.ids)}</typ:ids>${
            lineClass.classificationVATType
              ? `\n            <typ:classificationVATType>${lineClass.classificationVATType}</typ:classificationVATType>`
              : ""
          }\n          </inv:classificationVAT>`
        : "";
      const discountPct = Math.min(100, Math.max(0, Math.round(inv.discountPercent ?? 0)));
      const discountXml =
        discountPct > 0
          ? `\n          <inv:discountPercentage>${discountPct}</inv:discountPercentage>`
          : "";
      const lineVatInfo = mapPohodaVatRate(rate, rate > 0, inv.duzp || inv.issueDate);
      return `        <inv:invoiceItem>
          <inv:text>${escXml(truncatePohodaText(it.description))}</inv:text>
          <inv:quantity>${(it.quantityMilli / 1000).toFixed(3)}</inv:quantity>
          <inv:unit>${escXml(it.unit)}</inv:unit>
          <inv:payVAT>${isWithVat ? "true" : "false"}</inv:payVAT>
          <inv:rateVAT>${lineVatInfo.rateVAT}</inv:rateVAT>${lineVatInfo.percentVatXml}${discountXml}
          <inv:${curTag}>
            <typ:unitPrice>${fmtMoney(it.unitPriceMinor)}</typ:unitPrice>
            <typ:price>${fmtMoney(it.subtotalMinor)}</typ:price>
            <typ:priceVAT>${fmtMoney(it.vatMinor)}</typ:priceVAT>
            <typ:priceSum>${fmtMoney(it.totalMinor)}</typ:priceSum>
          </inv:${curTag}>${lineClassXml}
        </inv:invoiceItem>`;
    })
    .join("\n");
})()}${advanceItemsXml ? `\n${advanceItemsXml}` : ""}
      </inv:invoiceDetail>
      <inv:invoiceSummary>
        <inv:roundingDocument>${inv.roundToWhole ? "math2one" : "none"}</inv:roundingDocument>
${pohodaSummaryXml(inv)}
      </inv:invoiceSummary>
    </inv:invoice>
  </dat:dataPackItem>`;
  });

  // Daňové doklady k přijaté platbě (§ 20a ZDPH) → interní daňový doklad (<int:intDoc>)
  // Zajistí zaúčtování DPH v období přijetí platby bez zdvojení tržeb v knize vydaných faktur.
  const advanceTaxDocsXml = advanceTaxDocs.map((inv, idx) => {
    const vatStatus = normalizeCompanyVatStatus(inv.supplier.vatStatus, inv.supplier.vatPayer);
    const vatRegime: VatRegime =
      inv.vatRegime ??
      deriveRegimeFromLegacyVatMode(inv.vatMode, vatStatus, inv.customer.country, inv.customer.dic);
    const classVat =
      uniformPohodaClass(inv.items, vatMap) ?? getPohodaClassificationVat(vatStatus, vatRegime);
    const { buckets } = resolveVatBreakdown(inv);
    const fx = resolveFxParams(inv);
    const toCzk = (m: number) => convertMinorToCzk(m, fx.currency, fx.rateNumeric, fx.rateAmount);
    const high = { base: 0, vat: 0, sum: 0 };
    const low = { base: 0, vat: 0, sum: 0 };
    const none = { base: 0, vat: 0, sum: 0 };
    const detailItemsXml: string[] = [];
    for (const b of buckets) {
      const baseCzk = typeof b.baseCzkMinor === "number" ? b.baseCzkMinor : toCzk(b.baseMinor);
      const vatCzk = typeof b.vatCzkMinor === "number" ? b.vatCzkMinor : toCzk(b.vatMinor);
      const sumCzk = baseCzk + vatCzk;
      const target = b.rate <= 0 ? none : b.rate >= 18 ? high : low;
      target.base += baseCzk;
      target.vat += vatCzk;
      target.sum += sumCzk;
      if (baseCzk !== 0 || vatCzk !== 0) {
        const mappedRate = mapPohodaVatRate(b.rate, b.rate > 0, inv.duzp, "int");
        detailItemsXml.push(`        <int:intDocItem>
          <int:text>${escXml(truncatePohodaText(`Přijatá záloha ${inv.number} (${b.rate} % DPH)`))}</int:text>
          <int:quantity>1</int:quantity>
          <int:payVAT>false</int:payVAT>
          <int:rateVAT>${mappedRate.rateVAT}</int:rateVAT>${mappedRate.percentVatXml}
          <int:homeCurrency>
            <typ:unitPrice>${fmtMoney(baseCzk)}</typ:unitPrice>
            <typ:price>${fmtMoney(baseCzk)}</typ:price>
            <typ:priceVAT>${fmtMoney(vatCzk)}</typ:priceVAT>
            <typ:priceSum>${fmtMoney(sumCzk)}</typ:priceSum>
          </int:homeCurrency>
        </int:intDocItem>`);
      }
    }

    return `  <dat:dataPackItem id="ATD-${idx + 1}" version="2.0">
    <int:intDoc version="2.0">
      <int:intDocHeader>
        <int:number><typ:numberRequested>${escXml(inv.number)}</typ:numberRequested></int:number>
        <int:symVar>${escXml(inv.variableSymbol)}</int:symVar>
        <int:date>${escXml(inv.issueDate)}</int:date>
        <int:dateTax>${escXml(inv.duzp)}</int:dateTax>
        <int:dateAccounting>${escXml(inv.duzp)}</int:dateAccounting>
        <int:text>${escXml(truncatePohodaText(`Daňový doklad k přijaté platbě ${inv.number}`))}</int:text>
        <int:partnerIdentity>
          <typ:address>
            <typ:company>${escXml(inv.customer.name)}</typ:company>
            <typ:city>${escXml(inv.customer.city)}</typ:city>
            <typ:street>${escXml(inv.customer.street)}</typ:street>
            <typ:zip>${escXml(inv.customer.zip)}</typ:zip>
            <typ:ico>${escXml(inv.customer.ico)}</typ:ico>
            <typ:dic>${escXml(inv.customer.dic)}</typ:dic>
          </typ:address>
        </int:partnerIdentity>
        <int:classificationVAT>
          <typ:ids>${escXml(classVat.ids)}</typ:ids>
        </int:classificationVAT>
      </int:intDocHeader>${
        detailItemsXml.length > 0
          ? `\n      <int:intDocDetail>\n${detailItemsXml.join("\n")}\n      </int:intDocDetail>`
          : ""
      }
      <int:intDocSummary>
        <int:homeCurrency>
          <typ:priceNone>${fmtMoney(none.base)}</typ:priceNone>
          <typ:priceLow>${fmtMoney(low.base)}</typ:priceLow>
          <typ:priceLowVAT>${fmtMoney(low.vat)}</typ:priceLowVAT>
          <typ:priceLowSum>${fmtMoney(low.sum)}</typ:priceLowSum>
          <typ:priceHigh>${fmtMoney(high.base)}</typ:priceHigh>
          <typ:priceHighVAT>${fmtMoney(high.vat)}</typ:priceHighVAT>
          <typ:priceHighSum>${fmtMoney(high.sum)}</typ:priceHighSum>
        </int:homeCurrency>
      </int:intDocSummary>
    </int:intDoc>
  </dat:dataPackItem>`;
  });

  const purchasesXml = (extra?.purchases ?? [])
    .filter((p) => p.status !== "cancelled")
    .map((p, idx) => {
      const purCur = (p.currency || "CZK").trim().toUpperCase();
      const isForeign = purCur !== "CZK";
      const purFx = isForeign
        ? resolveTaxDocHistoricalRate(p, purCur)
        : { historicalRate: 1, historicalRateAmount: 1 };
      const rate = purFx.historicalRate ?? 0;
      const amt = purFx.historicalRateAmount ?? 1;
      const toCzk = (m: number) =>
        isForeign ? convertMinorToCzk(m, purCur, rate, amt) : m;
      const czkSub =
        isForeign && rate <= 0
          ? 0
          : typeof p.subtotalCzkMinor === "number" && (p.subtotalCzkMinor !== 0 || p.subtotalMinor === 0)
            ? p.subtotalCzkMinor
            : toCzk(p.subtotalMinor);
      const czkVat =
        isForeign && rate <= 0
          ? 0
          : typeof p.vatTotalCzkMinor === "number" && (p.vatTotalCzkMinor !== 0 || p.vatTotalMinor === 0)
            ? p.vatTotalCzkMinor
            : toCzk(p.vatTotalMinor);
      const czkTot =
        isForeign && rate <= 0
          ? 0
          : typeof p.totalCzkMinor === "number" && (p.totalCzkMinor !== 0 || p.totalMinor === 0)
            ? p.totalCzkMinor
            : czkSub + czkVat;
      const purRateStr =
        rate > 0
          ? p.exchangeRate && String(p.exchangeRate).trim() !== ""
            ? String(p.exchangeRate).trim().replace(",", ".")
            : rate.toFixed(3)
          : "0";

      // Rozpad DPH přijatých faktur ze skutečně uložených částek položek (zachovává `with_vat` i slevy).
      // U cizí měny sčítáme základ/DPH po sazbách nejprve v měně dokladu a teprve součty sazeb převádíme
      // do CZK, aby se nehromadily 1haléřové zaokrouhlovací chyby napříč drobnými položkami.
      let noneBase = 0;
      let lowBase = 0;
      let lowVat = 0;
      let highBase = 0;
      let highVat = 0;
      let parsedFromItems = false;
      const purRateBuckets = new Map<
        number,
        { baseDoc: number; vatDoc: number; baseCzk: number; vatCzk: number }
      >();

      if (p.vatMode !== "non_vat" && p.vatMode !== "reverse_charge" && p.itemsJson) {
        try {
          const parsedItems = JSON.parse(p.itemsJson) as Array<{
            quantityMilli?: number;
            unitPriceMinor?: number;
            priceType?: string;
            vatRate?: number;
            subtotalMinor?: number;
            vatMinor?: number;
            totalMinor?: number;
          }>;
          if (Array.isArray(parsedItems) && parsedItems.length > 0) {
            const hasStoredLineTotals = parsedItems.every(
              (it) => typeof it.subtotalMinor === "number" && typeof it.vatMinor === "number",
            );
            if (hasStoredLineTotals) {
              for (const it of parsedItems) {
                const r = typeof it.vatRate === "number" ? it.vatRate : 21;
                const cur = purRateBuckets.get(r) ?? { baseDoc: 0, vatDoc: 0, baseCzk: 0, vatCzk: 0 };
                cur.baseDoc += it.subtotalMinor!;
                cur.vatDoc += it.vatMinor!;
                purRateBuckets.set(r, cur);
              }
              for (const sums of purRateBuckets.values()) {
                sums.baseCzk = toCzk(sums.baseDoc);
                sums.vatCzk = toCzk(sums.vatDoc);
              }
            } else {
              const calc = calculateInvoiceTotals({
                items: parsedItems.map((it) => ({
                  quantityMilli: it.quantityMilli ?? 1000,
                  unitPriceMinor: it.unitPriceMinor ?? 0,
                  priceType: it.priceType === "with_vat" ? "with_vat" : "without_vat",
                  vatRate: it.vatRate ?? 21,
                })),
                vatMode: "standard",
                roundToWhole: false,
                currency: purCur,
                exchangeRate: rate,
                exchangeRateAmount: amt,
              });
              for (const b of calc.vatBreakdown) {
                const cur = purRateBuckets.get(b.rate) ?? { baseDoc: 0, vatDoc: 0, baseCzk: 0, vatCzk: 0 };
                cur.baseDoc += b.baseMinor;
                cur.vatDoc += b.vatMinor;
                cur.baseCzk += b.baseCzkMinor;
                cur.vatCzk += b.vatCzkMinor;
                purRateBuckets.set(b.rate, cur);
              }
            }
            // Obrana do hloubky: pokud hlavička dobropisu je záporná a starší itemsJson měly kladné ceny, znaménko otočíme
            const sumDocBase = [...purRateBuckets.values()].reduce((s, v) => s + v.baseDoc, 0);
            if (p.subtotalMinor < 0 && sumDocBase > 0) {
              for (const sums of purRateBuckets.values()) {
                sums.baseDoc = -sums.baseDoc;
                sums.vatDoc = -sums.vatDoc;
                sums.baseCzk = -sums.baseCzk;
                sums.vatCzk = -sums.vatCzk;
              }
            }
            // Dorovnání 1–2haléřového zaokrouhlovacího rozdílu vůči uložené hlavičce CZK
            if ((!isForeign || rate > 0) && purRateBuckets.size > 0) {
              const alignedDocBase = [...purRateBuckets.values()].reduce((s, v) => s + v.baseDoc, 0);
              const alignedDocVat = [...purRateBuckets.values()].reduce((s, v) => s + v.vatDoc, 0);
              if (alignedDocBase === p.subtotalMinor) {
                const sumBaseCzk = [...purRateBuckets.values()].reduce((s, v) => s + v.baseCzk, 0);
                const baseDiff = czkSub - sumBaseCzk;
                if (baseDiff !== 0) {
                  let bestEntry: { baseCzk: number; vatCzk: number } | null = null;
                  let bestMag = -1;
                  for (const sums of purRateBuckets.values()) {
                    if (Math.abs(sums.baseCzk) > bestMag) {
                      bestMag = Math.abs(sums.baseCzk);
                      bestEntry = sums;
                    }
                  }
                  if (bestEntry) bestEntry.baseCzk += baseDiff;
                }
              }
              if (alignedDocVat === p.vatTotalMinor) {
                const sumVatCzk = [...purRateBuckets.values()].reduce((s, v) => s + v.vatCzk, 0);
                const vatDiff = czkVat - sumVatCzk;
                if (vatDiff !== 0) {
                  let bestTaxed: { baseCzk: number; vatCzk: number } | null = null;
                  let bestMag = -1;
                  for (const [r, sums] of purRateBuckets.entries()) {
                    if (r > 0 && Math.abs(sums.vatCzk) > bestMag) {
                      bestMag = Math.abs(sums.vatCzk);
                      bestTaxed = sums;
                    }
                  }
                  if (bestTaxed) bestTaxed.vatCzk += vatDiff;
                }
              }
            }
            for (const [r, sums] of purRateBuckets.entries()) {
              if (r <= 0) {
                noneBase += sums.baseCzk;
              } else if (r >= 18) {
                highBase += sums.baseCzk;
                highVat += sums.vatCzk;
              } else {
                lowBase += sums.baseCzk;
                lowVat += sums.vatCzk;
              }
            }
            parsedFromItems = true;
          }
        } catch {
          parsedFromItems = false;
        }
      }

      if (!parsedFromItems) {
        if (p.vatMode === "non_vat" || p.vatMode === "reverse_charge" || czkVat === 0) {
          noneBase = czkSub !== 0 ? czkSub : czkTot;
        } else {
          const ratio = czkSub !== 0 ? Math.abs(czkVat / czkSub) : 0.21;
          if (ratio < 0.18) {
            lowBase = czkSub;
            lowVat = czkVat;
          } else {
            highBase = czkSub;
            highVat = czkVat;
          }
        }
      }
      const lowSum = lowBase + lowVat;
      const highSum = highBase + highVat;

      // Pokud přijatá faktura obsahuje historické sazby DPH (např. 15 % nebo 10 % po 1. 1. 2024),
      // vypíšeme detailní řádky s přesným `rateVAT` + `percentVAT`, aby nedošlo k jejich slití v souhrnu.
      const purDetailItemsXml: string[] = [];
      const hasHistoricalPurRate = [...purRateBuckets.keys()].some(
        (r) => mapPohodaVatRate(r, r > 0, p.duzp || p.issueDate).percentVatXml !== "",
      );
      // Různé členění na jednom dokladu (např. plný a krácený odpočet) nejde vyjádřit hlavičkou,
      // sazby se proto rozepíší i podle členění. Součty sazeb zůstávají stejné.
      const purItems = purchaseLines(p);
      const purHeaderClass = uniformPohodaClass(purItems, vatMap);
      const hasMixedClassification = new Set(purItems.map((it) => it.vatClassification ?? "")).size > 1;
      if (hasMixedClassification && purRateBuckets.size === 0) {
        purRateBuckets.set(0, {
          baseDoc: p.subtotalMinor !== 0 ? p.subtotalMinor : p.totalMinor,
          vatDoc: 0,
          baseCzk: noneBase,
          vatCzk: 0,
        });
      }
      if (hasHistoricalPurRate || hasMixedClassification) {
        const purItemCurTag = isForeign ? "foreignCurrency" : "homeCurrency";
        const purLines = [...purRateBuckets.entries()]
          .sort((a, b) => b[0] - a[0])
          .flatMap(([r, sums]) =>
            hasMixedClassification
              ? splitByClassification(
                  sums,
                  // Přenesení a doklad bez DPH má jediný součet bez sazby, dělí se mezi všechny položky.
                  purRateBuckets.size === 1 ? purItems : purItems.filter((it) => it.vatRate === r),
                  toCzk,
                ).map((part) => ({ r, ...part }))
              : [{ r, sums, code: null as string | null }],
          );
        for (const { r, sums, code } of purLines) {
          const partClass = pohodaVatClassFor(code, vatMap);
          const partClassXml =
            partClass && partClass.ids !== purHeaderClass?.ids
              ? `\n          ${pohodaClassXml("inv", partClass, "          ")}`
              : "";
          const itemBase = isForeign ? sums.baseDoc : sums.baseCzk;
          const itemVat = isForeign ? sums.vatDoc : sums.vatCzk;
          if (itemBase === 0 && itemVat === 0) continue;
          const mappedRate = mapPohodaVatRate(r, r > 0, p.duzp || p.issueDate);
          purDetailItemsXml.push(`        <inv:invoiceItem>
          <inv:text>${escXml(truncatePohodaText(`${p.description || p.number} (${r} % DPH)`))}</inv:text>
          <inv:quantity>1.000</inv:quantity>
          <inv:payVAT>false</inv:payVAT>
          <inv:rateVAT>${mappedRate.rateVAT}</inv:rateVAT>${mappedRate.percentVatXml}
          <inv:${purItemCurTag}>
            <typ:unitPrice>${fmtMoney(itemBase)}</typ:unitPrice>
            <typ:price>${fmtMoney(itemBase)}</typ:price>
            <typ:priceVAT>${fmtMoney(itemVat)}</typ:priceVAT>
            <typ:priceSum>${fmtMoney(itemBase + itemVat)}</typ:priceSum>
          </inv:${purItemCurTag}>${partClassXml}
        </inv:invoiceItem>`);
        }
      }

      return `  <dat:dataPackItem id="PUR-${idx + 1}" version="2.0">
    <inv:invoice version="2.0">
      <inv:invoiceHeader>
        <inv:invoiceType>receivedInvoice</inv:invoiceType>
        <inv:number><typ:numberRequested>${escXml(p.number)}</typ:numberRequested></inv:number>
        <inv:symVar>${escXml(p.variableSymbol)}</inv:symVar>${
          p.externalNumber
            ? `\n        <inv:originalDocument>${escXml(p.externalNumber)}</inv:originalDocument>`
            : ""
        }
        <inv:date>${escXml(p.receivedDate)}</inv:date>
        <inv:dateTax>${escXml(p.duzp)}</inv:dateTax>
        <inv:dateAccounting>${escXml(p.duzp)}</inv:dateAccounting>
        <inv:dateDue>${escXml(p.dueDate)}</inv:dateDue>${
          purHeaderClass ? `\n        ${pohodaClassXml("inv", purHeaderClass, "        ")}` : ""
        }
        <inv:text>${escXml(truncatePohodaText(p.description || `Přijatá faktura ${p.number}`))}</inv:text>
        <inv:partnerIdentity>
          <typ:address>
            <typ:company>${escXml(p.supplier.name)}</typ:company>
            <typ:city>${escXml(p.supplier.city ?? "")}</typ:city>
            <typ:street>${escXml(p.supplier.street ?? "")}</typ:street>
            <typ:zip>${escXml(p.supplier.zip ?? "")}</typ:zip>
            <typ:ico>${escXml(p.supplier.ico ?? "")}</typ:ico>
            <typ:dic>${escXml(p.supplier.dic ?? "")}</typ:dic>
          </typ:address>
        </inv:partnerIdentity>
      </inv:invoiceHeader>${
        purDetailItemsXml.length > 0
          ? `\n      <inv:invoiceDetail>\n${purDetailItemsXml.join("\n")}\n      </inv:invoiceDetail>`
          : ""
      }
      <inv:invoiceSummary>
        <inv:homeCurrency>
          <typ:priceNone>${fmtMoney(noneBase)}</typ:priceNone>
          <typ:priceLow>${fmtMoney(lowBase)}</typ:priceLow>
          <typ:priceLowVAT>${fmtMoney(lowVat)}</typ:priceLowVAT>
          <typ:priceLowSum>${fmtMoney(lowSum)}</typ:priceLowSum>
          <typ:priceHigh>${fmtMoney(highBase)}</typ:priceHigh>
          <typ:priceHighVAT>${fmtMoney(highVat)}</typ:priceHighVAT>
          <typ:priceHighSum>${fmtMoney(highSum)}</typ:priceHighSum>
        </inv:homeCurrency>${
          isForeign
            ? `\n        <inv:foreignCurrency>\n          <typ:currency><typ:ids>${escXml(purCur)}</typ:ids></typ:currency>\n          <typ:rate>${escXml(purRateStr)}</typ:rate>\n          <typ:amount>${amt}</typ:amount>\n          <typ:priceSum>${fmtMoney(p.totalMinor)}</typ:priceSum>\n        </inv:foreignCurrency>`
            : ""
        }
      </inv:invoiceSummary>
    </inv:invoice>
  </dat:dataPackItem>`;
    });

  // Pokladní doklady: vynecháme stornované a ty, které jsou již vazbou k faktuře nebo nákupu (zamezení zdvojení).
  // Správné Stormware XSD pořadí: voucherType → cashAccount → number → date → text → partnerIdentity;
  // a v homeCurrency: priceNone → priceLow → priceLowVAT → priceLowSum → priceHigh → priceHighVAT → priceHighSum!
  const vouchersXml = (extra?.cashVouchers ?? [])
    .filter((v) => v.status !== "cancelled" && !v.invoiceId && !v.purchaseId)
    .map((v, idx) => {
      const cur = (v.currency || "CZK").trim().toUpperCase();
      const isForeign = cur !== "CZK";
      const vFx = isForeign
        ? resolveTaxDocHistoricalRate(v, cur)
        : { historicalRate: 1, historicalRateAmount: 1 };
      const rate = vFx.historicalRate ?? 0;
      const amt = vFx.historicalRateAmount ?? 1;
      const toCzk = (m: number) => (isForeign ? convertMinorToCzk(m, cur, rate, amt) : m);
      const cashAccountId = (v.cashAccountIds || (cur === "CZK" ? "POKLADNA" : `POK-${cur}`)).slice(0, 10).trim();
      const vchItemCurTag = isForeign ? "foreignCurrency" : "homeCurrency";
      const vRateStr = rate > 0 ? String(rate) : "0";

      // Vícesazbové pokladní doklady (např. iDoklad 0 % + 21 % nebo 21 % + 12 %) rozpadneme do
      // jednotlivých pásem POHODA (`priceNone`, `priceLow`, `priceHigh`) a vypíšeme detailní řádky.
      const vchBuckets = new Map<
        number,
        { baseDoc: number; vatDoc: number; baseCzk: number; vatCzk: number }
      >();
      let parsedVoucherItems = false;
      if (v.itemsJson && v.itemsJson.trim()) {
        try {
          const rawItems = JSON.parse(v.itemsJson) as Array<{
            vatRate?: number;
            subtotalMinor?: number;
            vatMinor?: number;
            totalMinor?: number;
          }>;
          if (Array.isArray(rawItems) && rawItems.length > 0) {
            for (const it of rawItems) {
              const r = typeof it.vatRate === "number" ? it.vatRate : 0;
              const sub = typeof it.subtotalMinor === "number" ? it.subtotalMinor : (it.totalMinor ?? 0);
              const vat = typeof it.vatMinor === "number" ? it.vatMinor : 0;
              if (sub === 0 && vat === 0) continue;
              const curB = vchBuckets.get(r) ?? { baseDoc: 0, vatDoc: 0, baseCzk: 0, vatCzk: 0 };
              curB.baseDoc += sub;
              curB.vatDoc += vat;
              vchBuckets.set(r, curB);
            }
            if (vchBuckets.size > 0) {
              // Ověříme soulad položek s celkovou částkou hlavičky (`v.amountMinor`):
              // drobný zaokrouhlovací rozdíl (<= 2 haléře) dorovnáme do dominantního pásma;
              // při větším rozporu (např. starší neúplné itemsJson) bezpečně použijeme hlavičku.
              const sumItemsDoc = [...vchBuckets.values()].reduce(
                (acc, s) => acc + s.baseDoc + s.vatDoc,
                0,
              );
              const headerDiff = v.amountMinor - sumItemsDoc;
              if (Math.abs(headerDiff) <= 2) {
                if (headerDiff !== 0) {
                  let best: { baseDoc: number; vatDoc: number; baseCzk: number; vatCzk: number } | null = null;
                  let bestMag = -1;
                  for (const sums of vchBuckets.values()) {
                    const mag = Math.abs(sums.baseDoc + sums.vatDoc);
                    if (mag > bestMag) {
                      bestMag = mag;
                      best = sums;
                    }
                  }
                  if (best) best.baseDoc += headerDiff;
                }
                for (const sums of vchBuckets.values()) {
                  sums.baseCzk = toCzk(sums.baseDoc);
                  sums.vatCzk = toCzk(sums.vatDoc);
                }
                parsedVoucherItems = true;
              } else {
                vchBuckets.clear();
              }
            }
          }
        } catch {
          parsedVoucherItems = false;
        }
      }

      if (!parsedVoucherItems) {
        let vr = v.vatRate ?? 0;
        let rawSub =
          vr <= 0 && (v.subtotalMinor ?? 0) === 0 && v.amountMinor !== 0
            ? v.amountMinor
            : (v.subtotalMinor ?? v.amountMinor);
        const rawVat = v.vatMinor ?? 0;
        if (vr <= 0 && rawVat > 0) {
          vr = rawSub > 0 && rawVat / rawSub >= 0.18 ? 21 : 12;
        }
        const effectiveVat = vr <= 0 ? 0 : rawVat;
        const headerDiff = v.amountMinor - (rawSub + effectiveVat);
        if (headerDiff !== 0) {
          rawSub += headerDiff;
        }
        vchBuckets.set(vr, {
          baseDoc: rawSub,
          vatDoc: effectiveVat,
          baseCzk: toCzk(rawSub),
          vatCzk: toCzk(effectiveVat),
        });
      }

      let noneBaseCzk = 0;
      let lowBaseCzk = 0;
      let lowVatCzk = 0;
      let highBaseCzk = 0;
      let highVatCzk = 0;
      for (const [r, sums] of vchBuckets.entries()) {
        if (r <= 0) {
          noneBaseCzk += sums.baseCzk + sums.vatCzk;
        } else if (r >= 18) {
          highBaseCzk += sums.baseCzk;
          highVatCzk += sums.vatCzk;
        } else {
          lowBaseCzk += sums.baseCzk;
          lowVatCzk += sums.vatCzk;
        }
      }
      const lowSumCzk = lowBaseCzk + lowVatCzk;
      const highSumCzk = highBaseCzk + highVatCzk;

      const sortedVchEntries = [...vchBuckets.entries()].sort((a, b) => b[0] - a[0]);
      const needsVoucherDetail =
        sortedVchEntries.length > 1 ||
        sortedVchEntries.some(([r]) => mapPohodaVatRate(r, r > 0, v.issuedAt, "vch").percentVatXml !== "");
      const vchDetailXml = needsVoucherDetail
        ? `\n      <vch:voucherDetail>\n${sortedVchEntries
            .filter(([, sums]) => sums.baseDoc !== 0 || sums.vatDoc !== 0)
            .map(([r, sums]) => {
              const info = mapPohodaVatRate(r, r > 0, v.issuedAt, "vch");
              const itemSub = isForeign ? sums.baseDoc : sums.baseCzk;
              const itemVat = isForeign ? sums.vatDoc : sums.vatCzk;
              const itemTot = itemSub + itemVat;
              const label =
                sortedVchEntries.length > 1
                  ? `${v.description || v.number} (${r} % DPH)`
                  : v.description || v.number;
              return `        <vch:voucherItem>\n          <vch:text>${escXml(truncatePohodaText(label))}</vch:text>\n          <vch:quantity>1</vch:quantity>\n          <vch:payVAT>false</vch:payVAT>\n          <vch:rateVAT>${info.rateVAT}</vch:rateVAT>${info.percentVatXml}\n          <vch:${vchItemCurTag}>\n            <typ:unitPrice>${fmtMoney(itemSub)}</typ:unitPrice>\n            <typ:price>${fmtMoney(itemSub)}</typ:price>\n            <typ:priceVAT>${fmtMoney(itemVat)}</typ:priceVAT>\n            <typ:priceSum>${fmtMoney(itemTot)}</typ:priceSum>\n          </vch:${vchItemCurTag}>\n        </vch:voucherItem>`;
            })
            .join("\n")}\n      </vch:voucherDetail>`
        : "";

      return `  <dat:dataPackItem id="VCH-${idx + 1}" version="2.0">
    <vch:voucher version="2.0">
      <vch:voucherHeader>
        <vch:voucherType>${v.direction === "out" ? "expense" : "receipt"}</vch:voucherType>
        <vch:cashAccount><typ:ids>${escXml(cashAccountId)}</typ:ids></vch:cashAccount>
        <vch:number><typ:numberRequested>${escXml(v.number)}</typ:numberRequested></vch:number>
        <vch:date>${escXml(v.issuedAt)}</vch:date>
        <vch:text>${escXml(truncatePohodaText(v.description))}</vch:text>
        <vch:partnerIdentity>
          <typ:address>
            <typ:company>${escXml(v.counterpartyName)}</typ:company>
          </typ:address>
        </vch:partnerIdentity>
      </vch:voucherHeader>${vchDetailXml}
      <vch:voucherSummary>
        <vch:homeCurrency>
          <typ:priceNone>${fmtMoney(noneBaseCzk)}</typ:priceNone>
          <typ:priceLow>${fmtMoney(lowBaseCzk)}</typ:priceLow>
          <typ:priceLowVAT>${fmtMoney(lowVatCzk)}</typ:priceLowVAT>
          <typ:priceLowSum>${fmtMoney(lowSumCzk)}</typ:priceLowSum>
          <typ:priceHigh>${fmtMoney(highBaseCzk)}</typ:priceHigh>
          <typ:priceHighVAT>${fmtMoney(highVatCzk)}</typ:priceHighVAT>
          <typ:priceHighSum>${fmtMoney(highSumCzk)}</typ:priceHighSum>
        </vch:homeCurrency>${
          isForeign
            ? `\n        <vch:foreignCurrency>\n          <typ:currency><typ:ids>${escXml(cur)}</typ:ids></typ:currency>\n          <typ:rate>${escXml(vRateStr)}</typ:rate>\n          <typ:amount>${amt}</typ:amount>\n          <typ:priceSum>${fmtMoney(v.amountMinor)}</typ:priceSum>\n        </vch:foreignCurrency>`
            : ""
        }
      </vch:voucherSummary>
    </vch:voucher>
  </dat:dataPackItem>`;
    });

  const allItemsXml = [...salesXml, ...advanceTaxDocsXml, ...purchasesXml, ...vouchersXml].join("\n");

  return `<?xml version="1.0" encoding="utf-8"?>
<dat:dataPack id="manymi-export" ico="${escXml(companyIco)}" application="Manymi" version="2.0" note="Export účetních dokladů z Manymi"
  xmlns:dat="http://www.stormware.cz/schema/version_2/data.xsd"
  xmlns:inv="http://www.stormware.cz/schema/version_2/invoice.xsd"
  xmlns:int="http://www.stormware.cz/schema/version_2/intDoc.xsd"
  xmlns:vch="http://www.stormware.cz/schema/version_2/voucher.xsd"
  xmlns:typ="http://www.stormware.cz/schema/version_2/type.xsd">
${allItemsXml}
</dat:dataPack>
`;
}

/**
 * Generuje CSV export (UTF-8 s BOM, oddělovač středník pro český Excel)
 * včetně přepočtu do Kč a daňového režimu.
 */
export function buildInvoicesCsv(list: ExportableInvoice[]): string {
  const header = [
    "Číslo",
    "Typ",
    "Stav",
    "Režim DPH",
    "Odběratel",
    "IČO",
    "DIČ",
    "Vystaveno",
    "DUZP",
    "Splatnost",
    "VS",
    "Měna",
    "Kurz",
    "Základ",
    "DPH",
    "Celkem",
    "DPH (CZK)",
    "Celkem (CZK)",
    "Uhrazeno",
  ].join(";");

  const rows = list.map((inv) => {
    const fx = resolveFxParams(inv);
    const { buckets } = resolveVatBreakdown(inv);
    const hasTaxedAdvances = buckets.some((b) => b.alreadyClaimedTotalMinor !== 0);
    // U vyúčtovací faktury se zdaněnými zálohami (§ 37a ZDPH) exportujeme rozdílový základ
    // a rozdílovou DPH (stejně jako POHODA XML), aby se zdaněné zálohy neduplikovaly s DDP řádky.
    const exportBaseMinor =
      hasTaxedAdvances && buckets.length > 0
        ? buckets.reduce((a, b) => a + b.differenceBaseMinor, 0)
        : inv.subtotalMinor;
    const exportVatMinor =
      hasTaxedAdvances && buckets.length > 0
        ? buckets.reduce((a, b) => a + b.differenceVatMinor, 0)
        : inv.vatTotalMinor;
    // Sjednocený CZK součet DPH (včetně § 37a odst. 3 LIFO historických kurzů u přeplacených cizích záloh)
    const vatCzk =
      buckets.length > 0
        ? buckets.reduce((a, b) => a + b.differenceVatCzkMinor, 0)
        : convertMinorToCzk(exportVatMinor, fx.currency, fx.rateNumeric, fx.rateAmount);
    const totalCzk = convertMinorToCzk(inv.totalMinor, fx.currency, fx.rateNumeric, fx.rateAmount);
    return [
      inv.number,
      inv.docType,
      inv.status,
      inv.vatRegime ?? inv.vatMode,
      inv.customer.name,
      inv.customer.ico,
      inv.customer.dic,
      inv.issueDate,
      inv.duzp,
      inv.dueDate,
      inv.variableSymbol,
      fx.currency,
      fx.isForeign ? `${fx.rateAmount}:${fx.rateStr}` : "1",
      (exportBaseMinor / 100).toFixed(2).replace(".", ","),
      (exportVatMinor / 100).toFixed(2).replace(".", ","),
      (inv.totalMinor / 100).toFixed(2).replace(".", ","),
      (vatCzk / 100).toFixed(2).replace(".", ","),
      (totalCzk / 100).toFixed(2).replace(".", ","),
      (inv.paidMinor / 100).toFixed(2).replace(".", ","),
    ]
      .map(escCsv)
      .join(";");
  });

  return `\uFEFF${header}\n${rows.join("\n")}\n`;
}
