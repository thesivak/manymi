import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildEpcSepaQr,
  buildSpayd,
  czechAccountToIban,
  extractVariableSymbol,
  isNonCzechEuVatId,
  parseEmailRecipients,
  stripDepositPrefixFromItemDescription,
  validateBankAccountInput,
  validateCzechBankAccount,
  validateDic,
  validateIban,
} from "../czech";
import { suggestBankMatch } from "../bank-matching";
import {
  buildVatBreakdownSnapshot,
  calculateInvoiceTotals,
  convertMinorToCzk,
  findAmbiguousAdvanceTargetRates,
  resolveAdvanceDeductionCzk,
  resolveInvoiceOutputVatCzkMinor,
  resolveStoredCzkMinor,
  resolveTaxDocHistoricalRate,
} from "../money";
import { parseCnbDailyText } from "../cnb";
import {
  buildInvoicesCsv,
  buildIsdocXml,
  buildPohodaXml,
  type ExportableInvoice,
} from "../exports";
import {
  defaultLineTaxCategoryForRegime,
  PDP_SUBJECT_CODES,
  validateForIssue,
} from "../tax";
import { evaluateDailyCashLimit } from "../cash-limit";
import { generateInvoicePdfBuffer } from "../../pdf/invoice-pdf";
import { isBankAccountPublished, parseAdisSoapXml } from "../adis-vies";
import { extractDocumentMetadata } from "../bank-and-inbox";
import { checkBankPairing, invoicePaymentEligibility } from "../settlement";
import { requireWriteAccess } from "../../permissions";

const XSD_PATH = path.resolve(__dirname, "schemas/isdoc-invoice-6.0.2.xsd");

function validateIsdocAgainstXsd(xml: string): void {
  const tmpFile = path.join(
    os.tmpdir(),
    `manymi-isdoc-${Date.now()}-${Math.random().toString(36).slice(2)}.isdoc`,
  );
  fs.writeFileSync(tmpFile, xml, "utf8");
  try {
    execFileSync("xmllint", ["--noout", "--schema", XSD_PATH, tmpFile], {
      stdio: "pipe",
      encoding: "utf8",
    });
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

async function inspectPdf(buf: Buffer): Promise<{ numPages: number; text: string }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buf),
    useSystemFonts: true,
    disableFontFace: true,
  });
  const doc = await loadingTask.promise;
  let fullText = "";
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    fullText +=
      "\n" +
      content.items
        .map((it) => ("str" in it ? it.str : ""))
        .join(" ");
  }
  const numPages = doc.numPages;
  await loadingTask.destroy();
  return { numPages, text: fullText };
}

const SUPPLIER_VAT = {
  name: "Manymi Studio s.r.o.",
  ico: "08765430",
  dic: "CZ08765430",
  vatPayer: true,
  vatStatus: "vat_payer" as const,
  street: "Karlínské náměstí 12",
  city: "Praha",
  zip: "186 00",
  country: "Česká republika",
  email: "fakturace@manymi.cz",
  phone: "+420 777 000 111",
  registryNote: "Zapsána v OR u MS v Praze, oddíl C, vložka 123456",
};

const CUSTOMER_CZ = {
  name: "Alza.cz a.s.",
  ico: "27082440",
  dic: "CZ27082440",
  vatPayer: true,
  street: "Jankovcova 1522/53",
  city: "Praha 7",
  zip: "170 00",
  country: "Česká republika",
  email: "faktury@alza.cz",
};

const CUSTOMER_DE = {
  name: "Acme GmbH",
  ico: "",
  dic: "DE123456789",
  vatPayer: true,
  street: "Friedrichstraße 42",
  city: "Berlin",
  zip: "10117",
  country: "Německo",
  email: "billing@acme.de",
};

const BANK_CZ = {
  label: "Fio CZK",
  accountNumber: "2000145399/2010",
  iban: czechAccountToIban("2000145399/2010"),
  swift: "FIOBCZPPXXX",
};

function makeSampleExportInvoice(overrides: Partial<ExportableInvoice> = {}): ExportableInvoice {
  const items = [
    {
      description: "Vývoj webové aplikace",
      quantityMilli: 1000,
      unit: "ks",
      unitPriceMinor: 100000,
      priceType: "without_vat" as const,
      vatRate: 21,
      taxCategory: "standard" as const,
      subtotalMinor: 100000,
      vatMinor: 21000,
      totalMinor: 121000,
    },
  ];
  return {
    id: "11111111-1111-4111-8111-111111111111",
    docType: "invoice",
    number: "2026-0001",
    status: "issued",
    issueDate: "2026-03-15",
    duzp: "2026-03-15",
    dueDate: "2026-03-29",
    paymentMethod: "bank_transfer",
    variableSymbol: "20260001",
    constantSymbol: "0308",
    specificSymbol: "",
    orderNumber: "OBJ-42",
    discountPercent: 0,
    currency: "CZK",
    exchangeRate: "1",
    exchangeRateAmount: 1,
    exchangeRateDate: null,
    exchangeRateMilli: 1000,
    priceType: "without_vat",
    proformaDeductionMinor: 0,
    vatMode: "standard",
    vatRegime: "domestic",
    pdpCode: "",
    roundToWhole: false,
    subtotalMinor: 100000,
    vatTotalMinor: 21000,
    roundingMinor: 0,
    totalMinor: 121000,
    paidMinor: 0,
    supplier: SUPPLIER_VAT,
    customer: CUSTOMER_CZ,
    bank: BANK_CZ,
    items,
    ...overrides,
  };
}

describe("ISDOC 6.0.2 XSD validace (oficiální schéma xmllint)", () => {
  it("validuje standardní CZK fakturu se slevou a smíšenými sazbami (21 %, 12 %, 0 % knihy § 71i)", () => {
    const rawItems = [
      { description: "Konzultace", quantityMilli: 2000, unit: "hod", unitPriceMinor: 150000, vatRate: 21, taxCategory: "standard" as const },
      { description: "Tisk manuálu", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50000, vatRate: 12, taxCategory: "standard" as const },
      { description: "Odborná kniha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 40000, vatRate: 0, taxCategory: "exempt_books_71i" as const },
    ];
    const totals = calculateInvoiceTotals({
      items: rawItems,
      vatMode: "standard",
      vatRegime: "domestic",
      roundToWhole: false,
      discountPercent: 10,
      currency: "CZK",
    });
    const inv = makeSampleExportInvoice({
      discountPercent: 10,
      subtotalMinor: totals.subtotalMinor,
      vatTotalMinor: totals.vatTotalMinor,
      totalMinor: totals.totalMinor,
      vatBreakdownJson: JSON.stringify(
        buildVatBreakdownSnapshot(totals, {
          currency: "CZK",
          exchangeRate: "1",
          exchangeRateAmount: 1,
          exchangeRateDate: null,
        }),
      ),
      items: rawItems.map((it, i) => ({
        ...it,
        subtotalMinor: totals.items[i].subtotalMinor,
        vatMinor: totals.items[i].vatMinor,
        totalMinor: totals.items[i].totalMinor,
      })),
    });
    const xml = buildIsdocXml(inv);
    validateIsdocAgainstXsd(xml);
    expect(xml).toContain("<DocumentType>1</DocumentType>");
  });

  it("validuje cizoměnovou EUR fakturu s duálními *Curr i CZK částkami", () => {
    const totals = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 21 }],
      vatMode: "standard",
      vatRegime: "domestic",
      roundToWhole: false,
      currency: "EUR",
      exchangeRate: 25.125,
      exchangeRateAmount: 1,
    });
    const inv = makeSampleExportInvoice({
      currency: "EUR",
      exchangeRate: "25.125",
      exchangeRateAmount: 1,
      exchangeRateDate: "2026-03-15",
      exchangeRateMilli: 25125,
      subtotalMinor: totals.subtotalMinor,
      vatTotalMinor: totals.vatTotalMinor,
      totalMinor: totals.totalMinor,
      vatBreakdownJson: JSON.stringify(
        buildVatBreakdownSnapshot(totals, {
          currency: "EUR",
          exchangeRate: "25.125",
          exchangeRateAmount: 1,
          exchangeRateDate: "2026-03-15",
        }),
      ),
      items: [
        {
          description: "Licence",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 100000,
          vatRate: 21,
          subtotalMinor: totals.items[0].subtotalMinor,
          vatMinor: totals.items[0].vatMinor,
          totalMinor: totals.items[0].totalMinor,
        },
      ],
    });
    const xml = buildIsdocXml(inv);
    validateIsdocAgainstXsd(xml);
    expect(xml).toContain("<ForeignCurrencyCode>EUR</ForeignCurrencyCode>");
    expect(xml).toContain("<CurrRate>25.125</CurrRate>");
    expect(xml).toContain("<TaxExclusiveAmountCurr>1000.00</TaxExclusiveAmountCurr>");
    expect(xml).toContain("<TaxExclusiveAmount>25125.00</TaxExclusiveAmount>");
  });

  it("validuje tuzemské PDP § 92a (kód 4 — stavební práce)", () => {
    const inv = makeSampleExportInvoice({
      vatMode: "reverse_charge",
      vatRegime: "domestic_rc_92a",
      pdpCode: "4",
      subtotalMinor: 500000,
      vatTotalMinor: 0,
      totalMinor: 500000,
      items: [
        {
          description: "Elektroinstalace budovy",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 500000,
          vatRate: 0,
          taxCategory: "domestic_rc_92a",
          subtotalMinor: 500000,
          vatMinor: 0,
          totalMinor: 500000,
        },
      ],
    });
    const xml = buildIsdocXml(inv);
    validateIsdocAgainstXsd(xml);
    expect(xml).toContain("<LocalReverseChargeCode>4</LocalReverseChargeCode>");
  });

  it("validuje EU B2B službu (§ 9 odst. 1 — Německo)", () => {
    const inv = makeSampleExportInvoice({
      customer: CUSTOMER_DE,
      currency: "EUR",
      exchangeRate: "25.00",
      exchangeRateAmount: 1,
      exchangeRateMilli: 25000,
      vatMode: "reverse_charge",
      vatRegime: "eu_service_rc",
      subtotalMinor: 200000,
      vatTotalMinor: 0,
      totalMinor: 200000,
      items: [
        {
          description: "Software engineering",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 200000,
          vatRate: 0,
          taxCategory: "eu_service_rc",
          subtotalMinor: 200000,
          vatMinor: 0,
          totalMinor: 200000,
        },
      ],
    });
    const xml = buildIsdocXml(inv);
    validateIsdocAgainstXsd(xml);
    expect(xml).toContain("<IdentificationCode>DE</IdentificationCode>");
  });

  it("validuje dobropis (DocumentType 2), vrubopis (3), zálohu (4), DD k platbě (5) a prodejku (7)", () => {
    const creditNote = makeSampleExportInvoice({
      docType: "credit_note",
      number: "DOB2026-0001",
      originalDocumentNumber: "2026-0001",
      originalDuzp: "2026-03-01",
      subtotalMinor: -100000,
      vatTotalMinor: -21000,
      totalMinor: -121000,
      items: [
        {
          description: "Dobropis za reklamaci",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: -100000,
          vatRate: 21,
          subtotalMinor: -100000,
          vatMinor: -21000,
          totalMinor: -121000,
        },
      ],
    });
    const cnXml = buildIsdocXml(creditNote);
    validateIsdocAgainstXsd(cnXml);
    expect(cnXml).toContain("<DocumentType>2</DocumentType>");
    expect(cnXml).toContain("<OriginalDocumentReferences>");

    const debitNote = makeSampleExportInvoice({
      docType: "debit_note",
      number: "VRU2026-0001",
      originalDocumentNumber: "2026-0001",
      originalDuzp: "2026-03-01",
    });
    validateIsdocAgainstXsd(buildIsdocXml(debitNote));

    const proforma = makeSampleExportInvoice({ docType: "proforma", number: "ZF2026-0001" });
    validateIsdocAgainstXsd(buildIsdocXml(proforma));

    const taxDoc = makeSampleExportInvoice({ docType: "tax_document", number: "DD2026-0001" });
    validateIsdocAgainstXsd(buildIsdocXml(taxDoc));

    const salesReceipt = makeSampleExportInvoice({
      docType: "sales_receipt",
      number: "PR2026-0001",
      paymentMethod: "cash",
      subtotalMinor: 50000,
      vatTotalMinor: 10500,
      totalMinor: 60500,
      items: [
        {
          description: "Drobný prodej",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 50000,
          vatRate: 21,
          subtotalMinor: 50000,
          vatMinor: 10500,
          totalMinor: 60500,
        },
      ],
    });
    const srXml = buildIsdocXml(salesReceipt);
    validateIsdocAgainstXsd(srXml);
    expect(srXml).toContain("<DocumentType>7</DocumentType>");
    expect(srXml).toContain("<PaymentMeansCode>10</PaymentMeansCode>");
  });

  it("validuje konečnou vyúčtovací fakturu se zdaněnou zálohou (§ 37a TaxedDeposits)", () => {
    const deductions = [
      {
        sourceNumber: "DD2026-0001",
        taxRate: 21,
        baseMinor: 40000,
        vatMinor: 8400,
        totalMinor: 48400,
        wasTaxed: true,
      },
    ];
    const totals = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
      advanceDeductions: deductions,
    });
    const inv = makeSampleExportInvoice({
      subtotalMinor: totals.subtotalMinor,
      vatTotalMinor: totals.taxableVatTotalMinor,
      totalMinor: totals.totalMinor,
      proformaDeductionMinor: 48400,
      advanceDeductions: deductions,
      vatBreakdownJson: JSON.stringify(
        buildVatBreakdownSnapshot(totals, {
          currency: "CZK",
          exchangeRate: "1",
          exchangeRateAmount: 1,
          exchangeRateDate: null,
        }),
      ),
    });
    const xml = buildIsdocXml(inv);
    validateIsdocAgainstXsd(xml);
    expect(xml).toContain("<TaxedDeposits>");
    expect(xml).toContain("<AlreadyClaimedTaxableAmount>400.00</AlreadyClaimedTaxableAmount>");
    expect(xml).toContain("<AlreadyClaimedTaxAmount>84.00</AlreadyClaimedTaxAmount>");
  });
});

