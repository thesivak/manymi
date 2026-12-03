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
    });
    expect(parseIdokladNumberFormat("Z9RRRRCCCC", "proforma")).toEqual({
      prefix: "Z9",
      separator: "",
      padding: 4,
    });
    expect(parseIdokladNumberFormat("FV-RRRR-CCCC", "invoice")).toEqual({
      prefix: "FV-",
      separator: "-",
      padding: 4,
    });

    expect(formatInvoiceNumber("", 2026, 29, 4, "")).toBe("20260029");
    expect(formatInvoiceNumber("Z9", 2026, 3, 4, "")).toBe("Z920260003");
    expect(formatInvoiceNumber("", 2026, 29, 4)).toBe("2026-0029");
  });

  describe("iDoklad masky číselných řad", () => {
    type DocType = Parameters<typeof parseIdokladNumberFormat>[1];
    const render = (mask: string, docType: DocType, n: number) => {
      const p = parseIdokladNumberFormat(mask, docType);
      return formatInvoiceNumber(p.prefix, 2026, n, p.padding, p.separator);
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
      ["B{RRRR}{CCCC}", "tax_document", 3, "B20260003", "B", "", 4],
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
      expect(parsed).toEqual({ prefix, separator, padding });
      expect(parsed.warning).toBeUndefined();
      expect(render(mask, docType, n)).toBe(number);
    });

    it("prázdná maska použije výchozí prefix podle typu dokladu", () => {
      expect(parseIdokladNumberFormat("", "invoice")).toEqual({ prefix: "", separator: "", padding: 4 });
      expect(parseIdokladNumberFormat("  ", "proforma")).toEqual({ prefix: "Z", separator: "", padding: 4 });
    });

    // Masks Manymi cannot reproduce exactly: mapped as closely as possible, with a warning.
    const inexact: Array<[string, DocType, number, string, RegExp]> = [
      ["CN-{NNNN}", "quote", 29, "CN-20260029", /chybí rok/],
      ["PR{RR}{CCC}", "invoice", 1, "PR2026001", /dvoumístný rok/],
      ["Z9{RR}{CCCC}", "proforma", 1, "Z920260001", /dvoumístný rok/],
      ["Z9RRCCCC", "proforma", 1, "Z920260001", /dvoumístný rok/],
      ["{RRRR}{MM}{NNN}", "invoice", 29, "2026029", /měsíc/],
      // The literal "9" after the month is preserved (and so is in the variable symbol).
      ["{RRRR}-{MM}-9{CCCC}", "invoice", 29, "2026-90029", /měsíc/],
      ["{RRRR}-{MM}-{CCCC}", "invoice", 7, "2026-0007", /měsíc/],
      ["FV-RRRR-MM-CCCC", "invoice", 7, "FV-2026-0007", /měsíc/],
      ["RRRRMMCCCC", "invoice", 7, "20260007", /měsíc/],
      ["{CCCC}/{RRRR}", "invoice", 1, "20260001", /před rokem/],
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
});

describe("import runner — identita řady při opakovaném importu", () => {
  it("counter-only cestu použije jen při změněné identitě řady", async () => {
    const { sequenceIdentityMatches } = await import("../runner");
    const imported = { docType: "proforma", prefix: "F", year: 2026 };
    expect(sequenceIdentityMatches({ ...imported }, imported)).toBe(true);
    expect(sequenceIdentityMatches({ ...imported, prefix: "FF" }, imported)).toBe(false);
    expect(sequenceIdentityMatches({ ...imported, year: 2027 }, imported)).toBe(false);
    expect(sequenceIdentityMatches({ ...imported, docType: "invoice" }, imported)).toBe(false);
  });
});
