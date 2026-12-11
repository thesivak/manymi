import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { formatInvoiceNumber } from "@/lib/domain/czech";
import { buildIsdocXml } from "@/lib/domain/exports";
import {
  deterministicImportUuid,
  summarizeImportBundle,
  type ImportInvoice,
} from "../bundle";
import {
  mapIdokladApiDataToBundle,
  parseIdokladNumberFormat,
} from "../idoklad-api";
import { buildBundleFromFiles } from "../idoklad-files";
import { detectRecurringFromInvoices } from "../recurring-detector";

function makeXlsxBytes(sheetName: string, rows: string[][]): Uint8Array {
  const shared: string[] = [];
  const sharedIdx = new Map<string, number>();
  const getShared = (s: string) => {
    const existing = sharedIdx.get(s);
    if (existing != null) return existing;
    const idx = shared.length;
    shared.push(s);
    sharedIdx.set(s, idx);
    return idx;
  };

  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const colLetter = (n: number) => String.fromCharCode(65 + n);
  const rowsXml = rows
    .map(
      (r, rIdx) =>
        `<row r="${rIdx + 1}">${r
          .map(
            (cell, cIdx) =>
              `<c r="${colLetter(cIdx)}${rIdx + 1}" t="s"><v>${getShared(cell)}</v></c>`,
          )
          .join("")}</row>`,
    )
    .join("");

  const ssXml = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared
    .map((s) => `<si><t>${esc(s)}</t></si>`)
    .join("")}</sst>`;

  const wbXml = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="${esc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const sheetXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`;

  return zipSync({
    "xl/workbook.xml": strToU8(wbXml),
    "xl/sharedStrings.xml": strToU8(ssXml),
    "xl/worksheets/sheet1.xml": strToU8(sheetXml),
  });
}