describe("PDF generátor — česká legislativa a stránkování (pdfjs-dist)", () => {
  it("70řádková faktura se vykreslí do nejvýše 4 stran s opakovanou hlavičkou a patičkou Strana X / Y", async () => {
    const items = Array.from({ length: 70 }, (_, idx) => ({
      description: `Položka služby č. ${idx + 1} — pravidelná údržba a podpora`,
      quantityMilli: 1000,
      unit: "ks",
      unitPriceMinor: 10000,
      vatRate: 21,
    }));
    const buf = await generateInvoicePdfBuffer({
      number: "2026-0070",
      docType: "invoice",
      status: "issued",
      issueDate: "2026-03-15",
      duzp: "2026-03-15",
      dueDate: "2026-03-29",
      paymentMethod: "bank_transfer",
      variableSymbol: "20260070",
      constantSymbol: "0308",
      currency: "CZK",
      vatMode: "standard",
      vatRegime: "domestic",
      roundToWhole: false,
      showQr: false,
      spaydString: "",
      noteBefore: "",
      noteAfter: "",
      supplier: SUPPLIER_VAT,
      customer: CUSTOMER_CZ,
      bank: BANK_CZ,
      items,
    });
    const { numPages, text } = await inspectPdf(buf);
    expect(numPages).toBeGreaterThanOrEqual(2);
    expect(numPages).toBeLessThanOrEqual(4);
    expect(text).toContain(`Strana 1 / ${numPages}`);
    expect(text).toContain(`Strana ${numPages} / ${numPages}`);
  });

  it("EUR daňový doklad tiskne povinnou rekapitulaci DPH v Kč (§ 29 odst. 1 písm. k) ZDPH)", async () => {
    const buf = await generateInvoicePdfBuffer({
      number: "2026-0099",
      docType: "invoice",
      status: "issued",
      issueDate: "2026-03-15",
      duzp: "2026-03-15",
      dueDate: "2026-03-29",
      paymentMethod: "bank_transfer",
      variableSymbol: "20260099",
      constantSymbol: "0308",
      currency: "EUR",
      exchangeRate: 25.15,
      exchangeRateAmount: 1,
      exchangeRateDate: "2026-03-15",
      vatMode: "standard",
      vatRegime: "domestic",
      roundToWhole: false,
      showQr: false,
      spaydString: "",
      noteBefore: "",
      noteAfter: "",
      supplier: SUPPLIER_VAT,
      customer: CUSTOMER_CZ,
      bank: BANK_CZ,
      items: [{ description: "Poradenství", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100000, vatRate: 21 }],
    });
    const { text } = await inspectPdf(buf);
    expect(text).toContain("Rekapitulace DPH v Kč");
    expect(text).toContain("25.15");
  });

  it("neplátce DPH nikdy nedostane nadpis DAŇOVÝ DOKLAD (ani na dobropisu / prodejce), záloha nemá DUZP, koncept má vodoznak", async () => {
    const nonVatSupplier = { ...SUPPLIER_VAT, vatPayer: false, vatStatus: "non_vat_payer" as const, dic: "" };

    const cnBuf = await generateInvoicePdfBuffer({
      number: "DOB2026-0001",
      docType: "credit_note",
      status: "issued",
      issueDate: "2026-03-15",
      duzp: "2026-03-15",
      dueDate: "2026-03-29",
      paymentMethod: "bank_transfer",
      variableSymbol: "20260001",
      constantSymbol: "",
      originalDocumentNumber: "2026-0001",
      correctionReason: "Vrácení zboží",
      currency: "CZK",
      vatMode: "non_vat",
      vatRegime: "non_vat",
      roundToWhole: false,
      showQr: false,
      spaydString: "",
      noteBefore: "",
      noteAfter: "",
      supplier: nonVatSupplier,
      customer: CUSTOMER_CZ,
      bank: BANK_CZ,
      items: [{ description: "Vrácení", quantityMilli: 1000, unit: "ks", unitPriceMinor: -10000, vatRate: 0 }],
    });
    const cn = await inspectPdf(cnBuf);
    expect(cn.text.toUpperCase()).not.toContain("DAŇOVÝ DOKLAD");
    expect(cn.text).toContain("2026-0001");
    expect(cn.text).toContain("Vrácení zboží");

    const proformaBuf = await generateInvoicePdfBuffer({
      number: "KONCEPT-1234",
      docType: "proforma",
      status: "draft",
      issueDate: "2026-03-15",
      duzp: "2026-03-15",
      dueDate: "2026-03-29",
      paymentMethod: "bank_transfer",
      variableSymbol: "20260001",
      constantSymbol: "",
      currency: "CZK",
      vatMode: "standard",
      vatRegime: "domestic",
      roundToWhole: false,
      showQr: false,
      spaydString: "",
      noteBefore: "",
      noteAfter: "",
      supplier: SUPPLIER_VAT,
      customer: CUSTOMER_CZ,
      bank: BANK_CZ,
      items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50000, vatRate: 21 }],
    });
    const pf = await inspectPdf(proformaBuf);
    expect(pf.text).toContain("KONCEPT");
    expect(pf.text).not.toContain("DUZP");
  });
});

describe("Validace před vystavením (validateForIssue — ZDPH / ZoÚ / 254/2004 Sb.)", () => {
  const baseValid = {
    docType: "invoice" as const,
    vatStatus: "vat_payer" as const,
    vatRegime: "domestic" as const,
    issueDate: "2026-03-15",
    duzp: "2026-03-15",
    dueDate: "2026-03-29",
    paymentMethod: "bank_transfer",
    currency: "CZK",
    exchangeRate: 1,
    exchangeRateAmount: 1,
    exchangeRateDate: null,
    exchangeRateSource: "czk",
    totalMinor: 121000,
    totalCzkMinor: 121000,
    supplier: SUPPLIER_VAT,
    customer: CUSTOMER_CZ,
    items: [{ description: "Práce", quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 21, taxCategory: "standard" as const }],
  };

  it("blokuje neplátce DPH při volbě režimu s DPH nebo daňového dokladu", () => {
    const res = validateForIssue({
      ...baseValid,
      vatStatus: "non_vat_payer",
      vatRegime: "domestic",
    });
    expect(res.ok).toBe(false);

    const td = validateForIssue({
      ...baseValid,
      docType: "tax_document",
      vatStatus: "non_vat_payer",
      vatRegime: "non_vat",
    });
    expect(td.ok).toBe(false);
  });

  it("identifikovaná osoba může vystavit EU B2B službu s DIČ, ale nesmí tuzemské zdanění", () => {
    const okIo = validateForIssue({
      ...baseValid,
      vatStatus: "identified_person",
      vatRegime: "eu_service_rc",
      customer: CUSTOMER_DE,
      items: [{ description: "SaaS", quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 0, taxCategory: "eu_service_rc" }],
    });
    expect(okIo.ok).toBe(true);

    const badIo = validateForIssue({
      ...baseValid,
      vatStatus: "identified_person",
      vatRegime: "domestic",
    });
    expect(badIo.ok).toBe(false);
  });

  it("vyžaduje explicitní důvod u 0 % položky v tuzemsku a povoluje knihy § 71i", () => {
    const badZero = validateForIssue({
      ...baseValid,
      items: [{ description: "Položka 0 %", quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 0, taxCategory: "standard" }],
    });
    expect(badZero.ok).toBe(false);

    const okBooks = validateForIssue({
      ...baseValid,
      items: [{ description: "Kniha", quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 0, taxCategory: "exempt_books_71i" }],
    });
    expect(okBooks.ok).toBe(true);
  });

  it("hlídá limity: prodejka 10 000 Kč (§ 30 ZDPH), hotovost 270 000 Kč (254/2004 Sb.) a uzávěrku DUZP", () => {
    const bigReceipt = validateForIssue({
      ...baseValid,
      docType: "sales_receipt",
      paymentMethod: "cash",
      totalMinor: 1_500_000,
      totalCzkMinor: 1_500_000,
    });
    expect(bigReceipt.ok).toBe(false);

    const bigCashReceipt = validateForIssue({
      ...baseValid,
      docType: "sales_receipt",
      vatStatus: "non_vat_payer",
      vatRegime: "non_vat",
      paymentMethod: "cash",
      totalMinor: 28_000_000,
      totalCzkMinor: 28_000_000,
      items: [{ description: "Zboží", quantityMilli: 1000, unitPriceMinor: 28_000_000, vatRate: 0, taxCategory: "non_vat" }],
    });
    expect(bigCashReceipt.ok).toBe(false);

    const bigCashInvoice = validateForIssue({
      ...baseValid,
      paymentMethod: "cash",
      totalMinor: 28_000_000,
      totalCzkMinor: 28_000_000,
    });
    expect(bigCashInvoice.warnings.some((w) => w.includes("270 000"))).toBe(true);

    const closed = validateForIssue({
      ...baseValid,
      duzp: "2026-02-28",
      closedThroughDuzp: "2026-02-28",
    });
    expect(closed.ok).toBe(false);
  });

  it("blokuje cizí měnu bez platného kurzu nebo se zdrojem fallback", () => {
    const badFx = validateForIssue({
      ...baseValid,
      currency: "EUR",
      exchangeRate: 25,
      exchangeRateSource: "fallback",
    });
    expect(badFx.ok).toBe(false);
  });

  it("blokuje vat_payer + non_vat, chybějící název dodavatele, uzávěrku u neplátce i řádkový PDP bez CZ DIČ", () => {
    const badVatNonVat = validateForIssue({
      ...baseValid,
      vatStatus: "vat_payer",
      vatRegime: "non_vat",
    });
    expect(badVatNonVat.ok).toBe(false);

    const noSupplierName = validateForIssue({
      ...baseValid,
      supplier: { ...SUPPLIER_VAT, name: "   " },
    });
    expect(noSupplierName.ok).toBe(false);

    const closedNonVat = validateForIssue({
      ...baseValid,
      vatStatus: "non_vat_payer",
      vatRegime: "non_vat",
      issueDate: "2026-02-20",
      duzp: "2026-02-20",
      closedThroughDuzp: "2026-02-28",
      items: [{ description: "Služba", quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 0, taxCategory: "non_vat" }],
    });
    expect(closedNonVat.ok).toBe(false);

    const receiptLinePdp = validateForIssue({
      ...baseValid,
      docType: "sales_receipt",
      paymentMethod: "cash",
      totalMinor: 50000,
      totalCzkMinor: 50000,
      items: [{ description: "Stavební", quantityMilli: 1000, unitPriceMinor: 50000, vatRate: 0, taxCategory: "domestic_rc_92a" }],
    });
    expect(receiptLinePdp.ok).toBe(false);

    const linePdpNoDic = validateForIssue({
      ...baseValid,
      customer: { ...CUSTOMER_CZ, dic: "" },
      items: [{ description: "Stavební", quantityMilli: 1000, unitPriceMinor: 50000, vatRate: 0, taxCategory: "domestic_rc_92a" }],
    });
    expect(linePdpNoDic.ok).toBe(false);
  });
});

describe("§ 37a ZDPH odpočet zdaněných záloh, ČNB kurzy a měnové přepočty", () => {
  it("správně počítá tuzemský i cizoměnový odpočet zdaněné zálohy (§ 37a — neuhrazený rozdíl kurzem DUZP)", () => {
    const fxTotals = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 21 }], // 1000 EUR bez DPH + 210 EUR DPH
      vatMode: "standard",
      roundToWhole: false,
      currency: "EUR",
      exchangeRate: 25,
      exchangeRateAmount: 1,
      advanceDeductions: [
        {
          sourceNumber: "DD2026-0001",
          taxRate: 21,
          baseMinor: 40000, // 400 EUR zdaněno dříve kurzem 24 Kč/EUR
          vatMinor: 8400,
          totalMinor: 48400,
          wasTaxed: true,
        },
      ],
    });
    // Rozdíl k zdanění v EUR: 600 EUR základ, 126 EUR DPH
    expect(fxTotals.taxableSubtotalMinor).toBe(60000);
    expect(fxTotals.taxableVatTotalMinor).toBe(12600);
    // Rozdíl k zdanění v CZK kurzem DUZP (25 Kč/EUR): 15 000 Kč základ, 3 150 Kč DPH
    expect(fxTotals.vatTotalCzkMinor).toBe(315000);
    // Plný základ dodávky v CZK: 1000 EUR * 25 = 25 000 Kč
    expect(fxTotals.subtotalCzkMinor).toBe(2500000);
    // K doplatku: 1210 - 484 = 726 EUR
    expect(fxTotals.totalMinor).toBe(72600);
  });

  it("při přeplacené cizoměnové záloze (§ 37a) přepočítá záporný rozdíl historickým kurzem zálohy", () => {
    const overpaid = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 21 }], // 100 EUR + 21 EUR DPH
      vatMode: "standard",
      roundToWhole: false,
      currency: "EUR",
      exchangeRate: 25, // aktuální kurz DUZP
      exchangeRateAmount: 1,
      advanceDeductions: [
        {
          sourceNumber: "DD2026-0002",
          taxRate: 21,
          baseMinor: 20000, // 200 EUR zdaněno dříve kurzem 24 Kč/EUR
          vatMinor: 4200,
          totalMinor: 24200,
          baseCzkMinor: 480000, // 4 800 Kč
          vatCzkMinor: 100800, // 1 008 Kč
          wasTaxed: true,
        },
      ],
    });
    // Záporný rozdíl -100 EUR základ / -21 EUR DPH musí použít historický kurz zálohy 24 Kč/EUR (= -2400 Kč / -504 Kč), nikoli 25 Kč/EUR (-525 Kč)
    expect(overpaid.taxableSubtotalMinor).toBe(-10000);
    expect(overpaid.taxableVatTotalMinor).toBe(-2100);
    expect(overpaid.taxableSubtotalCzkMinor).toBe(-240000);
    expect(overpaid.vatTotalCzkMinor).toBe(-50400);
  });

  it("resolveStoredCzkMinor správně fallbackuje u legacy 0 CZK sloupců a drží přesnost pro 100 HUF", () => {
    // Legacy řádek v EUR měl totalCzkMinor = 0 a exchangeRate = "1", ale exchangeRateMilli = 25000
    expect(
      resolveStoredCzkMinor({
        minor: 10000,
        storedCzkMinor: 0,
        currency: "EUR",
        exchangeRate: "1",
        exchangeRateAmount: 1,
        exchangeRateMilli: 25000,
      }),
    ).toBe(250000);
    // Přesný kurz 100 HUF = 6.382 Kč nesmí ztrácet přesnost přes milli
    expect(
      resolveStoredCzkMinor({
        minor: 1_000_000,
        storedCzkMinor: null,
        currency: "HUF",
        exchangeRate: "6.382",
        exchangeRateAmount: 100,
        exchangeRateMilli: 64,
      }),
    ).toBe(63820);
    // Neplatný kurz u cizí měny nevrací 1:1
    expect(convertMinorToCzk(10000, "EUR", 0, 1)).toBe(0);
  });

  it("parsuje kurzovní lístek ČNB včetně 100 HUF / 100 JPY bez ztráty přesnosti", () => {
    const sampleTxt = [
      "15.03.2026 #52",
      "země|měna|množství|kód|kurz",
      "EMU|euro|1|EUR|25,125",
      "Maďarsko|forint|100|HUF|6,382",
      "Japonsko|jen|100|JPY|15,432",
    ].join("\n");
    const parsed = parseCnbDailyText(sampleTxt, "2026-03-15");
    expect(parsed.publishedDate).toBe("2026-03-15");
    expect(parsed.listNumber).toBe("52");
    expect(parsed.quotes.HUF).toMatchObject({
      currency: "HUF",
      amount: 100,
      rate: "6.382",
      rateNumeric: 6.382,
    });
    // 10 000 HUF = 1000000 minor * 6.382 / 100 = 63820 minor (638,20 Kč)
    expect(convertMinorToCzk(1_000_000, "HUF", 6.382, 100)).toBe(63820);
  });

  it("nezaokrouhluje cizí měnu na celé jednotky a u CZK nezařazuje haléřové vyrovnání do DPH (§ 36(5))", () => {
    const eurCash = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 10050, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: true,
      currency: "EUR",
      exchangeRate: 25,
    });
    expect(eurCash.roundingMinor).toBe(0);

    const czkRound = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: true,
      currency: "CZK",
    });
    expect(czkRound.vatTotalMinor).toBe(2100);
    expect(czkRound.roundingMinor).toBe(0);

    const czkHalf = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 10050, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: true,
      currency: "CZK",
    });
    // 100.50 + 21.11 = 121.61 -> 122.00; rounding +0.39 mimo základ DPH
    expect(czkHalf.vatTotalMinor).toBe(2111);
    expect(czkHalf.roundingMinor).toBe(39);
    expect(czkHalf.totalMinor).toBe(12200);
  });
});

