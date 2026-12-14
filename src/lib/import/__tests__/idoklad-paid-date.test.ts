import { describe, expect, it } from "vitest";
import { idokladDateOrNull, mapIdokladApiDataToBundle, type RawIdokladApiDump } from "../idoklad-api";

const today = new Date().toISOString().slice(0, 10);

function dump(over: Partial<RawIdokladApiDump>): RawIdokladApiDump {
  return {
    agenda: { Name: "Test s.r.o.", IdentificationNumber: "12345678" },
    currencies: [{ Id: 1, Code: "CZK" }],
    banks: [],
    countries: [{ Id: 1, Name: "Česká republika", Code: "CZ" }],
    constantSymbols: [],
    paymentOptions: [],
    bankAccounts: [],
    numericSequences: [],
    contacts: [{ Id: 10, CompanyName: "Klient A" }],
    priceListItems: [],
    issuedInvoices: [],
    proformaInvoices: [],
    issuedTaxDocuments: [],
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
    ...over,
  };
}

const invoice = (id: number, extra: Record<string, unknown> = {}) => ({
  Id: id,
  DocumentNumber: `FV-${id}`,
  DateOfIssue: "2025-03-01",
  DateOfTaxing: "2025-03-01",
  DateOfMaturity: "2025-03-15",
  PartnerId: 10,
  PaymentStatus: 1,
  Prices: { TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 1000, TotalPaid: 1000 },
  Items: [
    { Name: "Práce", ItemType: 0, Amount: 2, Unit: "den", PriceType: 1, VatRateType: 2, Prices: { UnitPrice: 500, TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 1000 } },
  ],
  ...extra,
});

describe("iDoklad import — datum úhrady nikdy není datum importu", () => {
  it("idokladDateOrNull rozpozná prázdná data iDokladu", () => {
    expect(idokladDateOrNull("2025-03-10T00:00:00")).toBe("2025-03-10");
    expect(idokladDateOrNull("0001-01-01T00:00:00")).toBeNull();
    expect(idokladDateOrNull("1753-01-01T00:00:00")).toBeNull();
    expect(idokladDateOrNull("1900-01-01")).toBeNull();
    expect(idokladDateOrNull("nesmysl")).toBeNull();
    expect(idokladDateOrNull(null)).toBeNull();
    expect(idokladDateOrNull("")).toBeNull();
  });

  it("platba se skutečným datem se importuje s ním, platba bez data se přeskočí s varováním", () => {
    const bundle = mapIdokladApiDataToBundle(
      dump({
        issuedInvoices: [invoice(1, { DateOfPayment: "2025-03-10T00:00:00" }), invoice(2, { DateOfPayment: "0001-01-01T00:00:00" })],
        issuedPayments: [
          { Id: 11, DocumentType: 0, InvoiceId: 1, DateOfPayment: "2025-03-10T00:00:00", Prices: { PaymentAmount: 1000 } },
          { Id: 12, DocumentType: 0, InvoiceId: 2, DateOfPayment: "0001-01-01T00:00:00", InvoiceDocumentNumber: "FV-2", Prices: { PaymentAmount: 1000 } },
          { Id: 13, DocumentType: 0, InvoiceId: 2, Prices: { PaymentAmount: 1000 } },
        ],
      }),
    );
    expect(bundle.payments.map((p) => [p.externalId, p.paidAt])).toEqual([["payment:11", "2025-03-10"]]);
    expect(bundle.payments.some((p) => p.paidAt === today)).toBe(false);
    expect(bundle.warnings.join("\n")).toMatch(/Platba #12 k dokladu FV-2 nemá v iDokladu platné datum úhrady/);
    expect(bundle.warnings.join("\n")).toMatch(/Platba #13 nemá v iDokladu platné datum úhrady/);

    const byNumber = new Map(bundle.invoices.map((i) => [i.number, i]));
    expect(byNumber.get("FV-1")?.paidAt).toBe("2025-03-10");
    // Bez data úhrady v iDokladu zůstává dosavadní náhrada (datum vystavení), ne dnešek.
    expect(byNumber.get("FV-2")?.paidMinor).toBe(100000);
    expect(byNumber.get("FV-2")?.paidAt).toBe("2025-03-01");
    // Jednotka položky z iDokladu se zachová (bod 3b).
    expect(byNumber.get("FV-1")?.items[0]?.unit).toBe("den");
  });

  it("nečitelné datum úhrady na dokladu nespadne na dnešek", () => {
    const bundle = mapIdokladApiDataToBundle(dump({ issuedInvoices: [invoice(3, { DateOfPayment: "1900-01-01T00:00:00" })] }));
    expect(bundle.invoices[0]?.paidAt).toBe("2025-03-01");
  });
});