describe("iDoklad import — API v3 mapper", () => {
  it("parsuje formáty číselných řad iDokladu bez pomlčky i s pomlčkou", () => {
    expect(parseIdokladNumberFormat("RRRRCCCC", "invoice")).toEqual({
      prefix: "",
      separator: "",
      padding: 4,
      pattern: "yyyy-n",
    });
    expect(parseIdokladNumberFormat("Z9RRRRCCCC", "proforma")).toEqual({
      prefix: "Z9",
      separator: "",
      padding: 4,
      pattern: "yyyy-n",
    });
    expect(parseIdokladNumberFormat("FV-RRRR-CCCC", "invoice")).toEqual({
      prefix: "FV-",
      separator: "-",
      padding: 4,
      pattern: "yyyy-n",
    });

    expect(formatInvoiceNumber("", 2026, 29, 4, "")).toBe("20260029");
    expect(formatInvoiceNumber("Z9", 2026, 3, 4, "")).toBe("Z920260003");
    expect(formatInvoiceNumber("", 2026, 29, 4)).toBe("2026-0029");
  });

  describe("iDoklad masky číselných řad", () => {
    type DocType = Parameters<typeof parseIdokladNumberFormat>[1];
    const render = (mask: string, docType: DocType, n: number) => {
      const p = parseIdokladNumberFormat(mask, docType);
      return formatInvoiceNumber(p.prefix, 2026, n, p.padding, p.separator, p.pattern);
    };

    // [mask, docType, counter, expected number, expected prefix, separator, padding]
    const exact: Array<[string, DocType, number, string, string, string, number]> = [
      ["{RRRR}{CCCC}", "invoice", 29, "20260029", "", "", 4],
      ["{RRRR}{NNNN}", "invoice", 29, "20260029", "", "", 4],
      ["{rrrr}{cccc}", "invoice", 29, "20260029", "", "", 4],
      ["PR{RRRR}{CCC}", "invoice", 1, "PR2026001", "PR", "", 3],
      ["PP{RRRR}{CCCC}", "sales_receipt", 1, "PP20260001", "PP", "", 4],
      ["Z9{RRRR}{CCCC}", "proforma", 4, "Z920260004", "Z9", "", 4],
      ["DD{RRRR}{CCCC}", "tax_document", 1, "DD20260001", "DD", "", 4],
      ["DF{RRRR}{CCCC}", "received_invoice", 1, "DF20260001", "DF", "", 4],
      // Literal prefixes containing token letters (C, N, R, M) are not read as tokens.
      ["CN{RRRR}{NNNN}", "quote", 2, "CN20260002", "CN", "", 4],
      ["UC{RRRR}{CCCC}", "invoice", 1, "UC20260001", "UC", "", 4],
      ["RN{RRRR}{CCCC}", "invoice", 1, "RN20260001", "RN", "", 4],
      ["MR{RRRR}{CCCC}", "invoice", 1, "MR20260001", "MR", "", 4],
      // Real separators are kept.
      ["FV-{RRRR}-{CCCC}", "invoice", 29, "FV-2026-0029", "FV-", "-", 4],
      ["{RRRR}/{CCCCC}", "invoice", 7, "2026/00007", "", "/", 5],
      ["{RRRR}.{CCCC}", "invoice", 7, "2026.0007", "", ".", 4],
      ["{RRRR}-FV-{CCCC}", "invoice", 29, "2026-FV-0029", "", "-FV-", 4],
      // Legacy brace-free form.
      ["RRRRCCCC", "invoice", 29, "20260029", "", "", 4],
      ["rrrrcccc", "invoice", 29, "20260029", "", "", 4],
      ["Z9RRRRCCCC", "proforma", 3, "Z920260003", "Z9", "", 4],
      ["FV-RRRR-CCCC", "invoice", 29, "FV-2026-0029", "FV-", "-", 4],
      ["RRRR-FV-CCCC", "invoice", 29, "2026-FV-0029", "", "-FV-", 4],
      ["RRRR.CCCC", "invoice", 29, "2026.0029", "", ".", 4],
      ["RRRR/CCCC", "invoice", 29, "2026/0029", "", "/", 4],
      ["PRRRRRCCC", "invoice", 1, "PR2026001", "PR", "", 3],
      ["CNRRRRCCCC", "quote", 1, "CN20260001", "CN", "", 4],
      ["RNRRRRCCCC", "invoice", 1, "RN20260001", "RN", "", 4],
      ["MRRRRRCCCC", "invoice", 1, "MR20260001", "MR", "", 4],
      ["RRRR-CN-CCCC", "invoice", 29, "2026-CN-0029", "", "-CN-", 4],
    ];
    it.each(exact)("%s → %s", (mask, docType, n, number, prefix, separator, padding) => {
      const parsed = parseIdokladNumberFormat(mask, docType);
      expect(parsed).toEqual({ prefix, separator, padding, pattern: "yyyy-n" });
      expect(parsed.warning).toBeUndefined();
      expect(render(mask, docType, n)).toBe(number);
    });

    it.each([
      ["{RR}{CCCC}", 29, "260029", "yy-n"],
      ["PR{RR}{CCC}", 1, "PR26001", "yy-n"],
      ["Z9RRCCCC", 1, "Z9260001", "yy-n"],
      ["{CCCC}/{RRRR}", 1, "0001/2026", "n-yyyy"],
      ["FV{C}/{RR}", 29, "FV29/26", "n-yy"],
      ["CCCC/RRRR", 29, "0029/2026", "n-yyyy"],
      ["CN-{NNNN}", 29, "CN-0029", "n"],
    ])("%s → %s dává %s bez varování", (mask, n, number, pattern) => {
      const parsed = parseIdokladNumberFormat(mask, "invoice");
      expect(parsed).toMatchObject({ pattern });
      expect(parsed.warning).toBeUndefined();
      expect(render(mask, "invoice", n)).toBe(number);
    });

    it("prázdná maska použije výchozí prefix podle typu dokladu", () => {
      expect(parseIdokladNumberFormat("", "invoice")).toEqual({ prefix: "", separator: "", padding: 4, pattern: "yyyy-n" });
      expect(parseIdokladNumberFormat("  ", "proforma")).toEqual({ prefix: "Z", separator: "", padding: 4, pattern: "yyyy-n" });
    });

    // Masks Manymi cannot reproduce exactly: mapped as closely as possible, with a warning.
    const inexact: Array<[string, DocType, number, string, RegExp]> = [
      ["{RRRR}{MM}{NNN}", "invoice", 29, "2026029", /měsíc/],
      // The literal "9" after the month is preserved (and so is in the variable symbol).
      ["{RRRR}-{MM}-9{CCCC}", "invoice", 29, "2026-90029", /měsíc/],
      ["{RRRR}-{MM}-{CCCC}", "invoice", 7, "2026-0007", /měsíc/],
      ["FV-RRRR-MM-CCCC", "invoice", 7, "FV-2026-0007", /měsíc/],
      ["RRRRMMCCCC", "invoice", 7, "20260007", /měsíc/],
      ["{RRRR}{CCCC}/FV", "invoice", 1, "20260001", /za pořadovým číslem/],
      ["{FV}{RRRR}{CCCC}", "invoice", 1, "FV20260001", /neznámý token/],
      // Legacy mask with a suffix after the counter keeps the counter width and separator.
      ["RRRR-CCC-A", "invoice", 29, "2026-029", /za pořadovým číslem/],
      ["FV-RRRR-CCCC/X", "invoice", 29, "FV-2026-0029", /za pořadovým číslem/],
      // A suffix whose letters look like tokens (CN, FN) does not override the real counter.
      ["RRRR-CCC-CN", "invoice", 29, "2026-029", /za pořadovým číslem/],
      ["RRRR-NNNN-FN", "invoice", 29, "2026-0029", /za pořadovým číslem/],
      ["RRRR-CCCC-NC", "invoice", 29, "2026-0029", /za pořadovým číslem/],
      ["FV-RRRR-CCCC-CN", "invoice", 29, "FV-2026-0029", /za pořadovým číslem/],
    ];
    it.each(inexact)("%s → %s s varováním", (mask, docType, n, number, reason) => {
      const parsed = parseIdokladNumberFormat(mask, docType);
      expect(parsed.warning).toMatch(reason);
      expect(parsed.prefix + parsed.separator).not.toMatch(/[{}]/);
      expect(render(mask, docType, n)).toBe(number);
    });

    it("varování z masky se propíše do upozornění importu a řada zůstane", () => {
      const empty = ["currencies", "banks", "countries", "constantSymbols", "paymentOptions", "bankAccounts",
        "contacts", "priceListItems", "issuedInvoices", "proformaInvoices", "issuedTaxDocuments", "creditNotes",
        "salesOrders", "salesReceipts", "recurringInvoices", "issuedPayments", "receivedInvoices",
        "receivedReceipts", "bankStatements", "cashRegisters", "cashVouchers"];
      const bundle = mapIdokladApiDataToBundle({
        ...Object.fromEntries(empty.map((k) => [k, []])),
        agenda: { Id: 1, Name: "Test" },
        numericSequences: [
          { Id: 1, DocumentType: 0, Name: "Faktury", NumberFormat: "{RRRR}{CCCC}", LastNumber: 28, Year: 2026, IsDefault: true },
          { Id: 2, DocumentType: 0, Name: "Měsíční", NumberFormat: "{RRRR}{MM}{NNN}", LastNumber: 0, Year: 2026 },
        ],
      } as unknown as Parameters<typeof mapIdokladApiDataToBundle>[0]);
      expect(bundle.sequences).toHaveLength(2);
      expect(bundle.sequences[0]).toMatchObject({ prefix: "", separator: "", padding: 4, nextNumber: 29 });
      expect(bundle.warnings.filter((w) => w.includes("Měsíční"))).toHaveLength(1);
      expect(bundle.warnings.some((w) => w.includes("Faktury:"))).toBe(false);
    });

    it("formatInvoiceNumber vykresluje prefix a oddělovač doslova, včetně závorek", () => {
      expect(formatInvoiceNumber("{FV}", 2026, 1, 4, "")).toBe("{FV}20260001");
      expect(formatInvoiceNumber("FV{", 2026, 1, 4, "-")).toBe("FV{2026-0001");
      expect(formatInvoiceNumber("FV{", 2026, 1, 4, "-")).not.toBe(formatInvoiceNumber("FV", 2026, 1, 4, "-"));
    });
  });

  it("mapuje kompletní agendu včetně pravidelných faktur, EUR reverse charge, historického 15% DPH a banky", () => {
    const bundle = mapIdokladApiDataToBundle({
      agenda: {
        Id: 69792,
        Name: "Miroslav Sivák",
        VatRegistrationType: 1,
        VatPeriod: 1,
        DefaultCurrencyId: 1,
        RoundingDifference: 1,
        PreferredPriceType: 1,
        IsSendPaymentConfirmation: true,
        RegisterRecord: "Zapsán v živnostenském rejstříku",
        Contact: {
          IdentificationNumber: "73944726",
          VatIdentificationNumber: "CZ8501011234",
          Street: "Bohdíkovská 2208/90",
          City: "Šumperk",
          PostalCode: "78701",
          CountryId: 1,
          Email: "mirek@thesivak.net",
        },
        SalesSettings: {
          DefaultInvoiceMaturity: 14,
          DefaultVatRate: 1,
          DefaultPriceType: 1,
          ItemsTextSuffix: "Děkujeme za spolupráci.",
        },
        SendReminderSettings: {
          IsSendReminder: true,
          ReminderDaysAfterMaturity: 7,
        },
      },
      currencies: [
        { Id: 1, Code: "CZK" },
        { Id: 2, Code: "EUR" },
      ],
      banks: [{ Id: 8, Code: "0800", Name: "Česká spořitelna", Swift: "GIBACZPX" }],
      countries: [
        { Id: 1, Name: "Česká republika" },
        { Id: 2, Name: "Belgie" },
      ],
      constantSymbols: [{ Id: 1, Code: "0308" }],
      paymentOptions: [{ Id: 1, Name: "Převodem" }],
      bankAccounts: [
        {
          Id: 10,
          Name: "ČS CZK",
          AccountNumber: "6755816339",
          BankId: 8,
          CurrencyId: 1,
          Iban: "CZ2808000000006755816339",
          Swift: "GIBACZPX",
          IsDefault: true,
        },
      ],
      numericSequences: [
        {
          Id: 5,
          DocumentType: 0,
          Name: "Výchozí",
          NumberFormat: "RRRRCCCC",
          Year: 2026,
          LastNumber: 28,
          IsDefault: true,
        },
      ],
      contacts: [
        {
          Id: 100,
          CompanyName: "SICHR Design s.r.o.",
          IdentificationNumber: "46902112",
          VatIdentificationNumber: "CZ46902112",
          Street: "Belgická 130/32",
          City: "Praha",
          PostalCode: "12000",
          CountryId: 1,
          Email: "info@sichrdesign.cz",
        },
        {
          Id: 101,
          CompanyName: "Zapfloor Next generation",
          VatIdentificationNumber: "BE0639786759",
          CountryId: 2,
          Email: "suppliers@zapfloor.com",
        },
      ],
      priceListItems: [
        {
          Id: 50,
          Name: "Hosting domény",
          Unit: "rok",
          Price: 4500,
          PriceType: 1,
          VatRateType: 1,
          CurrencyId: 1,
          IsStockItem: false,
        },
      ],
      issuedInvoices: [
        {
          Id: 901,
          DocumentNumber: "20260025",
          Description: "Registrace domény sichrdesign.cz na 1 rok",
          DateOfIssue: "2026-10-01",
          DateOfTaxing: "2026-10-01",
          DateOfMaturity: "2026-10-08",
          DateOfPayment: "2026-10-03",
          CurrencyId: 1,
          ExchangeRate: 1,
          ExchangeRateAmount: 1,
          PartnerId: 100,
          BankAccountId: 10,
          ConstantSymbolId: 1,
          PaymentOptionId: 1,
          PaymentStatus: 1,
          RecurringInvoiceId: 95156,
          ReportLanguage: 1,
          Prices: {
            TotalWithoutVat: 4950.5,
            TotalVat: 1039.5,
            TotalWithVat: 5990,
            TotalPaid: 5990,
          },
          Items: [
            {
              Name: "Hosting CZ domény",
              Amount: 1,
              Unit: "rok",
              PriceType: 1,
              VatRateType: 1,
              VatRate: 21,
              ItemType: 0,
              PriceListItemId: 50,
              Prices: { UnitPrice: 4500, TotalWithoutVat: 4500, TotalVat: 945, TotalWithVat: 5445 },
            },
            {
              Name: "Zaokrouhlení",
              ItemType: 1,
              Prices: { TotalWithVat: 0.5 },
            },
          ],
        },
        {
          Id: 902,
          DocumentNumber: "20260028",
          Description: "Consultancy invoice",
          DateOfIssue: "2026-11-30",
          DateOfTaxing: "2026-11-30",
          DateOfMaturity: "2026-12-15",
          CurrencyId: 2,
          ExchangeRate: 25.15,
          ExchangeRateAmount: 1,
          PartnerId: 101,
          BankAccountId: 10,
          PaymentOptionId: 1,
          PaymentStatus: 0,
          ReportLanguage: 3,
          VatReverseChargeCodeId: 5,
          Prices: {
            TotalWithoutVat: 8690,
            TotalVat: 0,
            TotalWithVat: 8690,
            TotalPaid: 0,
          },
          Items: [
            {
              Name: "Consultancy",
              Amount: 1,
              Unit: "month",
              PriceType: 2,
              VatRateType: 2,
              VatRate: 0,
              ItemType: 0,
              Prices: { UnitPrice: 8690, TotalWithoutVat: 8690, TotalVat: 0, TotalWithVat: 8690 },
            },
          ],
        },
        {
          Id: 903,
          DocumentNumber: "20220001",
          Description: "Historická sazba 15 %",
          DateOfIssue: "2022-06-10",
          DateOfTaxing: "2022-06-10",
          DateOfMaturity: "2022-06-24",
          CurrencyId: 1,
          PartnerId: 100,
          PaymentStatus: 1,
          Prices: { TotalWithoutVat: 1000, TotalVat: 150, TotalWithVat: 1150, TotalPaid: 1150 },
          Items: [
            {
              Name: "Služba 2022",
              Amount: 1,
              Unit: "ks",
              PriceType: 1,
              VatRate: 15,
              ItemType: 0,
              Prices: { UnitPrice: 1000, TotalWithoutVat: 1000, TotalVat: 150, TotalWithVat: 1150 },
            },
          ],
        },
      ],
      proformaInvoices: [
        {
          Id: 301,
          DocumentNumber: "Z920230001",
          Description: "Záloha web",
          DateOfIssue: "2023-01-16",
          DateOfMaturity: "2023-01-23",
          CurrencyId: 1,
          PartnerId: 100,
          PaymentStatus: 1,
          Prices: { TotalWithoutVat: 20000, TotalVat: 4200, TotalWithVat: 24200, TotalPaid: 24200 },
          Items: [],
        },
      ],
      issuedTaxDocuments: [
        {
          Id: 401,
          DocumentNumber: "D820230001",
          ProformaInvoiceId: 301,
          DateOfIssue: "2023-01-17",
          DateOfTaxing: "2023-01-17",
          CurrencyId: 1,
          PartnerId: 100,
          Prices: { TotalWithoutVat: 20000, TotalVat: 4200, TotalWithVat: 24200 },
          Items: [],
        },
      ],
      creditNotes: [],
      salesOrders: [],
      salesReceipts: [],
      recurringInvoices: [
        {
          Id: 95156,
          InvoiceTemplate: {
            DocumentType: 0,
            NumericSequenceId: 5,
            BankAccountId: 10,
            ConstantSymbolId: 1,
            CurrencyId: 1,
            Description: "Registrace domény sichrdesign.cz na 1 rok",
            InvoiceMaturity: 7,
            PaymentOptionId: 1,
            ReportLanguage: 1,
            TaxingType: 0,
            Partner: { Id: 100, CompanyName: "SICHR Design s.r.o.", IdentificationNumber: "46902112" },
            Items: [
              {
                Name: "Hosting CZ domény",
                Amount: 1,
                Unit: "rok",
                PriceType: 1,
                VatRateType: 1,
                VatRate: 21,
                ItemType: 0,
                Prices: { UnitPrice: 4500, TotalWithoutVat: 4500, TotalVat: 945, TotalWithVat: 5445 },
              },
              {
                Name: "Registrace CZ domény",
                Amount: 1,
                Unit: "rok",
                PriceType: 1,
                VatRateType: 1,
                VatRate: 21,
                ItemType: 0,
                Prices: { UnitPrice: 450, TotalWithoutVat: 450, TotalVat: 94.5, TotalWithVat: 544.5 },
              },
            ],
          },
          RecurringSetting: {
            TemplateName: "SICHR design - domena + hosting",
            RecurrenceType: 2, // Months
            RecurrenceCount: 12,
            DateOfStart: "2020-10-01",
            DateOfLastIssue: "2026-10-01",
            DateOfNextIssue: "2027-10-01",
            IssueLastDayOfMonth: false,
            TypeOfEnd: 0, // Never
            CopyCountActual: 7,
            SendToPurchaser: true,
            SendToSupplier: true,
            SendToAccountant: false,
            SendToOtherEmails: false,
            IsActive: true,
          },
        },
      ],
      issuedPayments: [
        {
          Id: 700,
          InvoiceId: 901,
          DocumentType: 0,
          InvoiceDocumentNumber: "20260025",
          DateOfPayment: "2026-10-03",
          CurrencyId: 1,
          PaymentOptionId: 1,
          Prices: { PaymentAmount: 5990 },
        },
      ],
      receivedInvoices: [
        {
          Id: 801,
          DocumentNumber: "DF20250045",
          ReceivedDocumentNumber: "2977748647",
          Description: "Monitor Dell",
          DateOfReceiving: "2025-03-14",
          DateOfIssue: "2025-03-14",
          DateOfTaxing: "2025-03-14",
          DateOfMaturity: "2025-03-16",
          CurrencyId: 1,
          PaymentStatus: 1,
          PartnerAddress: { CompanyName: "Alza.cz a.s.", IdentificationNumber: "27082440" },
          Prices: { TotalWithoutVat: 10735.54, TotalVat: 2254.46, TotalWithVat: 12990, TotalPaid: 12990 },
          Items: [],
        },
      ],
      receivedReceipts: [],
      bankStatements: [
        {
          Id: 601,
          BankAccountId: 10,
          MovementType: 1,
          CurrencyId: 1,
          DateOfTransaction: "2026-10-03",
          PartnerName: "SICHR Design s.r.o.",
          VariableSymbol: "20260025",
          Prices: { TotalWithVat: 5990 },
          PairedDocument: { DocumentId: 901, DocumentType: 0 },
        },
      ],
      cashRegisters: [],
      cashVouchers: [],
    });

    expect(bundle.company.name).toBe("Miroslav Sivák");
    expect(bundle.company.ico).toBe("73944726");
    expect(bundle.company.vatPayer).toBe(true);
    expect(bundle.company.vatPeriod).toBe("monthly");
    expect(bundle.company.defaultRounding).toBe(true);

    expect(bundle.sequences[0]).toMatchObject({
      prefix: "",
      separator: "",
      year: 2026,
      nextNumber: 29,
      padding: 4,
    });

    // Check CZK invoice with rounding & recurring link
    const invCz = bundle.invoices.find((i) => i.number === "20260025")!;
    expect(invCz.totalMinor).toBe(599000);
    expect(invCz.roundingMinor).toBe(50);
    expect(invCz.recurringExternalId).toBe("recurring:95156");
    expect(invCz.items).toHaveLength(1); // rounding item filtered out of line items

    // Check EUR reverse-charge invoice
    const invEu = bundle.invoices.find((i) => i.number === "20260028")!;
    expect(invEu.currency).toBe("EUR");
    expect(invEu.exchangeRateMilli).toBe(25150);
    expect(invEu.vatMode).toBe("reverse_charge");
    expect(invEu.printLanguage).toBe("en");

    // Check historical 15% VAT preserved
    const inv2022 = bundle.invoices.find((i) => i.number === "20220001")!;
    expect(inv2022.items[0].vatRate).toBe(15);

    // Check tax document linked to proforma
    const taxDoc = bundle.invoices.find((i) => i.number === "D820230001")!;
    expect(taxDoc.relatedExternalId).toBe("proforma:301");

    // Check recurring invoice mapped 1:1
    expect(bundle.recurringInvoices).toHaveLength(1);
    expect(bundle.recurringInvoices[0]).toMatchObject({
      name: "SICHR design - domena + hosting",
      frequency: "monthly",
      intervalCount: 12,
      startDate: "2020-10-01",
      nextRunDate: "2027-10-01",
      dueDays: 7,
      issuedCount: 7,
      sendEmail: true,
      sendCopyToSelf: true,
      sendToAccountant: false,
      active: true,
      detectedFromHistory: false,
    });
    expect(bundle.recurringInvoices[0].items).toHaveLength(2);
    expect(bundle.recurringInvoices[0].matchedInvoiceExternalIds).toEqual(["invoice:901"]);

    // Check paired bank statement
    expect(bundle.bankTransactions[0]).toMatchObject({
      direction: "credit",
      amountMinor: 599000,
      matchStatus: "matched",
      matchedInvoiceExternalId: "invoice:901",
    });

    const summary = summarizeImportBundle(bundle);
    expect(summary.counts.issuedInvoices).toBe(3);
    expect(summary.counts.proformaInvoices).toBe(1);
    expect(summary.counts.taxDocuments).toBe(1);
    expect(summary.counts.recurringInvoices).toBe(1);
    expect(summary.currencies).toContain("CZK");
    expect(summary.currencies).toContain("EUR");
  });

  it("odběratel na dokladu nese název firmy z adresáře, ne kontaktní osobu z adresy dokladu", () => {
    const empty = ["currencies", "banks", "countries", "constantSymbols", "paymentOptions", "bankAccounts",
      "numericSequences", "priceListItems", "issuedInvoices", "issuedTaxDocuments", "creditNotes",
      "salesOrders", "salesReceipts", "recurringInvoices", "issuedPayments", "receivedInvoices",
      "receivedReceipts", "bankStatements", "cashRegisters", "cashVouchers"];
    const doc = (Id: number, PartnerId: number | undefined, PartnerAddress: Record<string, unknown>) => ({
      Id,
      DocumentNumber: `Z9${Id}`,
      DateOfIssue: "2026-01-10",
      PartnerId,
      PartnerAddress,
      Prices: { TotalWithVat: 100 },
      Items: [],
    });
    const bundle = mapIdokladApiDataToBundle({
      ...Object.fromEntries(empty.map((k) => [k, []])),
      agenda: { Id: 1, Name: "Dodavatel s.r.o." },
      contacts: [
        {
          Id: 200,
          CompanyName: "Testovací Firma s.r.o.",
          Firstname: "Jan",
          Surname: "Testovací",
          IdentificationNumber: "00000019",
          Street: "Ukázková 1",
          City: "Praha",
          PostalCode: "110 00",
        },
        // Nameless contact: its name is the generated "Kontakt #201" placeholder.
        { Id: 201, IdentificationNumber: "00000027" },
      ],
      proformaInvoices: [
        // Document address carries the contact person, no CompanyName → address-book company name.
        doc(1, 200, { Firstname: "Jan", Surname: "Testovací", IdentificationNumber: "00000019" }),
        // Whitespace-only CompanyName/Name do not block the fallback.
        doc(2, 200, { CompanyName: "  ", Name: " ", Firstname: "Jan", Surname: "Testovací" }),
        // A company name printed on the document itself is kept as issued.
        doc(3, 200, { CompanyName: "Testovací Firma s.r.o. (pobočka)", Firstname: "Jan", Surname: "Testovací" }),
        // Without a partner in the address book the person on the address is the only name there is.
        doc(4, undefined, { Firstname: "Eva", Surname: "Ukázková" }),
        // A real person name beats the generated placeholder of a nameless linked contact…
        doc(5, 201, { Firstname: "Petr", Surname: "Vzorový" }),
        // …and the placeholder is still the last resort when nothing else is known.
        doc(6, 201, {}),
      ],
    } as unknown as Parameters<typeof mapIdokladApiDataToBundle>[0]);

    const nameOf = (id: number) => bundle.invoices.find((i) => i.number === `Z9${id}`)!.customer.name;
    expect(bundle.contacts.find((c) => c.ico === "00000019")).toMatchObject({
      name: "Testovací Firma s.r.o.",
      contactPerson: "Jan Testovací",
    });
    expect(bundle.invoices.find((i) => i.number === "Z91")!.customer).toMatchObject({
      name: "Testovací Firma s.r.o.",
      ico: "00000019",
      street: "Ukázková 1",
      city: "Praha",
      zip: "110 00",
    });
    expect(nameOf(2)).toBe("Testovací Firma s.r.o.");
    expect(nameOf(3)).toBe("Testovací Firma s.r.o. (pobočka)");
    expect(nameOf(4)).toBe("Eva Ukázková");
    expect(nameOf(5)).toBe("Petr Vzorový");
    expect(nameOf(6)).toBe("Kontakt #201");
  });
});