describe("Stormware POHODA XML, SPAYD/SEPA, EU DIČ, ADIS, Inbox ISDOC a RBAC", () => {
  it("POHODA XML vylučuje koncepty/nabídky/storna, exportuje DD k záloze jako intDoc, třídí 12% nákupy a řadí prvky pokladny", () => {
    const longDesc = "A".repeat(120);
    const xml = buildPohodaXml(
      "08765430",
      [
        makeSampleExportInvoice({
          number: "2026-0001",
          status: "issued",
          items: [
            {
              description: longDesc,
              quantityMilli: 1000,
              unit: "ks",
              unitPriceMinor: 100000,
              vatRate: 21,
              subtotalMinor: 100000,
              vatMinor: 21000,
              totalMinor: 121000,
            },
          ],
        }),
        makeSampleExportInvoice({ number: "KONCEPT-1", status: "draft" }),
        makeSampleExportInvoice({ number: "NAB2026-1", docType: "quote" }),
        makeSampleExportInvoice({ number: "ZAL2026-1", docType: "proforma" }),
        makeSampleExportInvoice({ number: "DD2026-1", docType: "tax_document" }),
        makeSampleExportInvoice({
          number: "DOB2026-1",
          docType: "credit_note",
          originalDocumentNumber: "2026-0001",
          subtotalMinor: -10000,
          vatTotalMinor: -2100,
          totalMinor: -12100,
        }),
      ],
      {
        purchases: [
          {
            id: "p1",
            docType: "received_invoice",
            number: "PF2026-0001",
            externalNumber: "EXT-99",
            status: "issued",
            issueDate: "2026-03-10",
            receivedDate: "2026-03-10",
            duzp: "2026-03-10",
            dueDate: "2026-03-24",
            paymentMethod: "bank_transfer",
            variableSymbol: "99",
            currency: "CZK",
            exchangeRate: "1",
            exchangeRateAmount: 1,
            vatMode: "standard",
            subtotalMinor: 10000,
            vatTotalMinor: 1200,
            totalMinor: 11200,
            supplier: {
              name: "Dodavatel 12% s.r.o.",
              ico: "12345679",
              dic: "CZ12345679",
              street: "Dlouhá 1",
              city: "Praha",
              zip: "11000",
            },
            description: "Knihy a potraviny 12%",
          },
        ],
        cashVouchers: [
          {
            id: "c1",
            number: "PPD2026-0001",
            direction: "in",
            status: "issued",
            issuedAt: "2026-03-12",
            amountMinor: 5000,
            currency: "CZK",
            counterpartyName: "Zákazník",
            description: "Tržba",
          },
          {
            id: "c2",
            number: "PPD2026-0002",
            direction: "in",
            status: "issued",
            issuedAt: "2026-03-12",
            amountMinor: 12100,
            currency: "CZK",
            counterpartyName: "Zákazník",
            description: "Úhrada faktury",
            invoiceId: "inv-linked",
          },
        ],
      },
    );
    expect(xml).toContain("2026-0001");
    expect(xml).not.toContain("KONCEPT-1");
    expect(xml).not.toContain("NAB2026-1");
    // Zálohová faktura nesmí mít <inv:dateTax>
    const proformaBlock = xml.slice(xml.indexOf("ZAL2026-1") - 300, xml.indexOf("ZAL2026-1") + 600);
    expect(proformaBlock).not.toContain("<inv:dateTax>");
    // DD k přijaté platbě jde jako interní doklad <int:intDoc>, nikoli jako issuedInvoice
    expect(xml).toContain("<int:intDoc");
    expect(xml).toContain("DD2026-1");
    expect(xml).toContain("<inv:invoiceType>issuedCorrectiveTax</inv:invoiceType>");
    expect(xml).toContain("<inv:originalDocument>2026-0001</inv:originalDocument>");
    expect(xml).toContain("<inv:invoiceType>receivedInvoice</inv:invoiceType>");
    // 12% nákup musí jít do priceLow, nikoli priceHigh
    const purchaseBlock = xml.slice(xml.indexOf("PF2026-0001"), xml.indexOf("PF2026-0001") + 1500);
    expect(purchaseBlock).toContain("<typ:priceLow>100.00</typ:priceLow>");
    expect(purchaseBlock).toContain("<typ:priceLowVAT>12.00</typ:priceLowVAT>");
    // Pokladní doklad vázaný na fakturu se neduplikuje
    expect(xml).toContain("PPD2026-0001");
    expect(xml).not.toContain("PPD2026-0002");
    expect(xml).toContain("<vch:voucherType>receipt</vch:voucherType>");
    // Pořadí prvků v pokladně: priceLow před priceHigh
    const vchBlock = xml.slice(xml.indexOf("PPD2026-0001"));
    expect(vchBlock.indexOf("<typ:priceLow>")).toBeLessThan(vchBlock.indexOf("<typ:priceHigh>"));
    // Zkrácení textu na max 90 znaků
    expect(xml).not.toContain(longDesc);
  });

  it("ISDOC 6.0.2: placený DD k záloze má PayableAmount=0 bez PaymentMeans a A.10 vyúčtování splňuje TaxTotal=sum(TaxSubTotal)", () => {
    const taxDocXml = buildIsdocXml(
      makeSampleExportInvoice({
        docType: "tax_document",
        number: "DD2026-0010",
        subtotalMinor: 100000,
        vatTotalMinor: 21000,
        totalMinor: 121000,
        vatClause: "Daňový doklad k přijaté záloze.",
      }),
    );
    validateIsdocAgainstXsd(taxDocXml);
    expect(taxDocXml).toContain("<DocumentType>5</DocumentType>");
    expect(taxDocXml).toContain("<PayableAmount>0.00</PayableAmount>");
    expect(taxDocXml).toContain("<PaidDepositsAmount>1210.00</PaidDepositsAmount>");
    expect(taxDocXml).not.toContain("<PaymentMeans>");
    expect(taxDocXml).toContain("<Note>Daňový doklad k přijaté záloze.</Note>");

    const advTotals = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
      currency: "CZK",
      advanceDeductions: [
        {
          sourceNumber: "DD2026-0010",
          taxRate: 21,
          baseMinor: 40000,
          vatMinor: 8400,
          totalMinor: 48400,
          wasTaxed: true,
        },
      ],
    });
    const settlementXml = buildIsdocXml(
      makeSampleExportInvoice({
        number: "2026-0099",
        subtotalMinor: advTotals.subtotalMinor,
        vatTotalMinor: advTotals.taxableVatTotalMinor,
        totalMinor: advTotals.totalMinor,
        proformaDeductionMinor: advTotals.proformaDeductionMinor,
        vatBreakdownJson: JSON.stringify(
          buildVatBreakdownSnapshot(advTotals, {
            currency: "CZK",
            exchangeRate: "1",
            exchangeRateAmount: 1,
            exchangeRateDate: null,
          }),
        ),
        advanceDeductions: [
          {
            sourceNumber: "DD2026-0010",
            taxRate: 21,
            baseMinor: 40000,
            vatMinor: 8400,
            totalMinor: 48400,
            wasTaxed: true,
          },
        ],
      }),
    );
    validateIsdocAgainstXsd(settlementXml);
    // ISDOC 6.0.2 A.10: TaxTotal/TaxAmount === sum(TaxSubTotal/TaxAmount) = 210.00, zatímco DifferenceTaxAmount = 126.00
    expect(settlementXml).toContain("<TaxTotal>");
    expect(settlementXml).toContain("<DifferenceTaxAmount>126.00</DifferenceTaxAmount>");
    expect(settlementXml).toContain("</TaxSubTotal>\n    <TaxAmount>210.00</TaxAmount>");
    expect(settlementXml).toContain("<PayableAmount>726.00</PayableAmount>");
    expect(settlementXml).toContain("<TaxedDeposits>");
  });

  it("SPAYD, EPC SEPA QR, IBAN mod-97 a 27-státní EU VAT ID validace", () => {
    const realCzIban = czechAccountToIban("2000145399/2010");
    expect(validateIban(realCzIban)).toBe(true);
    expect(validateIban("CZ0020100000002000145399")).toBe(false);
    expect(validateDic("CZ27082440")).toBe(true);
    expect(validateDic("CZ123")).toBe(false);
    expect(validateDic("DE123456789")).toBe(true);
    expect(validateDic("SK2020123456")).toBe(true);
    expect(validateDic("AT U12345678")).toBe(true);
    expect(isNonCzechEuVatId("DE123456789")).toBe(true);
    expect(isNonCzechEuVatId("CZ27082440")).toBe(false);
    expect(isNonCzechEuVatId("XX12345678")).toBe(false);

    const spayd = buildSpayd({
      iban: realCzIban,
      amountMinor: 121000,
      currency: "CZK",
      dueDate: "2026-03-29",
      variableSymbol: "20260001",
      constantSymbol: "0308",
      specificSymbol: "555",
      message: "Faktura *2026-0001*",
    });
    expect(spayd).toContain(`SPD*1.0*ACC:${realCzIban}`);
    expect(spayd).toContain("*X-SS:555");
    expect(spayd).toContain("*DT:20260329");
    expect(spayd).not.toContain("*2026-0001*");

    const epc = buildEpcSepaQr({
      iban: "DE89370400440532013000",
      bic: "COBADEFFXXX",
      beneficiaryName: "Manymi Studio s.r.o.",
      amountMinor: 150000,
      currency: "EUR",
      remittanceText: "Invoice 2026-0001",
    });
    expect(epc.startsWith("BCD\n002\n1\nSCT\nCOBADEFFXXX\n")).toBe(true);
    expect(epc).toContain("\nEUR1500.00\n");
  });

  it("ADIS SOAP parser rozpozná spolehlivého i nespolehlivého plátce a zveřejněné účty (§ 109)", () => {
    const soap = `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <StatusNespolehlivyPlatceRozsirenyResponse>
      <status statusCode="0" statusText="OK"/>
      <statusPlatceDPH dic="27082440" nespolehlivyPlatce="NE">
        <zverejneneUcty>
          <ucet datumZverejneni="2020-01-01">
            <standardniUcet predcisli="19" cislo="2000145399" kodBanky="0800"/>
          </ucet>
          <ucet datumZverejneni="2021-01-01">
            <nestandardniUcet cislo="DE89370400440532013000"/>
          </ucet>
          <ucet datumZverejneni="2015-01-01" datumZverejneniUkonceni="2019-12-31">
            <standardniUcet cislo="9999999" kodBanky="0800"/>
          </ucet>
        </zverejneneUcty>
      </statusPlatceDPH>
    </StatusNespolehlivyPlatceRozsirenyResponse>
  </soap:Body>
</soap:Envelope>`;
    const res = parseAdisSoapXml(soap, "CZ27082440");
    expect(res.checked).toBe(true);
    expect(res.isVatPayer).toBe(true);
    expect(res.unreliable).toBe(false);
    expect(res.publishedAccounts).toEqual(["19-2000145399/0800", "DE89370400440532013000"]);
    expect(isBankAccountPublished("19-2000145399/0800", res.publishedAccounts)).toBe(true);
    expect(isBankAccountPublished(czechAccountToIban("19-2000145399/0800"), res.publishedAccounts)).toBe(true);
    expect(isBankAccountPublished("DE89370400440532013000", res.publishedAccounts)).toBe(true);
    expect(isBankAccountPublished("9999999/0800", res.publishedAccounts)).toBe(false);

    const faultSoap = `<?xml version="1.0"?><soap:Envelope><soap:Body><soap:Fault><faultstring>Service down</faultstring></soap:Fault></soap:Body></soap:Envelope>`;
    const faultRes = parseAdisSoapXml(faultSoap, "CZ27082440");
    expect(faultRes.checked).toBe(false);
    expect(faultRes.isVatPayer).toBeNull();
  });

  it("Inbox ISDOC parser (fast-xml-parser) vytěží CZK i EUR ISDOC včetně DIČ, DUZP, kurzu a položek", () => {
    const eurXml = buildIsdocXml(
      makeSampleExportInvoice({
        currency: "EUR",
        exchangeRate: "25.00",
        exchangeRateAmount: 1,
        exchangeRateMilli: 25000,
        subtotalMinor: 100000,
        vatTotalMinor: 21000,
        totalMinor: 121000,
      }),
    );
    const parsed = extractDocumentMetadata("2026-0001.isdoc", eurXml);
    expect(parsed.externalNumber).toBe("2026-0001");
    expect(parsed.supplierDic).toBe("CZ08765430");
    expect(parsed.duzp).toBe("2026-03-15");
    expect(parsed.currency).toBe("EUR");
    expect(Number(parsed.exchangeRate)).toBe(25);
    expect(parsed.totalMinor).toBe(121000);
    expect(parsed.items?.length).toBe(1);
  });

  it("RBAC requireWriteAccess blokuje roli accountant i neznámé role (403) a povoluje owner", () => {
    const denied = requireWriteAccess({ role: "accountant" });
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(403);
    expect(requireWriteAccess({ role: "unknown" })?.status).toBe(403);
    expect(requireWriteAccess({ role: "owner" })).toBeNull();
  });

  it("denní hotovostní limit 270 000 Kč (§ 4 zák. 254/2004 Sb.) sčítá rozdělené platby téže protistrany a směru", () => {
    const blocked = evaluateDailyCashLimit({
      date: "2026-03-15",
      direction: "in",
      counterpartyName: "Alza.cz a.s.",
      newAmountCzkMinor: 14_000_000, // 140 000 Kč
      existingSameDayEntries: [
        { counterpartyName: "alza.cz a.s.", amountCzkMinor: 14_000_000, direction: "in" },
      ],
    });
    expect(blocked.ok).toBe(false);

    const diffParty = evaluateDailyCashLimit({
      date: "2026-03-15",
      direction: "in",
      counterpartyName: "Jiný odběratel s.r.o.",
      newAmountCzkMinor: 14_000_000,
      existingSameDayEntries: [
        { counterpartyName: "Alza.cz a.s.", amountCzkMinor: 14_000_000, direction: "in" },
      ],
    });
    expect(diffParty.ok).toBe(true);

    const diffDirection = evaluateDailyCashLimit({
      date: "2026-03-15",
      direction: "out",
      counterpartyName: "Alza.cz a.s.",
      newAmountCzkMinor: 14_000_000,
      existingSameDayEntries: [
        { counterpartyName: "Alza.cz a.s.", amountCzkMinor: 14_000_000, direction: "in" },
      ],
    });
    expect(diffDirection.ok).toBe(true);

    const internalTransfer = evaluateDailyCashLimit({
      date: "2026-03-15",
      direction: "out",
      counterpartyName: "Banka",
      newAmountCzkMinor: 50_000_000,
      existingSameDayEntries: [],
      isInternalTransfer: true,
    });
    expect(internalTransfer.ok).toBe(true);
  });

  it("§ 37a odst. 3 ZDPH LIFO přeplatek ze dvou cizoměnových záloh sedí identicky v kalkulačce, ISDOC i POHODA XML", () => {
    const deductions = [
      {
        sourceNumber: "DD2026-0001",
        sourceDate: "2026-01-10",
        taxRate: 21,
        baseMinor: 10000, // 100 EUR @ 24 Kč/EUR
        vatMinor: 2100,
        totalMinor: 12100,
        baseCzkMinor: 240000,
        vatCzkMinor: 50400,
        wasTaxed: true,
      },
      {
        sourceNumber: "DD2026-0002",
        sourceDate: "2026-02-10",
        taxRate: 21,
        baseMinor: 10000, // 100 EUR @ 26 Kč/EUR
        vatMinor: 2100,
        totalMinor: 12100,
        baseCzkMinor: 260000,
        vatCzkMinor: 54600,
        wasTaxed: true,
      },
    ];
    // Dodávka 180 EUR bez DPH @ 27 Kč/EUR → přeplatek -20 EUR se dle § 37a(3) čerpá z novější zálohy @ 26 Kč/EUR (= -520 Kč / -109.20 Kč)
    const totals = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 18000, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
      currency: "EUR",
      exchangeRate: 27,
      exchangeRateAmount: 1,
      advanceDeductions: deductions,
    });
    expect(totals.taxableSubtotalCzkMinor).toBe(-52000);
    expect(totals.vatTotalCzkMinor).toBe(-10920);

    const inv = makeSampleExportInvoice({
      number: "2026-0370",
      currency: "EUR",
      exchangeRate: "27.00",
      exchangeRateAmount: 1,
      exchangeRateMilli: 27000,
      subtotalMinor: totals.subtotalMinor,
      vatTotalMinor: totals.taxableVatTotalMinor,
      totalMinor: totals.totalMinor,
      proformaDeductionMinor: totals.proformaDeductionMinor,
      vatBreakdownJson: JSON.stringify(
        buildVatBreakdownSnapshot(totals, {
          currency: "EUR",
          exchangeRate: "27.00",
          exchangeRateAmount: 1,
          exchangeRateDate: "2026-03-15",
        }),
      ),
      advanceDeductions: deductions,
      items: [
        {
          description: "Konzultace EUR",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 18000,
          vatRate: 21,
          taxCategory: "standard",
          subtotalMinor: 18000,
          vatMinor: 3780,
          totalMinor: 21780,
        },
      ],
    });

    const isdoc = buildIsdocXml(inv);
    validateIsdocAgainstXsd(isdoc);
    // Historické zdaněné zálohy: 2400 + 2600 = 5000.00 Kč; rozdíl -520.00 Kč; základ = 4480.00 Kč (4480 - 5000 = -520)
    expect(isdoc).toContain("<TaxableDepositAmount>2400.00</TaxableDepositAmount>");
    expect(isdoc).toContain("<TaxableDepositAmount>2600.00</TaxableDepositAmount>");
    expect(isdoc).toContain("<AlreadyClaimedTaxableAmount>5000.00</AlreadyClaimedTaxableAmount>");
    expect(isdoc).toContain("<DifferenceTaxableAmount>-520.00</DifferenceTaxableAmount>");
    expect(isdoc).toContain("<DifferenceTaxAmount>-109.20</DifferenceTaxAmount>");
    expect(isdoc).toContain("<TaxableAmount>4480.00</TaxableAmount>");

    const pohoda = buildPohodaXml("08765430", [inv]);
    expect(pohoda).toContain("<typ:priceHigh>-520.00</typ:priceHigh>");
    expect(pohoda).toContain("<typ:priceHighVAT>-109.20</typ:priceHighVAT>");

    const csv = buildInvoicesCsv([inv]);
    expect(csv).toContain("-109,20");
  });

  it("§ 37a ZDPH při změně sazby DPH (Informace GFŘ, příklad 2: záloha 15 % → finální plnění 12 %)", () => {
    // Celková cena plnění bez DPH 350 000 Kč (12 % DPH), dříve zdaněná záloha 200 000 Kč základ + 30 000 Kč DPH (15 %) = 230 000 Kč.
    // Dle § 37a odst. 1 ZDPH se kladný rozdíl 150 000 Kč zdaní novou sazbou 12 % = 18 000 Kč DPH; k úhradě 168 000 Kč.
    const gfrEx2 = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 35_000_000, vatRate: 12 }],
      vatMode: "standard",
      roundToWhole: false,
      currency: "CZK",
      advanceDeductions: [
        {
          sourceNumber: "DD2023-0001",
          sourceDate: "2023-12-10",
          taxRate: 15,
          baseMinor: 20_000_000,
          vatMinor: 3_000_000,
          totalMinor: 23_000_000,
          wasTaxed: true,
        },
      ],
    });
    expect(gfrEx2.taxableSubtotalMinor).toBe(15_000_000);
    expect(gfrEx2.taxableVatTotalMinor).toBe(1_800_000);
    expect(gfrEx2.totalMinor).toBe(16_800_000);

    // Informace GFŘ, příklad 3: přeplatek přes změnu sazby (záloha 150 tis. @ 10 % + záloha 100 tis. @ 12 %,
    // plnění 100 tis. @ 12 %) -> vrácení LIFO v původních sazbách: -100 tis. / -12 tis. @ 12 % a -50 tis. / -5 tis. @ 10 %!
    const gfrEx3Deductions = [
      {
        sourceNumber: "DD2023-0010",
        sourceDate: "2023-11-10",
        taxRate: 10,
        baseMinor: 15_000_000,
        vatMinor: 1_500_000,
        totalMinor: 16_500_000,
        wasTaxed: true,
      },
      {
        sourceNumber: "DD2024-0012",
        sourceDate: "2024-01-15",
        taxRate: 12,
        baseMinor: 10_000_000,
        vatMinor: 1_200_000,
        totalMinor: 11_200_000,
        wasTaxed: true,
      },
    ];
    const gfrEx3 = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 10_000_000, vatRate: 12 }],
      vatMode: "standard",
      roundToWhole: false,
      currency: "CZK",
      advanceDeductions: gfrEx3Deductions,
    });
    expect(gfrEx3.taxableSubtotalMinor).toBe(-15_000_000);
    expect(gfrEx3.taxableVatTotalMinor).toBe(-1_700_000);
    expect(gfrEx3.totalMinor).toBe(-16_700_000);
    const b12 = gfrEx3.vatBreakdown.find((b) => b.rate === 12)!;
    const b10 = gfrEx3.vatBreakdown.find((b) => b.rate === 10)!;
    expect(b12.differenceBaseMinor).toBe(-10_000_000);
    expect(b12.differenceVatMinor).toBe(-1_200_000);
    expect(b10.differenceBaseMinor).toBe(-5_000_000);
    expect(b10.differenceVatMinor).toBe(-500_000);

    const gfrEx3Isdoc = buildIsdocXml(
      makeSampleExportInvoice({
        number: "2024-GFR3",
        issueDate: "2024-03-01",
        duzp: "2024-03-01",
        dueDate: "2024-03-15",
        subtotalMinor: gfrEx3.subtotalMinor,
        vatTotalMinor: gfrEx3.taxableVatTotalMinor,
        totalMinor: gfrEx3.totalMinor,
        proformaDeductionMinor: gfrEx3.proformaDeductionMinor,
        vatBreakdownJson: JSON.stringify(
          buildVatBreakdownSnapshot(gfrEx3, { currency: "CZK", exchangeRate: "1", exchangeRateAmount: 1, exchangeRateDate: null }),
        ),
        advanceDeductions: gfrEx3Deductions,
        items: [
          {
            description: "Plnění 12 %",
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: 10_000_000,
            vatRate: 12,
            subtotalMinor: 10_000_000,
            vatMinor: 1_200_000,
            totalMinor: 11_200_000,
          },
        ],
      }),
    );
    validateIsdocAgainstXsd(gfrEx3Isdoc);
    expect(gfrEx3Isdoc).toContain("<Percent>12</Percent>");
    expect(gfrEx3Isdoc).toContain("<DifferenceTaxAmount>-12000.00</DifferenceTaxAmount>");
    expect(gfrEx3Isdoc).toContain("<Percent>10</Percent>");
    expect(gfrEx3Isdoc).toContain("<DifferenceTaxAmount>-5000.00</DifferenceTaxAmount>");

    // POHODA interní daňový doklad s historickými sazbami 10 % + 15 % musí vypsat <int:intDocDetail> s přesným percentVAT
    const tdMixPohoda = buildPohodaXml("08765430", [
      makeSampleExportInvoice({
        docType: "tax_document",
        number: "DD2024-HIST",
        issueDate: "2024-02-01",
        duzp: "2024-02-01",
        dueDate: "2024-02-01",
        subtotalMinor: 20_000,
        vatTotalMinor: 2_500,
        totalMinor: 22_500,
        items: [
          { description: "Záloha 15 %", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, vatRate: 15, subtotalMinor: 10_000, vatMinor: 1_500, totalMinor: 11_500 },
          { description: "Záloha 10 %", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, vatRate: 10, subtotalMinor: 10_000, vatMinor: 1_000, totalMinor: 11_000 },
        ],
      }),
    ]);
    expect(tdMixPohoda).toContain("<int:intDocDetail>");
    expect(tdMixPohoda).toContain("<int:rateVAT>historyLow</int:rateVAT>");
    expect(tdMixPohoda).toContain("<int:percentVAT>15</int:percentVAT>");
    expect(tdMixPohoda).toContain("<int:percentVAT>10</int:percentVAT>");

    // Sdílený parser historického kurzu odmítá 1/1 placeholder u EUR a respektuje explicitní hasHistoricalCzk: false
    expect(resolveTaxDocHistoricalRate({ exchangeRate: "1", exchangeRateAmount: 1 }, "EUR")).toEqual({});
    expect(resolveTaxDocHistoricalRate({ exchangeRate: "1", exchangeRateAmount: 1, exchangeRateMilli: 24_500 }, "EUR")).toEqual({
      historicalRate: 24.5,
      historicalRateAmount: 1,
    });
    expect(
      resolveAdvanceDeductionCzk(
        { baseMinor: 10_000, vatMinor: 2_100, baseCzkMinor: 250_000, vatCzkMinor: 52_500, hasHistoricalCzk: false },
        "EUR",
        26,
        1,
      ),
    ).toEqual({ baseCzkMinor: 260_000, vatCzkMinor: 54_600, hasHistoricalCzk: false });

    // GFŘ příklad 4 (knihy 2023 10 % -> 2024 osvobozeno 0 %):
    // 4a. Záloha 100 tis. + 10 tis. DPH = 110 tis., finální osvobozené plnění 120 tis. -> doplatek přesně 20 tis. Kč!
    const gfrEx4a = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 12_000_000, vatRate: 0 }],
      vatMode: "standard",
      roundToWhole: false,
      currency: "CZK",
      advanceDeductions: [
        { sourceNumber: "DD2023-K1", sourceDate: "2023-12-01", taxRate: 10, baseMinor: 10_000_000, vatMinor: 1_000_000, totalMinor: 11_000_000, wasTaxed: true },
      ],
    });
    expect(gfrEx4a.totalMinor).toBe(2_000_000);
    // 4b. Stejná záloha 110 tis., finální osvobozené plnění 80 tis. -> vratka přesně -22 tis. Kč (-20 tis. základ, -2 tis. DPH @ 10 %)!
    const gfrEx4b = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 8_000_000, vatRate: 0 }],
      vatMode: "standard",
      roundToWhole: false,
      currency: "CZK",
      advanceDeductions: [
        { sourceNumber: "DD2023-K1", sourceDate: "2023-12-01", taxRate: 10, baseMinor: 10_000_000, vatMinor: 1_000_000, totalMinor: 11_000_000, wasTaxed: true },
      ],
    });
    expect(gfrEx4b.totalMinor).toBe(-2_200_000);
    expect(gfrEx4b.taxableVatTotalMinor).toBe(-200_000);

    // 2025 oprava sazby (12 % záloha v 2025 -> 21 % plnění v 2025) NENÍ zákonná změna sazby: vrátí 12 % a zdaní plných 21 %!
    const sameYearFix = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 100_000, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
      currency: "CZK",
      advanceDeductions: [
        { sourceNumber: "DD2025-12", sourceDate: "2025-02-01", taxRate: 12, baseMinor: 100_000, vatMinor: 12_000, totalMinor: 112_000, wasTaxed: true },
      ],
    });
    expect(sameYearFix.taxableVatTotalMinor).toBe(9_000); // +210 Kč @ 21 % - 120 Kč @ 12 % = +90 Kč

    // GFŘ Ex. 3 ISDOC i POHODA detail musí přesně souhlasit se souhrnem (110 tis. detail - 277 tis. zálohy = -167 tis.)
    expect(gfrEx3Isdoc).toContain("<LineExtensionAmountTaxInclusive>110000.00</LineExtensionAmountTaxInclusive>");
    const gfrEx3Pohoda = buildPohodaXml("08765430", [
      makeSampleExportInvoice({
        number: "2024-GFR3",
        issueDate: "2024-03-01",
        duzp: "2024-03-01",
        dueDate: "2024-03-15",
        subtotalMinor: gfrEx3.subtotalMinor,
        vatTotalMinor: gfrEx3.taxableVatTotalMinor,
        totalMinor: gfrEx3.totalMinor,
        proformaDeductionMinor: gfrEx3.proformaDeductionMinor,
        vatBreakdownJson: JSON.stringify(
          buildVatBreakdownSnapshot(gfrEx3, { currency: "CZK", exchangeRate: "1", exchangeRateAmount: 1, exchangeRateDate: null }),
        ),
        advanceDeductions: gfrEx3Deductions,
        items: [
          { description: "Plnění 12 %", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000_000, vatRate: 12, subtotalMinor: 10_000_000, vatMinor: 1_200_000, totalMinor: 11_200_000 },
        ],
      }),
    ]);
    expect(gfrEx3Pohoda).toContain("<typ:priceSum>110000.00</typ:priceSum>");

    // POHODA přijatá faktura s `with_vat` a cizí měnou EUR (bez tiché 1:1 parity) + historické sazby 10%/15% v detailu
    const purWithVatPohoda = buildPohodaXml("08765430", [], {
      purchases: [
        {
          id: "pur-r14-1",
          docType: "received_invoice",
          number: "DF2024-R14",
          externalNumber: "EXT-14",
          description: "Nákup s DPH a historickou sazbou",
          receivedDate: "2024-02-10",
          issueDate: "2024-02-10",
          duzp: "2024-02-10",
          dueDate: "2024-02-24",
          variableSymbol: "1401",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          subtotalMinor: 20_000,
          vatTotalMinor: 2_500,
          totalMinor: 22_500,
          itemsJson: JSON.stringify([
            { description: "Položka 15 %", quantityMilli: 1000, unitPriceMinor: 11_500, priceType: "with_vat", vatRate: 15, subtotalMinor: 10_000, vatMinor: 1_500, totalMinor: 11_500 },
            { description: "Položka 10 %", quantityMilli: 1000, unitPriceMinor: 11_000, priceType: "with_vat", vatRate: 10, subtotalMinor: 10_000, vatMinor: 1_000, totalMinor: 11_000 },
          ]),
          supplier: { name: "Dodavatel R14" },
        },
      ],
    });
    expect(purWithVatPohoda).toContain("<inv:invoiceDetail>");
    expect(purWithVatPohoda).toContain("<inv:percentVAT>15</inv:percentVAT>");
    expect(purWithVatPohoda).toContain("<inv:percentVAT>10</inv:percentVAT>");
    expect(purWithVatPohoda).toContain("<typ:priceLow>200.00</typ:priceLow>");
    expect(purWithVatPohoda).toContain("<typ:priceLowVAT>25.00</typ:priceLowVAT>");
  });

  it("ISDOC 6.0.2 A.6 dobropis má kladné hodnoty (DocumentType 2 a 6) a Inbox jej načte zpět záporně + placený DD neztratí hodnotu", () => {
    const creditInv = makeSampleExportInvoice({
      docType: "credit_note",
      number: "DOB2026-0005",
      originalDocumentNumber: "2026-0001",
      correctionReason: "Reklamace",
      subtotalMinor: -100000,
      vatTotalMinor: -21000,
      totalMinor: -121000,
      items: [
        {
          description: "Dobropis položky",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: -100000,
          vatRate: 21,
          taxCategory: "standard",
          subtotalMinor: -100000,
          vatMinor: -21000,
          totalMinor: -121000,
        },
      ],
    });
    const creditIsdoc = buildIsdocXml(creditInv);
    validateIsdocAgainstXsd(creditIsdoc);
    expect(creditIsdoc).toContain("<DocumentType>2</DocumentType>");
    expect(creditIsdoc).toContain("<PayableAmount>1210.00</PayableAmount>");

    const creditAgainstTaxDoc = buildIsdocXml({ ...creditInv, originalDocType: "tax_document" });
    validateIsdocAgainstXsd(creditAgainstTaxDoc);
    expect(creditAgainstTaxDoc).toContain("<DocumentType>6</DocumentType>");

    // Inbox musí konformní ISDOC dobropis načíst zpět se zápornou částkou i v položkách (unitPriceMinor < 0)
    const parsedCredit = extractDocumentMetadata("DOB2026-0005.isdoc", creditIsdoc);
    expect(parsedCredit.totalMinor).toBe(-121000);
    expect(parsedCredit.subtotalMinor).toBe(-100000);
    expect(parsedCredit.vatTotalMinor).toBe(-21000);
    expect(parsedCredit.isCreditNote).toBe(true);
    expect(parsedCredit.items?.[0]?.unitPriceMinor).toBe(-100000);

    // Přijatý dobropis z Inboxu v POHODA XML nesmí otočit vstupní DPH do kladných čísel
    const creditPurchasePohoda = buildPohodaXml("08765430", [], {
      purchases: [
        {
          id: "pur-cr-1",
          docType: "received_invoice",
          number: "PF2026-CR1",
          externalNumber: "DOB2026-0005",
          description: "Přijatý dobropis",
          receivedDate: "2026-03-16",
          issueDate: "2026-03-15",
          duzp: "2026-03-15",
          dueDate: "2026-03-29",
          variableSymbol: "20260005",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          subtotalMinor: -100000,
          vatTotalMinor: -21000,
          totalMinor: -121000,
          itemsJson: JSON.stringify(parsedCredit.items),
          supplier: { name: "Dodavatel s.r.o.", ico: "12345679", dic: "CZ12345679" },
        },
      ],
    });
    expect(creditPurchasePohoda).toContain("<typ:priceHigh>-1000.00</typ:priceHigh>");
    expect(creditPurchasePohoda).toContain("<typ:priceHighVAT>-210.00</typ:priceHighVAT>");

    // Inbox musí placený DD k přijaté platbě (DocumentType 5, PayableAmount 0) načíst jako 1210 Kč a označit isPaidAdvanceTaxDoc
    const paidTaxDocIsdoc = buildIsdocXml(
      makeSampleExportInvoice({
        docType: "tax_document",
        number: "DD2026-0099",
        subtotalMinor: 100000,
        vatTotalMinor: 21000,
        totalMinor: 121000,
      }),
    );
    const parsedTaxDoc = extractDocumentMetadata("DD2026-0099.isdoc", paidTaxDocIsdoc);
    expect(parsedTaxDoc.totalMinor).toBe(121000);
    expect(parsedTaxDoc.isPaidAdvanceTaxDoc).toBe(true);

    // ISDOC A.6 dobropis se smíšenými znaménky řádků (+60 +40 -20 = +80 Kč) -> Inbox musí převrátit VŠECHNA znaménka (-60 -40 +20 = -80 Kč)
    const mixedCreditIsdoc = buildIsdocXml(
      makeSampleExportInvoice({
        docType: "credit_note",
        number: "DOB2026-MIX",
        originalDocumentNumber: "2026-0001",
        correctionReason: "Částečná korekce se zápočtem",
        subtotalMinor: -8000,
        vatTotalMinor: -1680,
        totalMinor: -9680,
        items: [
          {
            description: "Položka A",
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: -6000,
            vatRate: 21,
            taxCategory: "standard",
            subtotalMinor: -6000,
            vatMinor: -1260,
            totalMinor: -7260,
          },
          {
            description: "Položka B",
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: -4000,
            vatRate: 21,
            taxCategory: "standard",
            subtotalMinor: -4000,
            vatMinor: -840,
            totalMinor: -4840,
          },
          {
            description: "Storno slevy (zápočet)",
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: 2000,
            vatRate: 21,
            taxCategory: "standard",
            subtotalMinor: 2000,
            vatMinor: 420,
            totalMinor: 2420,
          },
        ],
      }),
    );
    validateIsdocAgainstXsd(mixedCreditIsdoc);
    const parsedMixed = extractDocumentMetadata("DOB2026-MIX.isdoc", mixedCreditIsdoc);
    expect(parsedMixed.totalMinor).toBe(-9680);
    expect(parsedMixed.items?.map((i) => i.unitPriceMinor)).toEqual([-6000, -4000, 2000]);
  });

  it("POHODA XML podporuje řádkové členění DPH u smíšeného režimu a správně přepočte cizoměnový pokladní doklad", () => {
    const mixedInv = makeSampleExportInvoice({
      number: "2026-0400",
      subtotalMinor: 150000,
      vatTotalMinor: 21000,
      totalMinor: 171000,
      items: [
        {
          description: "Materiál 21%",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 100000,
          vatRate: 21,
          taxCategory: "standard",
          subtotalMinor: 100000,
          vatMinor: 21000,
          totalMinor: 121000,
        },
        {
          description: "Stavební práce PDP",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 50000,
          vatRate: 0,
          taxCategory: "domestic_rc_92a",
          subtotalMinor: 50000,
          vatMinor: 0,
          totalMinor: 50000,
        },
      ],
    });
    const xml = buildPohodaXml("08765430", [mixedInv], {
      cashVouchers: [
        {
          id: "v-eur",
          number: "PPD-EUR-1",
          direction: "in",
          status: "active",
          issuedAt: "2026-03-15",
          amountMinor: 11200, // 112 EUR
          currency: "EUR",
          exchangeRate: "25.00",
          exchangeRateAmount: 1,
          counterpartyName: "Zákazník EUR",
          description: "Hotovost EUR",
        },
      ],
    });
    expect(xml).toContain("<typ:ids>UDpdp</typ:ids>");
    expect(xml).toContain("<vch:cashAccount><typ:ids>POK-EUR</typ:ids></vch:cashAccount>");
    expect(xml).toContain("<typ:priceNone>2800.00</typ:priceNone>");
    expect(xml).toContain("<typ:rate>25</typ:rate>");
  });

  it("zákonné náležitosti (§ 29 ZDPH, NOZ § 435, PDP kód 3 vs 11, explicitní 0 % DPH přes API)", () => {
    expect(defaultLineTaxCategoryForRegime("domestic", 0)).toBe("standard");
    expect(PDP_SUBJECT_CODES.find((c) => c.code === "3")?.label).toContain("nemovité věci");
    expect(PDP_SUBJECT_CODES.find((c) => c.code === "11")?.label).toContain("emise");

    const base = {
      docType: "invoice" as const,
      vatStatus: "vat_payer" as const,
      vatRegime: "domestic" as const,
      issueDate: "2026-03-15",
      duzp: "2026-03-15",
      dueDate: "2026-03-29",
      paymentMethod: "bank_transfer",
      currency: "CZK",
      exchangeRate: 1,
      exchangeRateAmount: 1,
      exchangeRateDate: null,
      exchangeRateSource: "czk",
      totalMinor: 121000,
      totalCzkMinor: 121000,
      supplier: SUPPLIER_VAT,
      customer: CUSTOMER_CZ,
      items: [{ description: "Práce", quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 21, taxCategory: "standard" as const }],
    };

    expect(
      validateForIssue({ ...base, supplier: { ...SUPPLIER_VAT, street: "", city: "" } }).ok,
    ).toBe(false);
    expect(
      validateForIssue({ ...base, customer: { ...CUSTOMER_CZ, street: "", city: "" } }).ok,
    ).toBe(false);
    expect(
      validateForIssue({ ...base, supplier: { ...SUPPLIER_VAT, registryNote: "" } }).ok,
    ).toBe(false);
  });

  it("Roundtable QA regrese: bankovní validace mod-11, unikátní VS, CSV § 37a základ, ISDOC sleva, prázdná protistrana 270k, storno PDF bez QR", async () => {
    // 1. Validace českých bankovních účtů (ČNB mod-11 + číselník bank) a zahraničních IBANů
    expect(validateCzechBankAccount("19-2000145399/0800").ok).toBe(true);
    expect(validateCzechBankAccount("2000145399/2010").ok).toBe(true);
    expect(validateCzechBankAccount("1234567890/0800").ok).toBe(false); // mod-11 chyba
    expect(validateCzechBankAccount("2104891234/2010").ok).toBe(false); // starý vadný placeholder
    expect(validateCzechBankAccount("2000145399/9999").ok).toBe(false); // neznámá banka
    expect(validateCzechBankAccount("abc/defg").ok).toBe(false);
    expect(validateBankAccountInput({ iban: "DE89370400440532013000", currency: "EUR" }).ok).toBe(true);
    expect(validateBankAccountInput({ accountNumber: "abc/defg", currency: "CZK" }).ok).toBe(false);
    expect(czechAccountToIban("1234567890/0800")).toBe("");

    // 2. Unikátní VS mezi číselnými řadami a čisté automatické bankovní párování
    const vsInv = extractVariableSymbol("2026-0001", "invoice");
    const vsProf = extractVariableSymbol("Z-2026-0001", "proforma");
    const vsCred = extractVariableSymbol("D-2026-0001", "credit_note");
    const vsDeb = extractVariableSymbol("V-2026-0001", "debit_note");
    const vsRec = extractVariableSymbol("P-2026-0001", "sales_receipt");
    const vsDd = extractVariableSymbol("DD-2026-0001", "tax_document");
    expect(new Set([vsInv, vsProf, vsCred, vsDeb, vsRec, vsDd]).size).toBe(6);
    expect(vsInv).toBe("20260001");
    expect(vsProf).toBe("920260001");
    // Párování příchozí platby s VS faktury spáruje jednoznačně fakturu (bez kolize se zálohou)
    const matchRes = suggestBankMatch(
      {
        companyId: "c1",
        direction: "credit",
        currency: "CZK",
        amountMinor: 20_000,
        variableSymbol: vsInv,
        counterpartyAccount: "",
      },
      [
        { id: "inv-1", companyId: "c1", status: "issued", docType: "invoice", currency: "CZK", totalMinor: 20_000, paidMinor: 0, variableSymbol: vsInv },
        { id: "prof-1", companyId: "c1", status: "issued", docType: "proforma", currency: "CZK", totalMinor: 20_000, paidMinor: 0, variableSymbol: vsProf },
      ],
    );
    expect(matchRes.invoiceId).toBe("inv-1");

    // 3. CSV export u § 37a vyúčtovací faktury exportuje rozdílový základ (ne plných 50 000 Kč)
    const settleTotals = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 5_000_000, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
      currency: "CZK",
      advanceDeductions: [
        {
          sourceNumber: "DD-2026-0001",
          sourceDate: "2026-12-01",
          taxRate: 21,
          baseMinor: 2_479_339,
          vatMinor: 520_661,
          totalMinor: 3_000_000,
          wasTaxed: true,
        },
      ],
    });
    const settleInv = makeSampleExportInvoice({
      number: "2026-0005",
      subtotalMinor: settleTotals.subtotalMinor,
      vatTotalMinor: settleTotals.taxableVatTotalMinor,
      totalMinor: settleTotals.totalMinor,
      vatBreakdownJson: JSON.stringify(
        buildVatBreakdownSnapshot(settleTotals, {
          currency: "CZK",
          exchangeRate: "1",
          exchangeRateAmount: 1,
          exchangeRateDate: null,
        }),
      ),
      advanceDeductions: [
        {
          sourceNumber: "DD-2026-0001",
          sourceDate: "2026-12-01",
          taxRate: 21,
          baseMinor: 2_479_339,
          vatMinor: 520_661,
          totalMinor: 3_000_000,
          wasTaxed: true,
        },
      ],
      items: [
        {
          description: "Konzultace",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 5_000_000,
          vatRate: 21,
          taxCategory: "standard",
          subtotalMinor: 5_000_000,
          vatMinor: 1_050_000,
          totalMinor: 6_050_000,
        },
      ],
    });
    const csv = buildInvoicesCsv([settleInv]);
    expect(csv).toContain("25206,61;5293,39;30500,00");
    expect(csv).not.toContain("50000,00;5293,39");

    // 4. ISDOC s dokladovou slevou: UnitPrice × Quantity = LineExtensionAmount
    const discTotals = calculateInvoiceTotals({
      items: [{ quantityMilli: 10_000, unitPriceMinor: 150_050, vatRate: 21 }],
      vatMode: "standard",
      discountPercent: 10,
      roundToWhole: false,
      currency: "CZK",
    });
    const discInv = makeSampleExportInvoice({
      discountPercent: 10,
      subtotalMinor: discTotals.subtotalMinor,
      vatTotalMinor: discTotals.vatTotalMinor,
      totalMinor: discTotals.totalMinor,
      items: [
        {
          description: "Vývoj",
          quantityMilli: 10_000,
          unit: "hod",
          unitPriceMinor: 150_050,
          vatRate: 21,
          taxCategory: "standard",
          subtotalMinor: discTotals.items[0].subtotalMinor,
          vatMinor: discTotals.items[0].vatMinor,
          totalMinor: discTotals.items[0].totalMinor,
        },
      ],
    });
    const discIsdoc = buildIsdocXml(discInv);
    validateIsdocAgainstXsd(discIsdoc);
    expect(discIsdoc).toContain("<LineExtensionAmount>13504.50</LineExtensionAmount>");
    expect(discIsdoc).toContain("<UnitPrice>1350.45</UnitPrice>");

    // 5. Prázdná protistrana neobchází denní hotovostní limit 270 000 Kč
    const unnamedCheck = evaluateDailyCashLimit({
      date: "2026-12-07",
      direction: "in",
      counterpartyName: "",
      newAmountCzkMinor: 20_000_000,
      existingSameDayEntries: [
        { counterpartyName: "", amountCzkMinor: 20_000_000, direction: "in" },
      ],
    });
    expect(unnamedCheck.ok).toBe(false);

    // 6. Stornované a konceptové PDF nikdy neobsahuje platební QR kód
    const pdfBase = {
      number: "2026-0099",
      docType: "invoice" as const,
      issueDate: "2026-12-07",
      duzp: "2026-12-07",
      dueDate: "2026-12-21",
      paymentMethod: "bank_transfer",
      variableSymbol: "20260099",
      constantSymbol: "0308",
      currency: "CZK",
      vatMode: "standard" as const,
      roundToWhole: false,
      showQr: true,
      spaydString: "SPD*1.0*ACC:CZ6508000000192000145399*AM:1210.00*CC:CZK*X-VS:20260099",
      noteBefore: "",
      noteAfter: "Děkujeme za spolupráci.",
      supplier: SUPPLIER_VAT,
      customer: { ...CUSTOMER_CZ, country: "Německo" },
      bank: BANK_CZ,
      items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
    };
    const cancelledPdf = await generateInvoicePdfBuffer({ ...pdfBase, status: "cancelled" });
    const issuedPdf = await generateInvoicePdfBuffer({ ...pdfBase, status: "issued" });
    expect(cancelledPdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(issuedPdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    // Vystavené PDF obsahuje embedovaný PNG obrázek QR kódu (/Subtype /Image), stornované nikoli
    expect(issuedPdf.includes(Buffer.from("/Subtype /Image"))).toBe(true);
    expect(cancelledPdf.includes(Buffer.from("/Subtype /Image"))).toBe(false);
    const draftPdf = await generateInvoicePdfBuffer({ ...pdfBase, status: "draft" });
    expect(draftPdf.includes(Buffer.from("/Subtype /Image"))).toBe(false);
  });

  it("Regrese Council R1: bankovní dualita, ČNB 256 kódy, VS dodavatele, vyúčtovaná záloha, ISDOC TaxedDeposit VS a POHODA sleva", async () => {
    // 1. Nelze kombinovat české číslo účtu a cizí zahraniční IBAN
    const mixed = validateBankAccountInput({
      accountNumber: "19-2000145399/0800",
      iban: "DE89370400440532013000",
    });
    expect(mixed.ok).toBe(false);
    // Samostatný zahraniční IBAN bez čísla účtu projde
    const foreignOnly = validateBankAccountInput({
      accountNumber: "",
      iban: "DE89370400440532013000",
    });
    expect(foreignOnly.ok).toBe(true);
    if (foreignOnly.ok) {
      expect(foreignOnly.iban).toBe("DE89370400440532013000");
    }

    // 1b. Importovaný český doklad s accountNumber bez "/kód banky" + platný CZ IBAN:
    // doplní kód banky z IBANu a znormalizuje na "6755832339/0800"
    const bareWithCzIban = validateBankAccountInput({
      accountNumber: "6755832339",
      iban: "CZ6608000000006755832339",
    });
    expect(bareWithCzIban.ok).toBe(true);
    if (bareWithCzIban.ok) {
      expect(bareWithCzIban.accountNumber).toBe("6755832339/0800");
      expect(bareWithCzIban.bankCode).toBe("0800");
      expect(bareWithCzIban.iban).toBe("CZ6608000000006755832339");
    }
    // Explicitně zadaný jiný kód banky za lomítkem se NIKDY nepřepíše a zamítne se
    const mismatchedBankCode = validateBankAccountInput({
      accountNumber: "6755832339/2010",
      iban: "CZ6608000000006755832339",
    });
    expect(mismatchedBankCode.ok).toBe(false);
    // Odlišné číslo účtu bez lomítka oproti CZ IBANu se také zamítne
    const mismatchedBareNumber = validateBankAccountInput({
      accountNumber: "2000145399",
      iban: "CZ6608000000006755832339",
    });
    expect(mismatchedBareNumber.ok).toBe(false);

    // 1c. Čištění úvodního „Záloha na …“ z položky při předvyplnění vyúčtovací faktury
    expect(
      stripDepositPrefixFromItemDescription(
        "Záloha na IT služby spojené s údržbou a zabezpečením firemní IT infrastruktury.",
      ),
    ).toBe("IT služby spojené s údržbou a zabezpečením firemní IT infrastruktury.");
    expect(stripDepositPrefixFromItemDescription("Záloha na vývoj e-shopu")).toBe("Vývoj e-shopu");
    expect(stripDepositPrefixFromItemDescription("Záloha - konzultace")).toBe("Konzultace");
    expect(stripDepositPrefixFromItemDescription("Záloha")).toBe("Záloha");
    expect(stripDepositPrefixFromItemDescription("IT konzultace")).toBe("IT konzultace");

    // 1d. Více příjemců e-mailu oddělených středníkem (;)
    expect(parseEmailRecipients("a@firma.cz; b@firma.cz; A@FIRMA.CZ;")).toEqual({
      ok: true,
      recipients: ["a@firma.cz", "b@firma.cz"],
    });
    expect(parseEmailRecipients("fakturace@firma.cz")).toEqual({
      ok: true,
      recipients: ["fakturace@firma.cz"],
    });
    expect(parseEmailRecipients("a@firma.cz; neplatny").ok).toBe(false);
    expect(parseEmailRecipients(" ; ").ok).toBe(false);
    expect(
      parseEmailRecipients(
        Array.from({ length: 11 }, (_, i) => `u${i}@firma.cz`).join("; "),
      ).ok,
    ).toBe(false);

    // 2. Aktivní kódy bank dle ČNB 256 (včetně 6600, 7101, 8610, 8620, 8660)
    for (const code of ["6600", "7101", "8610", "8620", "8660"]) {
      const accCheck = validateCzechBankAccount(`2000145399/${code}`);
      expect(accCheck.ok).toBe(true);
    }

    // 3. extractVariableSymbol bez docType (import dodavatele) nepředřazuje prefix dokladu
    expect(extractVariableSymbol("P-2026-0001")).toBe("20260001");
    expect(extractVariableSymbol("D-2026-0001")).toBe("20260001");
    expect(extractVariableSymbol("P-2026-0001", "sales_receipt")).toBe("620260001");
    expect(extractVariableSymbol("DD-2026-0001", "tax_document")).toBe("520260001");

    // 4. Vyúčtovaná zálohová faktura (quoteStatus="converted") nelze dále hradit ani spárovat v bance
    const settledProforma = {
      status: "issued",
      docType: "proforma",
      quoteStatus: "converted",
      totalMinor: 100_000,
      paidMinor: 50_000,
    };
    expect(invoicePaymentEligibility(settledProforma).ok).toBe(false);
    expect(
      checkBankPairing(
        {
          direction: "credit",
          currency: "CZK",
          amountMinor: 50_000,
          matchStatus: "unmatched",
          paymentId: null,
        },
        { kind: "invoice", currency: "CZK", ...settledProforma },
      ).ok,
    ).toBe(false);

    // 5. ISDOC <TaxedDeposit><VariableSymbol> používá 5... VS daňového dokladu (a projde XSD)
    const settleTotals = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 5_000_000, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
      currency: "CZK",
      advanceDeductions: [
        {
          sourceNumber: "DD-2026-0001",
          taxRate: 21,
          baseMinor: 2_479_339,
          vatMinor: 520_661,
          totalMinor: 3_000_000,
          wasTaxed: true,
        },
      ],
    });
    const settleIsdoc = buildIsdocXml(
      makeSampleExportInvoice({
        subtotalMinor: settleTotals.subtotalMinor,
        vatTotalMinor: settleTotals.vatTotalMinor,
        totalMinor: settleTotals.totalMinor,
        proformaDeductionMinor: 3_000_000,
        advanceDeductions: [
          {
            sourceNumber: "DD-2026-0001",
            sourceDate: "2026-03-01",
            taxRate: 21,
            baseMinor: 2_479_339,
            vatMinor: 520_661,
            totalMinor: 3_000_000,
            wasTaxed: true,
          },
        ],
        items: [
          {
            description: "Dodávka",
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: 5_000_000,
            vatRate: 21,
            taxCategory: "standard",
            subtotalMinor: 5_000_000,
            vatMinor: 1_050_000,
            totalMinor: 6_050_000,
          },
        ],
      }),
    );
    validateIsdocAgainstXsd(settleIsdoc);
    expect(settleIsdoc).toContain("<VariableSymbol>520260001</VariableSymbol>");

    // 6. POHODA XML s dokladovou slevou emituje <inv:discountPercentage> + původní <typ:unitPrice>
    // (bez ztráty přesnosti při velkém množství × nízká jednotková cena, např. 10 000 ks × 0,03 Kč)
    const discTotals = calculateInvoiceTotals({
      items: [
        { quantityMilli: 10_000, unitPriceMinor: 150_050, vatRate: 21 },
        { quantityMilli: 10_000_000, unitPriceMinor: 3, vatRate: 21 },
      ],
      vatMode: "standard",
      discountPercent: 10,
      roundToWhole: false,
      currency: "CZK",
    });
    const pohodaXml = buildPohodaXml(SUPPLIER_VAT.ico, [
      makeSampleExportInvoice({
        discountPercent: 10,
        subtotalMinor: discTotals.subtotalMinor,
        vatTotalMinor: discTotals.vatTotalMinor,
        totalMinor: discTotals.totalMinor,
        items: [
          {
            description: "Vývoj",
            quantityMilli: 10_000,
            unit: "hod",
            unitPriceMinor: 150_050,
            vatRate: 21,
            taxCategory: "standard",
            subtotalMinor: discTotals.items[0].subtotalMinor,
            vatMinor: discTotals.items[0].vatMinor,
            totalMinor: discTotals.items[0].totalMinor,
          },
          {
            description: "API volání",
            quantityMilli: 10_000_000,
            unit: "ks",
            unitPriceMinor: 3,
            vatRate: 21,
            taxCategory: "standard",
            subtotalMinor: discTotals.items[1].subtotalMinor,
            vatMinor: discTotals.items[1].vatMinor,
            totalMinor: discTotals.items[1].totalMinor,
          },
        ],
      }),
    ]);
    expect(pohodaXml).toContain("<inv:discountPercentage>10</inv:discountPercentage>");
    expect(pohodaXml).toContain("<typ:unitPrice>1500.50</typ:unitPrice>");
    expect(pohodaXml).toContain("<typ:price>13504.50</typ:price>");
    expect(pohodaXml).toContain("<typ:unitPrice>0.03</typ:unitPrice>");
    expect(pohodaXml).toContain("<typ:price>270.00</typ:price>");

    // 7. ISDOC <TaxedDeposit><VariableSymbol> preferuje uložený sourceVariableSymbol daňového dokladu
    const customVsIsdoc = buildIsdocXml(
      makeSampleExportInvoice({
        subtotalMinor: settleTotals.subtotalMinor,
        vatTotalMinor: settleTotals.vatTotalMinor,
        totalMinor: settleTotals.totalMinor,
        proformaDeductionMinor: 3_000_000,
        advanceDeductions: [
          {
            sourceNumber: "DD-2026-0001",
            sourceVariableSymbol: "8520260001",
            sourceDate: "2026-03-01",
            taxRate: 21,
            baseMinor: 2_479_339,
            vatMinor: 520_661,
            totalMinor: 3_000_000,
            wasTaxed: true,
          },
        ],
        items: [
          {
            description: "Dodávka",
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: 5_000_000,
            vatRate: 21,
            taxCategory: "standard",
            subtotalMinor: 5_000_000,
            vatMinor: 1_050_000,
            totalMinor: 6_050_000,
          },
        ],
      }),
    );
    validateIsdocAgainstXsd(customVsIsdoc);
    expect(customVsIsdoc).toContain("<VariableSymbol>8520260001</VariableSymbol>");

    // 8. Vyúčtovaná záloha na PDF potlačí platební QR i výzvu k úhradě
    const settledProformaPdf = await generateInvoicePdfBuffer({
      number: "Z-2026-0001",
      docType: "proforma",
      status: "issued",
      quoteStatus: "converted",
      issueDate: "2026-12-07",
      duzp: "2026-12-07",
      dueDate: "2026-12-21",
      paymentMethod: "bank_transfer",
      variableSymbol: "920260001",
      constantSymbol: "0308",
      currency: "CZK",
      vatMode: "standard",
      roundToWhole: false,
      showQr: true,
      spaydString: "SPD*1.0*ACC:CZ6508000000192000145399*AM:1210.00*CC:CZK*X-VS:920260001",
      noteBefore: "",
      noteAfter: "",
      supplier: SUPPLIER_VAT,
      customer: CUSTOMER_CZ,
      bank: BANK_CZ,
      items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
    });
    expect(settledProformaPdf.includes(Buffer.from("/Subtype /Image"))).toBe(false);
    const { text: settledProformaText } = await inspectPdf(settledProformaPdf);
    expect(settledProformaText).toContain("vyúčtována konečnou fakturou");

    // 9. Hotovostní limit § 4 zák. 254/2004 Sb. sčítá varianty právní formy i shodu IČO
    const legalFormVariantCheck = evaluateDailyCashLimit({
      date: "2026-12-07",
      direction: "in",
      counterpartyName: "ACME, s. r. o.",
      newAmountCzkMinor: 15_000_000,
      existingSameDayEntries: [
        { counterpartyName: "ACME s.r.o.", amountCzkMinor: 15_000_000, direction: "in" },
      ],
    });
    expect(legalFormVariantCheck.ok).toBe(false);
    const sameIcoDiffNameCheck = evaluateDailyCashLimit({
      date: "2026-12-07",
      direction: "out",
      counterpartyName: "Alza",
      counterpartyIco: "27082440",
      newAmountCzkMinor: 15_000_000,
      existingSameDayEntries: [
        {
          counterpartyName: "Alza.cz a.s.",
          counterpartyIco: "27082440",
          amountCzkMinor: 15_000_000,
          direction: "out",
        },
      ],
    });
    expect(sameIcoDiffNameCheck.ok).toBe(false);

    // 10. Anglické PDF přeloží i nově doplněné státy EU (Litva, Slovinsko, Rumunsko)
    const ltPdf = await generateInvoicePdfBuffer({
      number: "2026-0101",
      docType: "invoice",
      status: "issued",
      printLanguage: "en",
      issueDate: "2026-12-07",
      duzp: "2026-12-07",
      dueDate: "2026-12-21",
      paymentMethod: "bank_transfer",
      variableSymbol: "20260101",
      constantSymbol: "0308",
      currency: "EUR",
      vatMode: "reverse_charge",
      vatRegime: "eu_service_rc",
      roundToWhole: false,
      showQr: false,
      spaydString: "",
      noteBefore: "",
      noteAfter: "",
      supplier: SUPPLIER_VAT,
      customer: { ...CUSTOMER_CZ, country: "Litva", dic: "LT100001234512" },
      bank: BANK_CZ,
      items: [{ description: "Consulting", quantityMilli: 1000, unit: "pcs", unitPriceMinor: 100_000, vatRate: 0 }],
    });
    const { text: ltText } = await inspectPdf(ltPdf);
    expect(ltText).toContain("Lithuania");
    expect(ltText).not.toContain("Litva");

    // 11. Částečně / plně uhrazená faktura na PDF zobrazí Celkem / Již uhrazeno / Zbývá uhradit a při 0 potlačí QR
    const partialPaidBase = {
      number: "2026-0102",
      docType: "invoice" as const,
      status: "issued",
      issueDate: "2026-12-07",
      duzp: "2026-12-07",
      dueDate: "2026-12-21",
      paymentMethod: "bank_transfer",
      variableSymbol: "20260102",
      constantSymbol: "0308",
      currency: "CZK",
      vatMode: "standard" as const,
      roundToWhole: false,
      showQr: true,
      spaydString: "SPD*1.0*ACC:CZ6508000000192000145399*AM:1210.00*CC:CZK*X-VS:20260102",
      noteBefore: "",
      noteAfter: "",
      supplier: SUPPLIER_VAT,
      customer: CUSTOMER_CZ,
      bank: BANK_CZ,
      items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
    };
    const partialPdf = await generateInvoicePdfBuffer({ ...partialPaidBase, paidMinor: 30_000 });
    expect(partialPdf.includes(Buffer.from("/Subtype /Image"))).toBe(true);
    const { text: partialText } = await inspectPdf(partialPdf);
    expect(partialText).toContain("Již uhrazeno");
    expect(partialText).toContain("Zbývá uhradit");
    expect(partialText).toContain("910");

    const fullyPaidPdf = await generateInvoicePdfBuffer({ ...partialPaidBase, paidMinor: 121_000 });
    expect(fullyPaidPdf.includes(Buffer.from("/Subtype /Image"))).toBe(false);
    const { text: fullyPaidText } = await inspectPdf(fullyPaidPdf);
    expect(fullyPaidText).toContain("Uhrazeno — neplaťte");

    // Po zrušení platby (paidMinor = 0, i při starém prázdném spaydString) PDF znovu vygeneruje QR pro plnou částku
    const reversedPaymentPdf = await generateInvoicePdfBuffer({
      ...partialPaidBase,
      paidMinor: 0,
      spaydString: "",
    });
    expect(reversedPaymentPdf.includes(Buffer.from("/Subtype /Image"))).toBe(true);
  });

  it("Round 15 regrese: 21%→12% (2024), ne-zákonný 2023 15%→21%, mix 10%+0% knihy EUR, shodná agregátní DPH v ISDOC/POHODA, nákupy/pokladna/FX", () => {
    // 1. Zákonná změna 21 % -> 12 % od 1. 1. 2024 (příležitostná autobusová doprava dle metodiky GFŘ)
    const bus2024 = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 15_000_000, vatRate: 12 }],
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2024-02-01",
      advanceDeductions: [
        {
          sourceNumber: "DD-BUS-2023",
          sourceDate: "2023-12-10",
          taxRate: 21,
          baseMinor: 10_000_000,
          vatMinor: 2_100_000,
          totalMinor: 12_100_000,
          wasTaxed: true,
        },
      ],
    });
    expect(bus2024.totalMinor).toBe(5_600_000); // 100k*1.21 + 50k*1.12 - 121k = 56 000 Kč
    expect(bus2024.vatBreakdown.find((b) => b.rate === 21)?.differenceBaseMinor).toBe(0);
    expect(bus2024.vatBreakdown.find((b) => b.rate === 12)?.differenceBaseMinor).toBe(5_000_000);
    expect(bus2024.vatBreakdown.find((b) => b.rate === 12)?.differenceVatMinor).toBe(600_000);

    // 2. Stejný rok 2023 (15 % -> 21 % před účinností 1. 1. 2024) NENÍ zákonná změna sazby:
    // záloha v 15 % se vrátí ve 15 % bez pohlcení základu 21 % plnění!
    const nonStatutory2023 = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 10_000_000, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2023-06-15",
      advanceDeductions: [
        {
          sourceNumber: "DD-ERR-2023",
          sourceDate: "2023-03-10",
          taxRate: 15,
          baseMinor: 5_000_000,
          vatMinor: 750_000,
          totalMinor: 5_750_000,
          wasTaxed: true,
        },
      ],
    });
    const b21 = nonStatutory2023.vatBreakdown.find((b) => b.rate === 21)!;
    const b15 = nonStatutory2023.vatBreakdown.find((b) => b.rate === 15)!;
    expect(b21.baseMinor).toBe(10_000_000);
    expect(b21.differenceBaseMinor).toBe(10_000_000);
    expect(b15.baseMinor).toBe(0);
    expect(b15.differenceBaseMinor).toBe(-5_000_000);
    expect(b15.differenceVatMinor).toBe(-750_000);

    // 3. Mix 2023 (10 % EUR @ 25) + 2024 (0 % EUR @ 24) na knihy 2024 (0 % EUR @ 26):
    // jediný 0 % bucket (žádná duplicita!), LIFO spotřebuje nejprve 2024 0 % a zbytek 2023 10 % se vrací v kurzu 25.
    const mixedBooksEur = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 150_000, vatRate: 0 }],
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2024-02-15",
      currency: "EUR",
      exchangeRate: "26",
      exchangeRateAmount: 1,
      advanceDeductions: [
        {
          sourceNumber: "DD-BOOK-2023",
          sourceDate: "2023-12-01",
          taxRate: 10,
          baseMinor: 100_000,
          vatMinor: 10_000,
          totalMinor: 110_000,
          baseCzkMinor: 2_500_000,
          vatCzkMinor: 250_000,
          hasHistoricalCzk: true,
          historicalRate: 25,
          historicalRateAmount: 1,
          wasTaxed: true,
        },
        {
          sourceNumber: "DD-BOOK-2024",
          sourceDate: "2024-01-15",
          taxRate: 0,
          baseMinor: 100_000,
          vatMinor: 0,
          totalMinor: 100_000,
          baseCzkMinor: 2_400_000,
          vatCzkMinor: 0,
          hasHistoricalCzk: true,
          historicalRate: 24,
          historicalRateAmount: 1,
          wasTaxed: true,
        },
      ],
    });
    expect(mixedBooksEur.vatBreakdown.filter((b) => b.rate === 0)).toHaveLength(1);
    const b0Book = mixedBooksEur.vatBreakdown.find((b) => b.rate === 0)!;
    const b10Book = mixedBooksEur.vatBreakdown.find((b) => b.rate === 10)!;
    // 1500 EUR plnění: 1000 EUR pokryje 2023 10% záloha a 500 EUR pokryje 2024 0% záloha -> zbývá přeplatek 500 EUR v 0% @ 24 CZK/EUR!
    expect(b10Book.baseMinor).toBe(100_000);
    expect(b10Book.differenceBaseMinor).toBe(0);
    expect(b0Book.baseMinor).toBe(50_000);
    expect(b0Book.alreadyClaimedBaseMinor).toBe(100_000);
    expect(b0Book.differenceBaseMinor).toBe(-50_000);
    expect(b0Book.differenceBaseCzkMinor).toBe(-1_200_000); // -500 EUR * 24 CZK/EUR

    // 4. Shodná agregátní DPH (6k@12% = 720 Kč vs 2k@15% + 3k@10% + 1k@12% = 300+300+120 = 720 Kč):
    // jak ISDOC, tak POHODA musí rozpoznat přesun sazeb po sazbách a vypsat detailní řádky 15 %, 10 %, 12 %!
    const equalVatDeductions = [
      {
        sourceNumber: "DD-15",
        sourceDate: "2023-11-10",
        taxRate: 15,
        baseMinor: 200_000,
        vatMinor: 30_000,
        totalMinor: 230_000,
        wasTaxed: true,
      },
      {
        sourceNumber: "DD-10",
        sourceDate: "2023-12-10",
        taxRate: 10,
        baseMinor: 300_000,
        vatMinor: 30_000,
        totalMinor: 330_000,
        wasTaxed: true,
      },
    ];
    const eqTotals = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 600_000, vatRate: 12 }],
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2024-02-01",
      advanceDeductions: equalVatDeductions,
    });
    expect(eqTotals.vatTotalMinor).toBe(72_000);
    const eqExportInv = makeSampleExportInvoice({
      number: "2024-EQ-VAT",
      issueDate: "2024-02-01",
      duzp: "2024-02-01",
      dueDate: "2024-02-15",
      subtotalMinor: eqTotals.subtotalMinor,
      vatTotalMinor: eqTotals.vatTotalMinor,
      totalMinor: eqTotals.totalMinor,
      proformaDeductionMinor: 560_000,
      advanceDeductions: equalVatDeductions,
      items: [
        {
          description: "Plnění 12%",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 600_000,
          vatRate: 12,
          taxCategory: "standard",
          subtotalMinor: 600_000,
          vatMinor: 72_000,
          totalMinor: 672_000,
        },
      ],
    });
    const eqIsdoc = buildIsdocXml(eqExportInv);
    validateIsdocAgainstXsd(eqIsdoc);
    expect(eqIsdoc).toContain("<Percent>15</Percent>");
    expect(eqIsdoc).toContain("<Percent>10</Percent>");
    expect(eqIsdoc).toContain("<Percent>12</Percent>");
    const eqPohoda = buildPohodaXml(SUPPLIER_VAT.ico, [eqExportInv]);
    expect(eqPohoda).toContain("<inv:percentVAT>15</inv:percentVAT>");
    expect(eqPohoda).toContain("<inv:percentVAT>10</inv:percentVAT>");
    expect(eqPohoda).toContain("<inv:rateVAT>low</inv:rateVAT>");

    // 5. Samostatný nezdaněný pokladní doklad se subtotalMinor=0 -> POHODA nesmí vyexportovat 0.00!
    // + EUR přijatá faktura se 3×0.01 EUR a čárkovým kurzem "25,40" dorovná součet na hlavičku 0.76 Kč
    const pohodaExtra = buildPohodaXml(SUPPLIER_VAT.ico, [], {
      purchases: [
        {
          id: "pur-r15-eur",
          docType: "received_invoice",
          number: "DF-R15-EUR",
          externalNumber: "EXT-15",
          description: "Drobné položky EUR",
          receivedDate: "2026-03-10",
          issueDate: "2026-03-10",
          duzp: "2026-03-10",
          dueDate: "2026-03-24",
          variableSymbol: "15001",
          paymentMethod: "bank_transfer",
          currency: "EUR",
          exchangeRate: "25,40",
          exchangeRateAmount: 1,
          vatMode: "standard",
          subtotalMinor: 3,
          vatTotalMinor: 0,
          totalMinor: 3,
          subtotalCzkMinor: 76,
          vatTotalCzkMinor: 0,
          totalCzkMinor: 76,
          itemsJson: JSON.stringify([
            { description: "A", vatRate: 0, subtotalMinor: 1, vatMinor: 0, totalMinor: 1 },
            { description: "B", vatRate: 0, subtotalMinor: 1, vatMinor: 0, totalMinor: 1 },
            { description: "C", vatRate: 0, subtotalMinor: 1, vatMinor: 0, totalMinor: 1 },
          ]),
          supplier: { name: "EU Supplier" },
        },
      ],
      cashVouchers: [
        {
          id: "vch-r15-1",
          number: "PPD-R15-1",
          direction: "in",
          amountMinor: 250_000,
          subtotalMinor: 0,
          vatMinor: 0,
          vatRate: 0,
          currency: "CZK",
          issuedAt: "2026-03-15",
          counterpartyName: "Hotovostní klient",
          description: "Importovaný pokladní doklad",
        },
      ],
    });
    expect(pohodaExtra).toContain("<typ:rate>25.40</typ:rate>");
    expect(pohodaExtra).toContain("<typ:priceNone>0.76</typ:priceNone>");
    expect(pohodaExtra).toContain("<typ:priceNone>2500.00</typ:priceNone>");

    // 6. resolveStoredCzkMinor zachová ruční/zděděný kurz 1/1, ale u neověřeného cizího kurzu vrátí 0
    expect(
      resolveStoredCzkMinor({
        minor: 100_000,
        storedCzkMinor: null,
        currency: "EUR",
        exchangeRate: "1",
        exchangeRateAmount: 1,
        exchangeRateMilli: 1000,
        exchangeRateSource: "inherited",
      }),
    ).toBe(100_000);
    expect(
      resolveStoredCzkMinor({
        minor: 100_000,
        storedCzkMinor: null,
        currency: "EUR",
        exchangeRate: "1",
        exchangeRateAmount: 1,
        exchangeRateMilli: 1000,
        exchangeRateSource: "cnb",
      }),
    ).toBe(0);
  });

  it("Round 16 regrese: vícesazbový § 37a s targetTaxRate i bez něj, nedatovaný slice před 2024, výstupní DPH bez duplikace a vícesazbový pokladní doklad v POHODA", () => {
    // 1. Vícesazbová faktura 2024 (12 % autobus + 21 % konzultace) + 2023 21% záloha na autobus (`targetTaxRate: 12`):
    // autobus je 100% pokryt zálohou, k úhradě zbývá přesně 121 Kč za konzultaci!
    const mixedBus = calculateInvoiceTotals({
      items: [
        { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 12 },
        { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 21 },
      ],
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2024-01-15",
      advanceDeductions: [
        {
          sourceNumber: "DD-BUS-MIX",
          sourceDate: "2023-12-10",
          taxRate: 21,
          targetTaxRate: 12,
          baseMinor: 10_000,
          vatMinor: 2_100,
          totalMinor: 12_100,
          wasTaxed: true,
        },
      ],
    });
    expect(mixedBus.totalMinor).toBe(12_100);
    expect(mixedBus.vatBreakdown.find((b) => b.rate === 21)?.differenceVatMinor).toBe(2_100);
    expect(mixedBus.vatBreakdown.find((b) => b.rate === 12)).toBeUndefined();

    // 2. Vícesazbová faktura 2024 (12 % + 0 %) + 2023 15% záloha bez `targetTaxRate`:
    // 15 % -> 12 % je jediný zákonný cíl -> automaticky pokryje 12% řádek a zachová 0% řádek!
    const mixed15to12And0 = calculateInvoiceTotals({
      items: [
        { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 12 },
        { quantityMilli: 1000, unitPriceMinor: 5_000, vatRate: 0 },
      ],
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2024-02-01",
      advanceDeductions: [
        {
          sourceNumber: "DD-15-MIX",
          sourceDate: "2023-12-10",
          taxRate: 15,
          baseMinor: 10_000,
          vatMinor: 1_500,
          totalMinor: 11_500,
          wasTaxed: true,
        },
      ],
    });
    expect(mixed15to12And0.totalMinor).toBe(5_000);
    expect(mixed15to12And0.vatBreakdown.find((b) => b.rate === 15)?.differenceBaseMinor).toBe(0);
    expect(mixed15to12And0.vatBreakdown.find((b) => b.rate === 0)?.baseMinor).toBe(5_000);

    // 3. Nedatovaná 15% záloha na před-2024 faktuře (`duzp: "2023-06-01"`) nesmí spustit 2024 přechod!
    const undatedPre2024 = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 12 }],
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2023-06-01",
      advanceDeductions: [
        {
          sourceNumber: "DD-UNDATED",
          sourceDate: "",
          taxRate: 15,
          baseMinor: 10_000,
          vatMinor: 1_500,
          totalMinor: 11_500,
          wasTaxed: true,
        },
      ],
    });
    expect(undatedPre2024.vatBreakdown.find((b) => b.rate === 12)?.differenceBaseMinor).toBe(10_000);
    expect(undatedPre2024.vatBreakdown.find((b) => b.rate === 15)?.differenceBaseMinor).toBe(-10_000);

    // 4. resolveInvoiceOutputVatCzkMinor nezdvojuje DPH u plně pokrytých vyúčtování ani u neověřeného cizího kurzu
    const fullSettle = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
      advanceDeductions: [
        {
          sourceNumber: "DD-FULL",
          sourceDate: "2026-01-05",
          taxRate: 21,
          baseMinor: 10_000,
          vatMinor: 2_100,
          totalMinor: 12_100,
          wasTaxed: true,
        },
      ],
    });
    expect(
      resolveInvoiceOutputVatCzkMinor({
        currency: "CZK",
        vatTotalMinor: 2_100, // starší hrubý sloupec
        vatTotalCzkMinor: 0,
        proformaDeductionMinor: 12_100,
        vatBreakdownJson: JSON.stringify(
          buildVatBreakdownSnapshot(fullSettle, {
            currency: "CZK",
            exchangeRate: "1",
            exchangeRateAmount: 1,
            exchangeRateDate: null,
          }),
        ),
      }),
    ).toBe(0);
    expect(
      resolveInvoiceOutputVatCzkMinor({
        currency: "CZK",
        vatTotalMinor: 2_100,
        vatTotalCzkMinor: 0,
        proformaDeductionMinor: 12_100,
        vatBreakdownJson: null,
      }),
    ).toBe(0);
    // Neověřený cizí doklad s 1:1 zamořeným storedCzkMinor vrací 0!
    expect(
      resolveStoredCzkMinor({
        minor: 100_000,
        storedCzkMinor: 100_000,
        currency: "EUR",
        exchangeRate: "1",
        exchangeRateAmount: 1,
        exchangeRateMilli: 1000,
        exchangeRateSource: "cnb",
      }),
    ).toBe(0);

    // 5. Vícesazbový pokladní doklad (0 %: 100 Kč + 21 %: 100 Kč + 21 Kč DPH = 221 Kč) v POHODA XML
    const mixedVchXml = buildPohodaXml(SUPPLIER_VAT.ico, [], {
      cashVouchers: [
        {
          id: "vch-r16-mix",
          number: "PPD-MIX-1",
          direction: "in",
          amountMinor: 22_100,
          subtotalMinor: 20_000,
          vatMinor: 2_100,
          vatRate: 21,
          itemsJson: JSON.stringify([
            { description: "Osvobozeno", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 },
            { description: "Zdaněno 21%", vatRate: 21, subtotalMinor: 10_000, vatMinor: 2_100, totalMinor: 12_100 },
          ]),
          currency: "CZK",
          issuedAt: "2026-05-10",
          counterpartyName: "Klient Mix",
          description: "Smíšený pokladní doklad",
        },
      ],
    });
    expect(mixedVchXml).toContain("<typ:priceNone>100.00</typ:priceNone>");
    expect(mixedVchXml).toContain("<typ:priceHigh>100.00</typ:priceHigh>");
    expect(mixedVchXml).toContain("<typ:priceHighVAT>21.00</typ:priceHighVAT>");
    expect(mixedVchXml).toContain("<typ:priceHighSum>121.00</typ:priceHighSum>");
    expect(mixedVchXml).toContain("<vch:voucherDetail>");

    // 6. Round 17 regrese: 2023 10% záloha na 2024 faktuře s 12 % + 0 % NENÍ tiše přiřazena do 12 %!
    // Bez `targetTaxRate` ji `findAmbiguousAdvanceTargetRates` odhalí jako nejednoznačnou ([12, 0]);
    // s explicitním `targetTaxRate: 0` přesně vypořádá 0 % knihu a zdaní 12 % řádek (112 Kč k úhradě, 12 Kč DPH)!
    const ambigItems = [
      { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 12 },
      { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 0 },
    ];
    const ambigDeduction = [
      {
        sourceNumber: "DD-10-AMBIG",
        sourceDate: "2023-12-10",
        taxRate: 10,
        baseMinor: 10_000,
        vatMinor: 1_000,
        totalMinor: 11_000,
        wasTaxed: true,
      },
    ];
    const ambigFound = findAmbiguousAdvanceTargetRates({
      items: ambigItems,
      vatMode: "standard",
      duzp: "2024-02-01",
      advanceDeductions: ambigDeduction,
    });
    expect(ambigFound).toHaveLength(1);
    expect(ambigFound[0].candidateTargetRates).toEqual([12, 0]);

    const untargetedAmbig = calculateInvoiceTotals({
      items: ambigItems,
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2024-02-01",
      advanceDeductions: ambigDeduction,
    });
    // Bez targetTaxRate nesmí tiše pohltit 12% řádek
    expect(untargetedAmbig.vatBreakdown.find((b) => b.rate === 12)?.differenceBaseMinor).toBe(10_000);

    const targetedBook = calculateInvoiceTotals({
      items: ambigItems,
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2024-02-01",
      advanceDeductions: [{ ...ambigDeduction[0], targetTaxRate: 0 }],
    });
    expect(targetedBook.totalMinor).toBe(11_200);
    expect(targetedBook.taxableVatTotalMinor).toBe(1_200);

    // 7. Pokladní doklad se zápornou slevovou položkou (121 - 20 = 101 Kč) i 1haléřovým dorovnáním v POHODA XML
    const signedVchXml = buildPohodaXml(SUPPLIER_VAT.ico, [], {
      cashVouchers: [
        {
          id: "vch-r17-signed",
          number: "PPD-SIGNED-1",
          direction: "in",
          amountMinor: 10_100,
          subtotalMinor: 8_000,
          vatMinor: 2_100,
          vatRate: 21,
          itemsJson: JSON.stringify([
            { description: "Zboží 21%", vatRate: 21, subtotalMinor: 10_000, vatMinor: 2_100, totalMinor: 12_100 },
            { description: "Sleva 0%", vatRate: 0, subtotalMinor: -2_000, vatMinor: 0, totalMinor: -2_000 },
          ]),
          currency: "CZK",
          issuedAt: "2026-05-10",
          counterpartyName: "Klient Sleva",
          description: "Pokladní doklad se slevou",
        },
      ],
    });
    expect(signedVchXml).toContain("<typ:priceNone>-20.00</typ:priceNone>");
    expect(signedVchXml).toContain("<typ:priceHighSum>121.00</typ:priceHighSum>");

    // 8. Round 18 regrese:
    // (a) 2023 21% záloha na 2024 faktuře s 21 % + 12 % (autobusová doprava 21 % -> 12 %) je nejednoznačná ([21, 12])
    const ambig21to12 = findAmbiguousAdvanceTargetRates({
      items: [
        { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 21 },
        { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 12 },
      ],
      vatMode: "standard",
      duzp: "2024-02-01",
      advanceDeductions: [
        {
          sourceNumber: "DD-2023-21",
          sourceDate: "2023-12-10",
          taxRate: 21,
          baseMinor: 10_000,
          vatMinor: 2_100,
          totalMinor: 12_100,
          wasTaxed: true,
        },
      ],
    });
    expect(ambig21to12).toHaveLength(1);
    expect(ambig21to12[0].candidateTargetRates).toEqual([21, 12]);
    // S explicitním targetTaxRate: 21 nebo 12 nejednoznačnost zmizí
    expect(
      findAmbiguousAdvanceTargetRates({
        items: [
          { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 21 },
          { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 12 },
        ],
        vatMode: "standard",
        duzp: "2024-02-01",
        advanceDeductions: [
          {
            sourceNumber: "DD-2023-21",
            sourceDate: "2023-12-10",
            taxRate: 21,
            targetTaxRate: 12,
            baseMinor: 10_000,
            vatMinor: 2_100,
            totalMinor: 12_100,
            wasTaxed: true,
          },
        ],
      }),
    ).toEqual([]);

    // (b) Vzájemně vynulované řádky v jedné sazbě (+100 / -100 @ 12 % + 100 @ 0 %) nespustí falešnou nejednoznačnost
    expect(
      findAmbiguousAdvanceTargetRates({
        items: [
          { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 12 },
          { quantityMilli: 1000, unitPriceMinor: -10_000, vatRate: 12 },
          { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 0 },
        ],
        vatMode: "standard",
        duzp: "2024-02-01",
        advanceDeductions: ambigDeduction,
      }),
    ).toEqual([]);

    // (c) POHODA hlavičkový fallback pokladního dokladu dorovná rozdíl proti `amountMinor` (121.01 Kč)
    const fallbackVchXml = buildPohodaXml(SUPPLIER_VAT.ico, [], {
      cashVouchers: [
        {
          id: "vch-r18-fallback",
          number: "PPD-R18-FB",
          direction: "in",
          amountMinor: 12_101,
          subtotalMinor: 10_000,
          vatMinor: 2_100,
          vatRate: 21,
          // Záměrně nekonzistentní itemsJson (odlišný o >2 haléře), aby se použil hlavičkový fallback
          itemsJson: JSON.stringify([
            { description: "Špatný řádek", vatRate: 21, subtotalMinor: 5_000, vatMinor: 1_050, totalMinor: 6_050 },
          ]),
          currency: "CZK",
          issuedAt: "2026-05-10",
          counterpartyName: "Klient Fallback",
          description: "Fallback dorovnání",
        },
      ],
    });
    expect(fallbackVchXml).toContain("<typ:priceHigh>100.01</typ:priceHigh>");
    expect(fallbackVchXml).toContain("<typ:priceHighVAT>21.00</typ:priceHighVAT>");
    expect(fallbackVchXml).toContain("<typ:priceHighSum>121.01</typ:priceHighSum>");

    // 9. Round 19 regrese: nulové čisté pásmo 21 % (+100 / -100 @ 21 % + 100 @ 12 % + 100 @ 0 %)
    //    u 2023 21% zálohy musí v `findAmbiguousAdvanceTargetRates` i `calculateInvoiceTotals`
    //    použít stejnou množinu kladných čistých pásem -> přesně 12 % (100 Kč k úhradě, 0 Kč DPH)!
    const zeroNet21Items = [
      { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 21 },
      { quantityMilli: 1000, unitPriceMinor: -10_000, vatRate: 21 },
      { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 12 },
      { quantityMilli: 1000, unitPriceMinor: 10_000, vatRate: 0 },
    ];
    const adv2023At21 = [
      {
        sourceNumber: "DD-2023-21-NET0",
        sourceDate: "2023-12-10",
        taxRate: 21,
        baseMinor: 10_000,
        vatMinor: 2_100,
        totalMinor: 12_100,
        wasTaxed: true,
      },
    ];
    expect(
      findAmbiguousAdvanceTargetRates({
        items: zeroNet21Items,
        vatMode: "standard",
        duzp: "2024-02-01",
        advanceDeductions: adv2023At21,
      }),
    ).toEqual([]);
    const zeroNet21Calc = calculateInvoiceTotals({
      items: zeroNet21Items,
      vatMode: "standard",
      roundToWhole: false,
      duzp: "2024-02-01",
      advanceDeductions: adv2023At21,
    });
    expect(zeroNet21Calc.totalMinor).toBe(10_000);
    expect(zeroNet21Calc.taxableVatTotalMinor).toBe(0);
  });
});