describe("iDoklad import — souborový import (pro všechny tarify bez API)", () => {
  it("rozbalí Pohoda .zip + .xlsx pravidelné faktury + .csv kontakty a propojí položky z historie", () => {
    const pohodaXml = `<?xml version="1.0" encoding="utf-8"?>
<dat:dataPack id="idoklad" ico="73944726" version="2.0"
  xmlns:dat="http://www.stormware.cz/schema/version_2/data.xsd"
  xmlns:inv="http://www.stormware.cz/schema/version_2/invoice.xsd"
  xmlns:typ="http://www.stormware.cz/schema/version_2/type.xsd">
  <dat:dataPackItem id="1" version="2.0">
    <inv:invoice version="2.0">
      <inv:invoiceHeader>
        <inv:invoiceType>issuedInvoice</inv:invoiceType>
        <inv:number><typ:numberRequested>20250010</typ:numberRequested></inv:number>
        <inv:symVar>20250010</inv:symVar>
        <inv:date>2025-10-01</inv:date>
        <inv:dateTax>2025-10-01</inv:dateTax>
        <inv:dateDue>2025-10-08</inv:dateDue>
        <inv:text>Registrace domény sichrdesign.cz na 1 rok</inv:text>
        <inv:myIdentity>
          <typ:address>
            <typ:company>Miroslav Sivák</typ:company>
            <typ:ico>73944726</typ:ico>
            <typ:dic>CZ8501011234</typ:dic>
            <typ:city>Šumperk</typ:city>
          </typ:address>
        </inv:myIdentity>
        <inv:partnerIdentity>
          <typ:address>
            <typ:company>SICHR Design s.r.o.</typ:company>
            <typ:ico>46902112</typ:ico>
            <typ:dic>CZ46902112</typ:dic>
            <typ:city>Praha</typ:city>
          </typ:address>
        </inv:partnerIdentity>
      </inv:invoiceHeader>
      <inv:invoiceDetail>
        <inv:invoiceItem>
          <inv:text>Hosting CZ domény</inv:text>
          <inv:quantity>1</inv:quantity>
          <inv:unit>rok</inv:unit>
          <inv:rateVAT>high</inv:rateVAT>
          <inv:homeCurrency>
            <typ:unitPrice>4500.00</typ:unitPrice>
            <typ:price>4500.00</typ:price>
            <typ:priceVAT>945.00</typ:priceVAT>
            <typ:priceSum>5445.00</typ:priceSum>
          </inv:homeCurrency>
        </inv:invoiceItem>
        <inv:invoiceItem>
          <inv:text>Registrace CZ domény</inv:text>
          <inv:quantity>1</inv:quantity>
          <inv:unit>rok</inv:unit>
          <inv:rateVAT>high</inv:rateVAT>
          <inv:homeCurrency>
            <typ:unitPrice>450.50</typ:unitPrice>
            <typ:price>450.50</typ:price>
            <typ:priceVAT>94.50</typ:priceVAT>
            <typ:priceSum>545.00</typ:priceSum>
          </inv:homeCurrency>
        </inv:invoiceItem>
      </inv:invoiceDetail>
      <inv:invoiceSummary>
        <inv:homeCurrency>
          <typ:priceHigh>4950.50</typ:priceHigh>
          <typ:priceHighVAT>1039.50</typ:priceHighVAT>
          <typ:priceHighSum>5990.00</typ:priceHighSum>
        </inv:homeCurrency>
      </inv:invoiceSummary>
    </inv:invoice>
  </dat:dataPackItem>
  <dat:dataPackItem id="2" version="2.0">
    <inv:invoice version="2.0">
      <inv:invoiceHeader>
        <inv:invoiceType>receivedInvoice</inv:invoiceType>
        <inv:number><typ:numberRequested>DF20250045</typ:numberRequested></inv:number>
        <inv:date>2025-03-14</inv:date>
        <inv:dateDue>2025-03-16</inv:dateDue>
        <inv:text>Monitor Dell</inv:text>
        <inv:partnerIdentity>
          <typ:address>
            <typ:company>Alza.cz a.s.</typ:company>
            <typ:ico>27082440</typ:ico>
          </typ:address>
        </inv:partnerIdentity>
      </inv:invoiceHeader>
      <inv:invoiceSummary>
        <inv:homeCurrency>
          <typ:priceHigh>10735.54</typ:priceHigh>
          <typ:priceHighVAT>2254.46</typ:priceHighVAT>
          <typ:priceHighSum>12990.00</typ:priceHighSum>
        </inv:homeCurrency>
      </inv:invoiceSummary>
    </inv:invoice>
  </dat:dataPackItem>
</dat:dataPack>`;

    const zipBytes = zipSync({ "pohoda-2025.xml": strToU8(pohodaXml) });

    // Excel export of /RecurringInvoice list from iDoklad
    const recurringXlsx = makeXlsxBytes("Pravidelné faktury", [
      [
        "Název vzoru",
        "Stav",
        "Popis",
        "Odběratel",
        "Opakovat každý",
        "Naposledy vystaveno",
        "Cena bez DPH",
        "Cena s DPH",
      ],
      [
        "SICHR design - domena + hosting",
        "Aktivní",
        "Registrace domény sichrdesign.cz na 1 rok",
        "SICHR Design s.r.o.",
        "12. měsíc",
        "01.10.2026",
        "4 950,50 Kč",
        "5 990,00 Kč",
      ],
    ]);

    const contactsCsv = `\uFEFFFirma;IČ;DIČ;Ulice;Město;PSČ;E-mail\nSICHR Design s.r.o.;46902112;CZ46902112;Belgická 130/32;Praha;12000;info@sichrdesign.cz\n`;

    const bundle = buildBundleFromFiles(
      [
        { name: "idoklad-pohoda.zip", bytes: zipBytes },
        { name: "pravidelne-faktury.xlsx", bytes: recurringXlsx },
        { name: "kontakty.csv", bytes: strToU8(contactsCsv) },
      ],
      undefined,
      "2026-11-30",
    );

    expect(bundle.company.name).toBe("Miroslav Sivák");
    expect(bundle.company.ico).toBe("73944726");
    expect(bundle.invoices).toHaveLength(1);
    expect(bundle.invoices[0].items).toHaveLength(2);
    expect(bundle.purchases).toHaveLength(1);
    expect(bundle.purchases[0].number).toBe("DF20250045");
    expect(bundle.contacts.some((c) => c.ico === "46902112" && c.email === "info@sichrdesign.cz")).toBe(true);

    // Recurring template from XLSX enriched with the 2 line items & 7-day maturity from Pohoda invoice!
    expect(bundle.recurringInvoices).toHaveLength(1);
    expect(bundle.recurringInvoices[0]).toMatchObject({
      name: "SICHR design - domena + hosting",
      frequency: "monthly",
      intervalCount: 12,
      nextRunDate: "2027-10-01",
      dueDays: 7,
    });
    // Because XLSX only had 1 summary row, enriching with Pohoda invoice brings in exact 2 items!
    expect(bundle.recurringInvoices[0].items).toHaveLength(2);
    // Inferred sequence continues cleanly at 20250011 without hyphen
    expect(bundle.sequences[0]).toMatchObject({
      year: 2025,
      separator: "",
      nextNumber: 11,
    });
  });

  it("parsuje ISDOC 6.0.2 XML vygenerovaný v Manymi (round-trip)", () => {
    const isdoc = buildIsdocXml({
      id: "inv-1",
      number: "20260001",
      docType: "invoice",
      status: "issued",
      issueDate: "2026-11-01",
      duzp: "2026-11-01",
      dueDate: "2026-11-15",
      variableSymbol: "20260001",
      constantSymbol: "0308",
      currency: "CZK",
      vatMode: "standard",
      roundToWhole: false,
      discountPercent: 0,
      subtotalMinor: 1000000,
      vatTotalMinor: 210000,
      totalMinor: 1210000,
      paidMinor: 0,
      supplier: {
        name: "Miroslav Sivák",
        ico: "73944726",
        dic: "CZ8501011234",
        street: "Bohdíkovská 2208/90",
        city: "Šumperk",
        zip: "78701",
      },
      customer: {
        name: "Klient s.r.o.",
        ico: "27082440",
        dic: "CZ27082440",
        street: "Jankovcova 1522",
        city: "Praha",
        zip: "17000",
      },
      bank: {
        accountNumber: "6755816339/0800",
        iban: "CZ2808000000006755816339",
        swift: "GIBACZPX",
      },
      items: [
        {
          description: "Vývoj aplikace",
          quantityMilli: 10000,
          unit: "hod",
          unitPriceMinor: 100000,
          vatRate: 21,
          subtotalMinor: 1000000,
          vatMinor: 210000,
          totalMinor: 1210000,
        },
      ],
    });

    const bundle = buildBundleFromFiles([
      { name: "20260001.isdoc", bytes: strToU8(isdoc) },
    ]);

    expect(bundle.company.name).toBe("Miroslav Sivák");
    expect(bundle.invoices).toHaveLength(1);
    expect(bundle.invoices[0]).toMatchObject({
      number: "20260001",
      subtotalMinor: 1000000,
      vatTotalMinor: 210000,
      totalMinor: 1210000,
    });
    expect(bundle.bankAccounts[0]?.iban).toBe("CZ2808000000006755816339");
  });

  it("automaticky detekuje roční i měsíční pravidelné faktury z historie (pro tarify bez API)", () => {
    const makeInv = (
      num: string,
      issueDate: string,
      dueDate: string,
      custName: string,
      ico: string,
      desc: string,
      totalMinor: number,
    ): ImportInvoice => ({
      externalId: `inv:${num}`,
      docType: "invoice",
      number: num,
      status: "issued",
      quoteStatus: "open",
      description: desc,
      issueDate,
      duzp: issueDate,
      dueDate,
      paymentMethod: "bank_transfer",
      variableSymbol: num,
      constantSymbol: "0308",
      orderNumber: "",
      discountPercent: 0,
      currency: "CZK",
      exchangeRateMilli: 1000,
      printLanguage: "cs",
      priceType: "without_vat",
      vatMode: "standard",
      roundToWhole: false,
      showQr: true,
      noteBefore: "",
      noteAfter: "",
      tags: [],
      contactExternalId: null,
      sequenceExternalId: null,
      relatedExternalId: null,
      settledProformaExternalIds: [],
      recurringExternalId: null,
      proformaDeductionMinor: 0,
      exportedAt: null,
      customer: {
        name: custName,
        ico,
        dic: `CZ${ico}`,
        vatPayer: true,
        street: "",
        city: "",
        zip: "",
        country: "Česká republika",
        email: "",
        phone: "",
        registryNote: "",
      },
      subtotalMinor: Math.round(totalMinor / 1.21),
      vatTotalMinor: totalMinor - Math.round(totalMinor / 1.21),
      roundingMinor: 0,
      totalMinor,
      paidMinor: totalMinor,
      paidAt: dueDate,
      items: [
        {
          description: desc,
          quantityMilli: 1000,
          unit: "rok",
          unitPriceMinor: Math.round(totalMinor / 1.21),
          priceType: "without_vat",
          catalogExternalId: null,
          vatRate: 21,
          subtotalMinor: Math.round(totalMinor / 1.21),
          vatMinor: totalMinor - Math.round(totalMinor / 1.21),
          totalMinor,
        },
      ],
    });

    const history: ImportInvoice[] = [
      // Yearly hosting
      makeInv("20240010", "2024-10-01", "2024-10-08", "SICHR Design s.r.o.", "46902112", "Hosting domény sichrdesign.cz", 599000),
      makeInv("20250010", "2025-10-01", "2025-10-08", "SICHR Design s.r.o.", "46902112", "Hosting domény sichrdesign.cz", 599000),
      makeInv("20260025", "2026-10-01", "2026-10-08", "SICHR Design s.r.o.", "46902112", "Hosting domény sichrdesign.cz", 599000),
      // Monthly last-day retainer
      makeInv("20260020", "2026-08-31", "2026-09-14", "ACME s.r.o.", "27082440", "Měsíční správa 08/2026", 1210000),
      makeInv("20260022", "2026-09-30", "2026-10-14", "ACME s.r.o.", "27082440", "Měsíční správa 09/2026", 1210000),
      makeInv("20260026", "2026-10-31", "2026-11-14", "ACME s.r.o.", "27082440", "Měsíční správa 10/2026", 1210000),
    ];

    const detected = detectRecurringFromInvoices(history, [], "2026-11-30");
    expect(detected).toHaveLength(2);

    const yearly = detected.find((r) => r.customer.ico === "46902112")!;
    expect(yearly.frequency).toBe("yearly");
    expect(yearly.intervalCount).toBe(1);
    expect(yearly.nextRunDate).toBe("2027-10-01");
    expect(yearly.dueDays).toBe(7);
    expect(yearly.detectedFromHistory).toBe(true);
    expect(yearly.detectionConfidence).toBe("high");
    expect(yearly.matchedInvoiceExternalIds).toHaveLength(3);

    const monthly = detected.find((r) => r.customer.ico === "27082440")!;
    expect(monthly.frequency).toBe("monthly");
    expect(monthly.issueLastDayOfMonth).toBe(true);
    expect(monthly.nextRunDate).toBe("2026-12-31");
  });

  it("generuje stabilní deterministické UUID pro idempotentní opakování importu", () => {
    const a = deterministicImportUuid("comp-1", "invoice", "invoice:901");
    const b = deterministicImportUuid("comp-1", "invoice", "invoice:901");
    const c = deterministicImportUuid("comp-2", "invoice", "invoice:901");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("nadlimitní XLSX odmítne celý import se srozumitelnou chybou (nic se tiše nevynechá)", () => {
    const wide = [Array.from({ length: 600 }, (_, i) => `Sloupec ${i}`)];
    const xlsx = makeXlsxBytes("Faktury", wide);
    expect(() => buildBundleFromFiles([{ name: "export.xlsx", bytes: xlsx }])).toThrow(
      /Excel „export\.xlsx“: .*512 sloupců/,
    );
    const zipped = zipSync({ "export.xlsx": xlsx });
    expect(() => buildBundleFromFiles([{ name: "balik.zip", bytes: zipped }])).toThrow(/Archiv „balik\.zip“: Excel „export\.xlsx“/);
  });

  it("iDoklad API mapper zachová AccountedByInvoiceId, číselné ProformaInvoices, součet záloh, DocumentType=10/6/4/3/2 i pokladní Person/PairedDocument", () => {
    const bundle = mapIdokladApiDataToBundle({
      agenda: { Name: "Test s.r.o.", IdentificationNumber: "12345678", VatIdentificationNumber: "CZ12345678" },
      currencies: [{ Id: 1, Code: "CZK" }],
      countries: [{ Id: 1, Name: "Česká republika", Code: "CZ" }],
      paymentOptions: [{ Id: 1, Name: "Převodem", Code: "bank" }],
      constantSymbols: [{ Id: 1, Code: "0308" }],
      banks: [],
      bankAccounts: [],
      numericSequences: [],
      contacts: [{ Id: 10, CompanyName: "Klient A" }],
      priceListItems: [],
      proformaInvoices: [
        { Id: 101, DocumentNumber: "ZF-1", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, AccountedByInvoiceId: 500, Prices: { TotalWithVat: 200 } },
        { Id: 102, DocumentNumber: "ZF-2", DateOfIssue: "2026-05-02", DateOfMaturity: "2026-05-16", PartnerId: 10, AccountedByInvoiceId: 500, Prices: { TotalWithVat: 300 } },
      ],
      issuedInvoices: [
        {
          Id: 500,
          DocumentNumber: "FV-500",
          DateOfIssue: "2026-05-20",
          DateOfTaxing: "2026-05-20",
          DateOfMaturity: "2026-06-03",
          PartnerId: 10,
          ProformaInvoices: [101, 103],
          Prices: { TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 500 },
          Items: [
            { Name: "Dodávka", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 2, Prices: { UnitPrice: 1000, TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 1000 } },
            { Name: "Odpočet zálohy 1", ItemType: 2, Amount: 1, Prices: { TotalWithVat: -200 } },
            { Name: "Odpočet zálohy 2", ItemType: 2, Amount: 1, Prices: { TotalWithVat: -300 } },
          ],
        },
      ],
      issuedTaxDocuments: [],
      creditNotes: [],
      salesOrders: [],
      salesReceipts: [],
      recurringInvoices: [],
      issuedPayments: [
        { Id: 1, DocumentType: 6, InvoiceId: 77, DateOfPayment: "2026-05-10", Prices: { PaymentAmount: 500 } },
        { Id: 2, DocumentType: 3, InvoiceId: 88, DateOfPayment: "2026-05-11", Prices: { PaymentAmount: 300 } },
        { Id: 3, DocumentType: 2, InvoiceId: 99, DateOfPayment: "2026-05-12", Prices: { PaymentAmount: 200 } },
        { Id: 4, DocumentType: 4, InvoiceId: 111, DateOfPayment: "2026-05-12", Prices: { PaymentAmount: 200 } },
        { Id: 5, DocumentType: 10, InvoiceId: 222, DateOfPayment: "2026-05-12", Prices: { PaymentAmount: 200 } },
      ],
      receivedInvoices: [],
      receivedReceipts: [],
      bankStatements: [],
      cashRegisters: [{ Id: 1, Name: "Hlavní", CurrencyId: 1 }],
      cashVouchers: [
        {
          Id: 701,
          CashRegisterId: 1,
          DocumentNumber: "PPD-701",
          MovementType: 1,
          CurrencyId: 1,
          DateOfTransaction: "2026-05-15",
          Person: "Jan Novák",
          Prices: { TotalWithVat: 1500 },
          PairedDocument: { DocumentId: 500, DocumentType: 0 },
        },
        {
          Id: 702,
          CashRegisterId: 1,
          DocumentNumber: "VPD-702",
          MovementType: -1,
          CurrencyId: 1,
          DateOfTransaction: "2026-05-15",
          Person: "Dodavatel XYZ",
          Prices: { TotalWithVat: 800 },
          PairedDocument: { DocumentId: 600, DocumentType: 5 },
        },
      ],
      warnings: [],
    });

    const finalInv = bundle.invoices.find((i) => i.externalId === "invoice:500")!;
    expect(finalInv.settledProformaExternalIds).toEqual(
      expect.arrayContaining(["proforma:101", "proforma:102", "proforma:103"]),
    );
    expect(finalInv.relatedExternalId).toBe("proforma:101");
    // Součet všech ItemType === 2 odpočtů: 200 + 300 = 500 Kč (50 000 hal)
    expect(finalInv.proformaDeductionMinor).toBe(50_000);

    const srPay = bundle.payments.find((p) => p.externalId === "payment:1")!;
    expect(srPay.invoiceExternalId).toBe("sales_receipt:77");
    expect(srPay.direction).toBe("in");

    const cnPay = bundle.payments.find((p) => p.externalId === "payment:2")!;
    expect(cnPay.invoiceExternalId).toBe("credit_note:88");
    expect(cnPay.direction).toBe("out");

    expect(bundle.payments.find((p) => p.externalId === "payment:3")!.invoiceExternalId).toBeNull();
    expect(bundle.payments.find((p) => p.externalId === "payment:4")!.invoiceExternalId).toBeNull();
    expect(bundle.payments.find((p) => p.externalId === "payment:5")!.invoiceExternalId).toBe(
      "tax_document:222",
    );

    const cvIn = bundle.cashVouchers.find((v) => v.externalId === "cash_voucher:701")!;
    expect(cvIn.counterpartyName).toBe("Jan Novák");
    expect(cvIn.invoiceExternalId).toBe("invoice:500");
    const cvOut = bundle.cashVouchers.find((v) => v.externalId === "cash_voucher:702")!;
    expect(cvOut.counterpartyName).toBe("Dodavatel XYZ");
    expect(cvOut.purchaseExternalId).toBe("received_invoice:600");
  });

  it("jednotný oficiální DocumentType enum napříč řadami, bankou i pokladnou + zdaněné odpočty záloh", () => {
    const bundle = mapIdokladApiDataToBundle({
      agenda: { Name: "Test s.r.o.", IdentificationNumber: "12345678", VatIdentificationNumber: "CZ12345678" },
      currencies: [{ Id: 1, Code: "CZK" }],
      countries: [{ Id: 1, Name: "Česká republika", Code: "CZ" }],
      paymentOptions: [{ Id: 1, Name: "Převodem", Code: "bank" }],
      constantSymbols: [{ Id: 1, Code: "0308" }],
      banks: [],
      bankAccounts: [],
      numericSequences: [
        { Id: 1, DocumentType: 0, Name: "FV", NumberFormat: "FV{RRRR}{NNN}", LastNumber: 1, Year: 2026 },
        { Id: 2, DocumentType: 2, Name: "Pokladna", NumberFormat: "PD{NNN}", LastNumber: 1, Year: 2026 },
        { Id: 3, DocumentType: 4, Name: "Výpis", NumberFormat: "BV{NNN}", LastNumber: 1, Year: 2026 },
        { Id: 4, DocumentType: 6, Name: "Prodejka", NumberFormat: "PR{NNN}", LastNumber: 1, Year: 2026 },
        { Id: 5, DocumentType: 7, Name: "Objednávka", NumberFormat: "OBJ{NNN}", LastNumber: 1, Year: 2026 },
        { Id: 6, DocumentType: 10, Name: "DD", NumberFormat: "DD{NNN}", LastNumber: 1, Year: 2026 },
        { Id: 7, DocumentType: 11, Name: "Účtenky", NumberFormat: "UC{NNN}", LastNumber: 1, Year: 2026 },
      ],
      contacts: [{ Id: 10, CompanyName: "Klient A" }],
      priceListItems: [],
      proformaInvoices: [
        { Id: 201, DocumentNumber: "ZF-201", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, AccountedByInvoiceId: 600, Prices: { TotalWithVat: 605 } },
      ],
      issuedTaxDocuments: [
        {
          Id: 301,
          DocumentNumber: "DD-301",
          ProformaInvoiceId: 201,
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [
            { Name: "Zdaněná záloha", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 1, Prices: { UnitPrice: 500, TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } },
          ],
        },
      ],
      issuedInvoices: [
        {
          Id: 600,
          DocumentNumber: "FV-600",
          DateOfIssue: "2026-05-20",
          DateOfTaxing: "2026-05-20",
          DateOfMaturity: "2026-06-03",
          PartnerId: 10,
          ProformaInvoices: [201],
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [
            { Name: "Dodávka", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 1, Prices: { UnitPrice: 1000, TotalWithoutVat: 1000, TotalVat: 210, TotalWithVat: 1210 } },
            { Name: "Odpočet zdaněné zálohy", ItemType: 2, Amount: 1, VatRateType: 1, Prices: { TotalWithoutVat: -500, TotalVat: -105, TotalWithVat: -605 } },
          ],
        },
      ],
      creditNotes: [],
      salesOrders: [],
      salesReceipts: [],
      recurringInvoices: [],
      issuedPayments: [],
      receivedInvoices: [],
      receivedReceipts: [],
      bankStatements: [
        { Id: 801, MovementType: 1, CurrencyId: 1, DateOfTransaction: "2026-05-10", Prices: { TotalWithVat: 500 }, PairedDocument: { DocumentId: 77, DocumentType: 6 } },
        { Id: 802, MovementType: 1, CurrencyId: 1, DateOfTransaction: "2026-05-10", Prices: { TotalWithVat: 605 }, PairedDocument: { DocumentId: 301, DocumentType: 10 } },
        { Id: 803, MovementType: -1, CurrencyId: 1, DateOfTransaction: "2026-05-10", Prices: { TotalWithVat: 199 }, PairedDocument: { DocumentId: 9, DocumentType: 11 } },
      ],
      cashRegisters: [{ Id: 1, Name: "Hlavní", CurrencyId: 1 }],
      cashVouchers: [
        { Id: 901, CashRegisterId: 1, DocumentNumber: "VPD-901", MovementType: -1, CurrencyId: 1, DateOfTransaction: "2026-05-15", Prices: { TotalWithVat: 199 }, PairedDocument: { DocumentId: 9, DocumentType: 11 } },
        { Id: 902, CashRegisterId: 1, DocumentNumber: "VPD-902", MovementType: -1, CurrencyId: 1, DateOfTransaction: "2026-05-15", Prices: { TotalWithVat: 100 }, PairedDocument: { DocumentId: 9, DocumentType: 7 } },
      ],
      warnings: [],
    });

    // Číselné řady: 2 (CashVoucher) a 4 (BankStatement) přeskočeny; 6=sales_receipt, 7=quote, 10=tax_document, 11=receipt
    expect(bundle.sequences.map((s) => `${s.externalId}:${s.docType}`)).toEqual([
      "seq:1:invoice",
      "seq:4:sales_receipt",
      "seq:5:quote",
      "seq:6:tax_document",
      "seq:7:receipt",
    ]);

    // BankStatements PairedDocument: 6=sales_receipt, 10=tax_document, 11=receipt
    expect(bundle.bankTransactions.find((b) => b.externalId === "bank_tx:801")!.matchedInvoiceExternalId).toBe("sales_receipt:77");
    expect(bundle.bankTransactions.find((b) => b.externalId === "bank_tx:802")!.matchedInvoiceExternalId).toBe("tax_document:301");
    expect(bundle.bankTransactions.find((b) => b.externalId === "bank_tx:803")!.matchedPurchaseExternalId).toBe("receipt:9");

    // CashVouchers PairedDocument: 11=ReceivedReceipt -> receipt:9, 7=SalesOrder -> null
    expect(bundle.cashVouchers.find((v) => v.externalId === "cash_voucher:901")!.purchaseExternalId).toBe("receipt:9");
    expect(bundle.cashVouchers.find((v) => v.externalId === "cash_voucher:902")!.purchaseExternalId).toBeNull();
    expect(bundle.cashVouchers.find((v) => v.externalId === "cash_voucher:902")!.invoiceExternalId).toBeNull();

    // Vyúčtovací faktura má strukturovaný zdaněný odpočet navázaný na DD-301 i hrubý základ 1 000 Kč
    const fv600 = bundle.invoices.find((i) => i.externalId === "invoice:600")!;
    expect(fv600.subtotalMinor).toBe(100_000);
    expect(fv600.vatTotalMinor).toBe(10_500);
    expect(fv600.totalMinor).toBe(60_500);
    expect(fv600.roundingMinor).toBe(0);
    expect(fv600.advanceDeductions).toEqual([
      expect.objectContaining({
        sourceProformaExternalId: "proforma:201",
        sourceTaxDocumentExternalId: "tax_document:301",
        sourceNumber: "DD-301",
        taxRate: 21,
        baseMinor: 50_000,
        vatMinor: 10_500,
        totalMinor: 60_500,
        wasTaxed: true,
      }),
    ]);
  });

  it("iDoklad API mapper respektuje InvoiceProformaId, IsTaxMovement, PaymentId na DD i vícesazbové DD", () => {
    const bundle = mapIdokladApiDataToBundle({
      agenda: { Name: "Test s.r.o.", IdentificationNumber: "12345678", VatIdentificationNumber: "CZ12345678" },
      currencies: [{ Id: 1, Code: "CZK" }],
      countries: [{ Id: 1, Name: "Česká republika", Code: "CZ" }],
      paymentOptions: [{ Id: 1, Name: "Převodem", Code: "bank" }],
      constantSymbols: [{ Id: 1, Code: "0308" }],
      banks: [],
      bankAccounts: [],
      numericSequences: [],
      contacts: [{ Id: 10, CompanyName: "Klient Multi" }],
      priceListItems: [],
      proformaInvoices: [
        { Id: 201, DocumentNumber: "ZF-201", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, AccountedByInvoiceId: 700, Prices: { TotalWithVat: 605 } },
        { Id: 202, DocumentNumber: "ZF-202", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, AccountedByInvoiceId: 700, Prices: { TotalWithVat: 605 } },
        { Id: 203, DocumentNumber: "ZF-203", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, AccountedByInvoiceId: 701, Prices: { TotalWithVat: 1165 } },
      ],
      issuedTaxDocuments: [
        {
          Id: 301,
          DocumentNumber: "DD-201",
          ProformaInvoiceId: 201,
          PaymentId: 901,
          AccountedByInvoiceId: 700,
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [{ Name: "Záloha 201", ItemType: 0, VatRateType: 1, Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } }],
        },
        {
          Id: 302,
          DocumentNumber: "DD-202",
          ProformaInvoiceId: 202,
          PaymentId: 902,
          AccountedByInvoiceId: 700,
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [{ Name: "Záloha 202", ItemType: 0, VatRateType: 1, Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } }],
        },
        {
          Id: 303,
          DocumentNumber: "DD-MULTI",
          ProformaInvoiceId: 203,
          AccountedByInvoiceId: 701,
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          Prices: { TotalWithoutVat: 1000, TotalVat: 165, TotalWithVat: 1165 },
          Items: [
            { Name: "Záloha 21%", ItemType: 0, VatRateType: 1, Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } },
            { Name: "Záloha 12%", ItemType: 0, VatRateType: 0, Prices: { TotalWithoutVat: 500, TotalVat: 60, TotalWithVat: 560 } },
          ],
        },
      ],
      issuedInvoices: [
        {
          Id: 700,
          DocumentNumber: "FV-700",
          DateOfIssue: "2026-05-20",
          DateOfTaxing: "2026-05-20",
          DateOfMaturity: "2026-06-03",
          PartnerId: 10,
          ProformaInvoices: [201, 202],
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [
            { Name: "Dodávka", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 1, Prices: { UnitPrice: 1000, TotalWithoutVat: 1000, TotalVat: 210, TotalWithVat: 1210 } },
            // SDK používá InvoiceProformaId: 202 — musí spárovat DD-202, nikoli DD-201!
            { Name: "Odpočet", ItemType: 2, InvoiceProformaId: 202, IsTaxMovement: true, VatRateType: 1, Prices: { TotalWithoutVat: -500, TotalVat: -105, TotalWithVat: -605 } },
          ],
        },
        {
          Id: 701,
          DocumentNumber: "FV-701",
          DateOfIssue: "2026-05-20",
          DateOfTaxing: "2026-05-20",
          DateOfMaturity: "2026-06-03",
          PartnerId: 10,
          ProformaInvoices: [203],
          Prices: { TotalWithoutVat: 0, TotalVat: 0, TotalWithVat: 0 },
          Items: [
            { Name: "Služba 21%", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 1, Prices: { UnitPrice: 500, TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } },
            { Name: "Služba 12%", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 0, Prices: { UnitPrice: 500, TotalWithoutVat: 500, TotalVat: 60, TotalWithVat: 560 } },
            { Name: "Odpočet 21%", ItemType: 2, InvoiceProformaId: 203, IsTaxMovement: true, VatRateType: 1, Prices: { TotalWithoutVat: -500, TotalVat: -105, TotalWithVat: -605 } },
            { Name: "Odpočet 12%", ItemType: 2, InvoiceProformaId: 203, IsTaxMovement: true, VatRateType: 0, Prices: { TotalWithoutVat: -500, TotalVat: -60, TotalWithVat: -560 } },
          ],
        },
      ],
      creditNotes: [],
      salesOrders: [],
      salesReceipts: [],
      recurringInvoices: [],
      issuedPayments: [
        { Id: 901, DocumentType: 1, InvoiceId: 201, DateOfPayment: "2026-05-02", Prices: { PaymentAmount: 605 } },
        { Id: 902, DocumentType: 1, InvoiceId: 202, DateOfPayment: "2026-05-02", Prices: { PaymentAmount: 605 } },
        { Id: 903, DocumentType: 1, InvoiceId: 203, IssuedTaxDocumentId: 303, DateOfPayment: "2026-05-02", Prices: { PaymentAmount: 1165 } },
      ],
      receivedInvoices: [],
      receivedReceipts: [],
      bankStatements: [],
      cashRegisters: [],
      cashVouchers: [],
      warnings: [],
    });

    const td301 = bundle.invoices.find((i) => i.externalId === "tax_document:301")!;
    const td303 = bundle.invoices.find((i) => i.externalId === "tax_document:303")!;
    expect(td301.sourcePaymentExternalId).toBe("payment:901");
    expect(td303.sourcePaymentExternalId).toBe("payment:903");

    const fv700 = bundle.invoices.find((i) => i.externalId === "invoice:700")!;
    expect(fv700.advanceDeductions).toHaveLength(1);
    expect(fv700.advanceDeductions![0].sourceProformaExternalId).toBe("proforma:202");
    expect(fv700.advanceDeductions![0].sourceTaxDocumentExternalId).toBe("tax_document:302");

    const fv701 = bundle.invoices.find((i) => i.externalId === "invoice:701")!;
    expect(fv701.totalMinor).toBe(0);
    expect(fv701.roundingMinor).toBe(0);
    expect(fv701.advanceDeductions).toHaveLength(2);
    expect(fv701.advanceDeductions!.every((d) => d.sourceTaxDocumentExternalId === "tax_document:303")).toBe(true);
  });

  it("zúží kandidátní daňové doklady podle IssuedTaxDocumentIds a při více zálohách bez vazby nehádá [0]", () => {
    const bundle = mapIdokladApiDataToBundle({
      agenda: { Id: 1, Name: "Dodavatel s.r.o.", IdentificationNumber: "12345678", VatIdentificationNumber: "CZ12345678", HasVatRegime: true },
      currencies: [{ Id: 1, Code: "CZK" }],
      banks: [],
      countries: [],
      constantSymbols: [],
      paymentOptions: [],
      bankAccounts: [],
      numericSequences: [],
      contacts: [{ Id: 10, CompanyName: "Klient s.r.o." }],
      priceListItems: [],
      proformaInvoices: [
        { Id: 211, DocumentNumber: "ZF-211", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, Prices: { TotalWithVat: 605 }, Items: [] },
        { Id: 212, DocumentNumber: "ZF-212", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, Prices: { TotalWithVat: 605 }, Items: [] },
      ],
      issuedTaxDocuments: [
        {
          Id: 311,
          DocumentNumber: "DD-311",
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          ProformaInvoiceId: 211,
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [{ Name: "Záloha 211", VatRateType: 1, Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } }],
        },
        {
          Id: 312,
          DocumentNumber: "DD-312",
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          ProformaInvoiceId: 212,
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [{ Name: "Záloha 212", VatRateType: 1, Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } }],
        },
      ],
      issuedInvoices: [
        {
          Id: 710,
          DocumentNumber: "FV-710",
          DateOfIssue: "2026-05-20",
          DateOfTaxing: "2026-05-20",
          DateOfMaturity: "2026-06-03",
          PartnerId: 10,
          ProformaInvoices: [211, 212],
          IssuedTaxDocumentIds: [312],
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [
            { Name: "Dodávka", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 1, Prices: { UnitPrice: 1000, TotalWithoutVat: 1000, TotalVat: 210, TotalWithVat: 1210 } },
            // Bez InvoiceProformaId, ale IssuedTaxDocumentIds=[312] jednoznačně určí DD-312 i ZF-212!
            { Name: "Odpočet", ItemType: 2, IsTaxMovement: true, VatRateType: 1, Prices: { TotalWithoutVat: -500, TotalVat: -105, TotalWithVat: -605 } },
          ],
        },
        {
          Id: 711,
          DocumentNumber: "FV-711",
          DateOfIssue: "2026-05-20",
          DateOfTaxing: "2026-05-20",
          DateOfMaturity: "2026-06-03",
          PartnerId: 10,
          ProformaInvoices: [211, 212],
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [
            { Name: "Dodávka", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 1, Prices: { UnitPrice: 1000, TotalWithoutVat: 1000, TotalVat: 210, TotalWithVat: 1210 } },
            // Bez InvoiceProformaId i bez IssuedTaxDocumentIds — nesmí hádat ZF-211!
            { Name: "Odpočet nezdaněný", ItemType: 2, IsTaxMovement: false, VatRateType: 2, Prices: { TotalWithoutVat: -500, TotalVat: 0, TotalWithVat: -500 } },
          ],
        },
      ],
      creditNotes: [],
      salesOrders: [],
      salesReceipts: [],
      recurringInvoices: [],
      issuedPayments: [],
      receivedInvoices: [],
      receivedReceipts: [],
      bankStatements: [],
      cashRegisters: [],
      cashVouchers: [],
      warnings: [],
    });

    const fv710 = bundle.invoices.find((i) => i.externalId === "invoice:710")!;
    expect(fv710.advanceDeductions).toHaveLength(1);
    expect(fv710.advanceDeductions![0].sourceTaxDocumentExternalId).toBe("tax_document:312");
    expect(fv710.advanceDeductions![0].sourceProformaExternalId).toBe("proforma:212");

    const fv711 = bundle.invoices.find((i) => i.externalId === "invoice:711")!;
    expect(fv711.advanceDeductions).toHaveLength(1);
    expect(fv711.advanceDeductions![0].sourceProformaExternalId).toBeNull();
    expect(bundle.warnings.some((w) => w.includes("FV-711"))).toBe(true);
  });

  it("rezervuje explicitní IssuedTaxDocumentId před heuristickým párováním (nezávislé na pořadí řádků) a negeneruje falešné zaokrouhlení při změně sazby", () => {
    const bundle = mapIdokladApiDataToBundle({
      agenda: { Id: 1, Name: "Dodavatel s.r.o.", IdentificationNumber: "12345678", VatIdentificationNumber: "CZ12345678", HasVatRegime: true },
      currencies: [{ Id: 1, Code: "CZK" }],
      banks: [],
      countries: [],
      constantSymbols: [],
      paymentOptions: [],
      bankAccounts: [],
      numericSequences: [],
      contacts: [{ Id: 10, CompanyName: "Klient s.r.o." }],
      priceListItems: [],
      proformaInvoices: [
        { Id: 221, DocumentNumber: "ZF-221", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, Prices: { TotalWithVat: 605 }, Items: [] },
        { Id: 222, DocumentNumber: "ZF-222", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, Prices: { TotalWithVat: 605 }, Items: [] },
        { Id: 223, DocumentNumber: "ZF-223", DateOfIssue: "2023-12-01", DateOfMaturity: "2023-12-15", PartnerId: 10, Prices: { TotalWithVat: 1150 }, Items: [] },
      ],
      issuedTaxDocuments: [
        {
          Id: 321,
          DocumentNumber: "DD-321",
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          ProformaInvoiceId: 221,
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [{ Name: "Záloha 221", VatRateType: 1, Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } }],
        },
        {
          Id: 322,
          DocumentNumber: "DD-322",
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          ProformaInvoiceId: 222,
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [{ Name: "Záloha 222", VatRateType: 1, Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } }],
        },
        {
          Id: 323,
          DocumentNumber: "DD-323",
          DateOfIssue: "2023-12-10",
          DateOfTaxing: "2023-12-10",
          PartnerId: 10,
          ProformaInvoiceId: 223,
          Prices: { TotalWithoutVat: 1000, TotalVat: 150, TotalWithVat: 1150 },
          Items: [{ Name: "Záloha 15%", VatRateType: 0, HasCustomVatRate: true, CustomVatRate: 15, Prices: { TotalWithoutVat: 1000, TotalVat: 150, TotalWithVat: 1150 } }],
        },
      ],
      issuedInvoices: [
        {
          Id: 720,
          DocumentNumber: "FV-720",
          DateOfIssue: "2026-05-20",
          DateOfTaxing: "2026-05-20",
          DateOfMaturity: "2026-06-03",
          PartnerId: 10,
          ProformaInvoices: [221, 222],
          Prices: { TotalWithoutVat: 0, TotalVat: 0, TotalWithVat: 0 },
          Items: [
            { Name: "Dodávka", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 1, Prices: { UnitPrice: 1000, TotalWithoutVat: 1000, TotalVat: 210, TotalWithVat: 1210 } },
            // Neodkazovaný řádek PŘED explicitně odkazovaným DD-321 -> musí spárovat DD-322 a zachovat pořadí!
            { Name: "Odpočet bez odkazu", ItemType: 2, IsTaxMovement: true, VatRateType: 1, Prices: { TotalWithoutVat: -500, TotalVat: -105, TotalWithVat: -605 } },
            { Name: "Odpočet explicitní", ItemType: 2, IsTaxMovement: true, IssuedTaxDocumentId: 321, VatRateType: 1, Prices: { TotalWithoutVat: -500, TotalVat: -105, TotalWithVat: -605 } },
          ],
        },
        {
          Id: 721,
          DocumentNumber: "FV-721-RC",
          DateOfIssue: "2024-02-01",
          DateOfTaxing: "2024-02-01",
          DateOfMaturity: "2024-02-15",
          PartnerId: 10,
          ProformaInvoices: [223],
          Prices: { TotalWithoutVat: 0, TotalVat: 0, TotalWithVat: 0 },
          Items: [
            { Name: "Dodávka 12%", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 0, Prices: { UnitPrice: 1000, TotalWithoutVat: 1000, TotalVat: 120, TotalWithVat: 1120 } },
            { Name: "Odpočet 15%", ItemType: 2, IsTaxMovement: true, IssuedTaxDocumentId: 323, VatRateType: 0, HasCustomVatRate: true, CustomVatRate: 15, Prices: { TotalWithoutVat: -1000, TotalVat: -150, TotalWithVat: -1150 } },
          ],
        },
      ],
      creditNotes: [],
      salesOrders: [],
      salesReceipts: [],
      recurringInvoices: [],
      issuedPayments: [],
      receivedInvoices: [],
      receivedReceipts: [],
      bankStatements: [],
      cashRegisters: [],
      cashVouchers: [],
      warnings: [],
    });

    const fv720 = bundle.invoices.find((i) => i.externalId === "invoice:720")!;
    expect(fv720.advanceDeductions).toHaveLength(2);
    expect(fv720.advanceDeductions![0].sourceTaxDocumentExternalId).toBe("tax_document:322");
    expect(fv720.advanceDeductions![1].sourceTaxDocumentExternalId).toBe("tax_document:321");

    const fv721 = bundle.invoices.find((i) => i.externalId === "invoice:721")!;
    expect(fv721.totalMinor).toBe(0);
    expect(fv721.roundingMinor).toBe(0);
  });

  it("Pass 1 ověřuje AccountedByInvoiceId i sazbovou/celkovou kapacitu explicitního DD mimo candidateTaxDocs a mapuje DPH/kurz pokladních dokladů", () => {
    const bundle = mapIdokladApiDataToBundle({
      agenda: { Id: 1, Name: "R15 s.r.o.", IdentificationNumber: "11223344", VatIdentificationNumber: "CZ11223344", HasVatRegime: true },
      currencies: [
        { Id: 1, Code: "CZK" },
        { Id: 2, Code: "EUR" },
      ],
      banks: [],
      countries: [{ Id: 1, Name: "Česká republika", Code: "CZ" }],
      constantSymbols: [],
      paymentOptions: [{ Id: 1, Name: "Převodem", Code: "bank" }],
      bankAccounts: [],
      numericSequences: [],
      contacts: [{ Id: 10, CompanyName: "Odběratel R15" }],
      priceListItems: [],
      proformaInvoices: [
        {
          Id: 501,
          DocumentNumber: "Z-501",
          DateOfIssue: "2026-05-01",
          DateOfMaturity: "2026-05-15",
          PartnerId: 10,
          Prices: { TotalWithoutVat: 1000, TotalVat: 210, TotalWithVat: 1210 },
          Items: [{ Name: "Záloha 501", ItemType: 0, Amount: 1, VatRateType: 1, Prices: { UnitPrice: 1000, TotalWithoutVat: 1000, TotalVat: 210, TotalWithVat: 1210 } }],
        },
      ],
      issuedTaxDocuments: [
        // DD-601 není v candidateTaxDocs faktury 801 (jiná proforma / chybí v ProformaInvoices), je již vyúčtován fakturou 999
        {
          Id: 601,
          DocumentNumber: "DD-601",
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          ProformaInvoiceId: 599,
          AccountedByInvoiceId: 999,
          Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 },
          Items: [{ Name: "Záloha cizí", VatRateType: 1, Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } }],
        },
        // DD-602 není v candidateTaxDocs faktury 801, má multi-rate (21 %: 605 Kč, 12 %: 560 Kč)
        {
          Id: 602,
          DocumentNumber: "DD-602",
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          ProformaInvoiceId: 598,
          Prices: { TotalWithoutVat: 1000, TotalVat: 165, TotalWithVat: 1165 },
          Items: [
            { Name: "Záloha 21%", VatRateType: 1, Prices: { TotalWithoutVat: 500, TotalVat: 105, TotalWithVat: 605 } },
            { Name: "Záloha 12%", VatRateType: 0, Prices: { TotalWithoutVat: 500, TotalVat: 60, TotalWithVat: 560 } },
          ],
        },
      ],
      issuedInvoices: [
        {
          Id: 801,
          DocumentNumber: "FV-801",
          DateOfIssue: "2026-05-20",
          DateOfTaxing: "2026-05-20",
          DateOfMaturity: "2026-06-03",
          PartnerId: 10,
          ProformaInvoices: [501],
          Prices: { TotalWithoutVat: 1000, TotalVat: 210, TotalWithVat: 1210 },
          Items: [
            { Name: "Plnění", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 1, Prices: { UnitPrice: 3000, TotalWithoutVat: 3000, TotalVat: 630, TotalWithVat: 3630 } },
            // Pokus o připojení DD-601 vlastněného jinou fakturou #999 -> odmítnuto s varováním
            { Name: "Odpočet cizí DD", ItemType: 2, IsTaxMovement: true, IssuedTaxDocumentId: 601, VatRateType: 1, Prices: { TotalWithoutVat: -500, TotalVat: -105, TotalWithVat: -605 } },
            // Platný 21% řádek na multi-rate DD-602 mimo candidateTaxDocs
            { Name: "Odpočet DD-602 21%", ItemType: 2, IsTaxMovement: true, IssuedTaxDocumentId: 602, VatRateType: 1, Prices: { TotalWithoutVat: -500, TotalVat: -105, TotalWithVat: -605 } },
            // Překročený 21% řádek na DD-602 (zbývá 0 v 21%, 560 ve 12%) -> odmítnuto s varováním
            { Name: "Odpočet DD-602 21% duplicitní", ItemType: 2, IsTaxMovement: true, IssuedTaxDocumentId: 602, VatRateType: 1, Prices: { TotalWithoutVat: -100, TotalVat: -21, TotalWithVat: -121 } },
            // Platný 12% řádek na stejném multi-rate DD-602 -> projde!
            { Name: "Odpočet DD-602 12%", ItemType: 2, IsTaxMovement: true, IssuedTaxDocumentId: 602, VatRateType: 0, Prices: { TotalWithoutVat: -500, TotalVat: -60, TotalWithVat: -560 } },
          ],
        },
      ],
      creditNotes: [],
      salesOrders: [],
      salesReceipts: [],
      recurringInvoices: [],
      issuedPayments: [],
      receivedInvoices: [],
      receivedReceipts: [],
      bankStatements: [],
      cashRegisters: [{ Id: 1, Name: "Pokladna EUR", CurrencyId: 2, InitialState: 0, IsDefault: true }],
      cashVouchers: [
        {
          Id: 901,
          CashRegisterId: 1,
          DocumentNumber: "PPD-901",
          MovementType: 1,
          CurrencyId: 2,
          ExchangeRate: 25.15,
          ExchangeRateAmount: 1,
          DateOfTransaction: "2026-05-15",
          Description: "Hotovostní příjem EUR s DPH",
          Prices: { TotalWithoutVat: 100, TotalVat: 21, TotalWithVat: 121 },
          Items: [{ VatRateType: 1 }],
        },
      ],
      warnings: [],
    });

    const fv801 = bundle.invoices.find((i) => i.externalId === "invoice:801")!;
    expect(fv801.advanceDeductions).toHaveLength(4);
    expect(fv801.advanceDeductions![0].sourceTaxDocumentExternalId).toBeNull();
    expect(fv801.advanceDeductions![1].sourceTaxDocumentExternalId).toBe("tax_document:602");
    expect(fv801.advanceDeductions![2].sourceTaxDocumentExternalId).toBeNull();
    expect(fv801.advanceDeductions![3].sourceTaxDocumentExternalId).toBe("tax_document:602");
    expect(bundle.warnings.some((w) => w.includes("DD-601") && w.includes("#999"))).toBe(true);
    expect(bundle.warnings.some((w) => w.includes("DD-602") && w.includes("kapacitu"))).toBe(true);

    const vch = bundle.cashVouchers[0];
    expect(vch.amountMinor).toBe(12_100);
    expect(vch.subtotalMinor).toBe(10_000);
    expect(vch.vatMinor).toBe(2_100);
    expect(vch.vatRate).toBe(21);
    expect(vch.currency).toBe("EUR");
    expect(vch.exchangeRate).toBe("25.15");
    expect(vch.exchangeRateAmount).toBe(1);
  });

  it("Pass 2 hlídá celkovou kapacitu DD i při existující sazbové mapě a mapuje vícesazbové pokladní doklady (0 % + 21 %)", () => {
    const bundle = mapIdokladApiDataToBundle({
      agenda: { Id: 1, Name: "R16 s.r.o.", IdentificationNumber: "11223344", VatIdentificationNumber: "CZ11223344", HasVatRegime: true },
      currencies: [{ Id: 1, Code: "CZK" }],
      banks: [],
      countries: [{ Id: 1, Name: "Česká republika", Code: "CZ" }],
      constantSymbols: [],
      paymentOptions: [{ Id: 1, Name: "Převodem", Code: "bank" }],
      bankAccounts: [],
      numericSequences: [],
      contacts: [{ Id: 10, CompanyName: "Klient R16" }],
      priceListItems: [],
      proformaInvoices: [
        { Id: 610, DocumentNumber: "Z-610", DateOfIssue: "2026-05-01", DateOfMaturity: "2026-05-15", PartnerId: 10, Prices: { TotalWithVat: 242 }, Items: [] },
      ],
      issuedTaxDocuments: [
        // Syntetický rozpor: hlavička má jen 121 Kč, ale položka 242 Kč -> Pass 2 nesmí přiřadit 181.50 Kč!
        {
          Id: 611,
          DocumentNumber: "DD-611",
          DateOfIssue: "2026-05-02",
          DateOfTaxing: "2026-05-02",
          PartnerId: 10,
          ProformaInvoiceId: 610,
          Prices: { TotalWithoutVat: 100, TotalVat: 21, TotalWithVat: 121 },
          Items: [{ Name: "Záloha", VatRateType: 1, Prices: { TotalWithoutVat: 200, TotalVat: 42, TotalWithVat: 242 } }],
        },
      ],
      issuedInvoices: [
        {
          Id: 810,
          DocumentNumber: "FV-810",
          DateOfIssue: "2026-05-20",
          DateOfTaxing: "2026-05-20",
          DateOfMaturity: "2026-06-03",
          PartnerId: 10,
          ProformaInvoices: [610],
          Prices: { TotalWithoutVat: 100, TotalVat: 21, TotalWithVat: 121 },
          Items: [
            { Name: "Plnění", ItemType: 0, Amount: 1, Unit: "ks", PriceType: 1, VatRateType: 1, Prices: { UnitPrice: 300, TotalWithoutVat: 300, TotalVat: 63, TotalWithVat: 363 } },
            { Name: "Nadměrný odpočet", ItemType: 2, IsTaxMovement: true, VatRateType: 1, Prices: { TotalWithoutVat: -150, TotalVat: -31.5, TotalWithVat: -181.5 } },
          ],
        },
      ],
      creditNotes: [],
      salesOrders: [],
      salesReceipts: [],
      recurringInvoices: [],
      issuedPayments: [],
      receivedInvoices: [],
      receivedReceipts: [],
      bankStatements: [],
      cashRegisters: [{ Id: 1, Name: "Hlavní pokladna", CurrencyId: 1, InitialState: 0, IsDefault: true }],
      cashVouchers: [
        {
          Id: 910,
          CashRegisterId: 1,
          DocumentNumber: "PPD-910-MIX",
          MovementType: 1,
          CurrencyId: 1,
          DateOfTransaction: "2026-05-15",
          Description: "Smíšený doklad 0% + 21%",
          Prices: { TotalWithoutVat: 200, TotalVat: 21, TotalWithVat: 221 },
          Items: [
            { Name: "Osvobozeno", VatRateType: 2, Prices: { TotalWithoutVat: 100, TotalVat: 0, TotalWithVat: 100 } },
            { Name: "Zdaněno 21%", VatRateType: 1, Prices: { TotalWithoutVat: 100, TotalVat: 21, TotalWithVat: 121 } },
          ],
        },
        {
          Id: 911,
          CashRegisterId: 1,
          DocumentNumber: "PPD-911-DISC",
          MovementType: 1,
          CurrencyId: 1,
          DateOfTransaction: "2026-05-15",
          Description: "Doklad se zápornou slevou",
          Prices: { TotalWithoutVat: 80, TotalVat: 21, TotalWithVat: 101 },
          Items: [
            { Name: "Zboží 21%", VatRateType: 1, Prices: { TotalWithoutVat: 100, TotalVat: 21, TotalWithVat: 121 } },
            { Name: "Sleva", VatRateType: 2, Prices: { TotalWithoutVat: -20, TotalVat: 0, TotalWithVat: -20 } },
          ],
        },
      ],
      warnings: [],
    });

    const fv810 = bundle.invoices.find((i) => i.externalId === "invoice:810")!;
    expect(fv810.advanceDeductions![0].sourceTaxDocumentExternalId).toBeNull();

    const mixVch = bundle.cashVouchers[0];
    expect(mixVch.amountMinor).toBe(22_100);
    expect(mixVch.subtotalMinor).toBe(20_000);
    expect(mixVch.vatMinor).toBe(2_100);
    expect(mixVch.vatRate).toBe(21);
    expect(mixVch.items).toHaveLength(2);
    expect(mixVch.items![0].vatRate).toBe(0);
    expect(mixVch.items![1].vatRate).toBe(21);

    const discVch = bundle.cashVouchers[1];
    expect(discVch.amountMinor).toBe(10_100);
    expect(discVch.items![1].subtotalMinor).toBe(-2_000);
    expect(discVch.items![1].totalMinor).toBe(-2_000);
  });
});
