import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { companies, companyMemberships, invoices, payments } from "@/db/schema";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { executeImportBundle } from "../runner";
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

const unpaid = (id: number, extra: Record<string, unknown> = {}) =>
  invoice(id, { PaymentStatus: 0, Prices: { TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 1000 }, ...extra });

const pay = (id: number, invoiceId: number, amount: number, date?: string, extra: Record<string, unknown> = {}) => ({
  Id: id,
  DocumentType: 0,
  InvoiceId: invoiceId,
  InvoiceDocumentNumber: `FV-${invoiceId}`,
  ...(date === undefined ? {} : { DateOfPayment: date }),
  Prices: { PaymentAmount: amount },
  ...extra,
});

describe("iDoklad import — datum úhrady nikdy není datum importu", () => {
  it("idokladDateOrNull vrací jen skutečná data", () => {
    expect(idokladDateOrNull("2025-03-10T00:00:00")).toBe("2025-03-10");
    expect(idokladDateOrNull("0001-01-01T00:00:00")).toBeNull();
    expect(idokladDateOrNull("1753-01-01T00:00:00")).toBeNull();
    expect(idokladDateOrNull("1900-01-01")).toBeNull();
    expect(idokladDateOrNull("2025-02-30")).toBeNull();
    expect(idokladDateOrNull("31. 4. 2025")).toBeNull();
    expect(idokladDateOrNull("nesmysl")).toBeNull();
    expect(idokladDateOrNull(null)).toBeNull();
    expect(idokladDateOrNull("")).toBeNull();
  });

  it("datovaná platba se importuje se svým datem, platba bez data nevznikne s dneškem", () => {
    const bundle = mapIdokladApiDataToBundle(
      dump({
        issuedInvoices: [invoice(1, { DateOfPayment: "2025-03-10T00:00:00" }), invoice(2, { DateOfPayment: "0001-01-01T00:00:00" })],
        issuedPayments: [pay(11, 1, 1000, "2025-03-10T00:00:00"), pay(12, 2, 1000, "0001-01-01T00:00:00")],
      }),
    );
    expect(bundle.payments.map((p) => [p.externalId, p.paidAt])).toEqual([["payment:11", "2025-03-10"]]);
    expect(bundle.payments.some((p) => p.paidAt === today)).toBe(false);
    const byNumber = new Map(bundle.invoices.map((i) => [i.number, i]));
    expect(byNumber.get("FV-1")?.paidAt).toBe("2025-03-10");
    // TotalPaid už platbu obsahuje: částka se nezdvojí a zůstává dosavadní náhrada data (vystavení).
    expect(byNumber.get("FV-2")).toMatchObject({ paidMinor: 100000, paidAt: "2025-03-01" });
    expect(bundle.warnings.join("\n")).toMatch(/Platba #12 k dokladu FV-2 nemá v iDokladu platné datum úhrady: její částka se započítala/);
    // Jednotka položky z iDokladu se zachová (bod 3b).
    expect(byNumber.get("FV-1")?.items[0]?.unit).toBe("den");
  });

  it("částečná platba bez data se nezahodí, i když hlavička TotalPaid nemá", () => {
    const bundle = mapIdokladApiDataToBundle(
      dump({ issuedInvoices: [unpaid(3)], issuedPayments: [pay(31, 3, 400, "0001-01-01T00:00:00")] }),
    );
    expect(bundle.payments).toEqual([]);
    expect(bundle.invoices[0]).toMatchObject({ paidMinor: 40000, paidAt: null });
  });

  it("datovaná + nedatovaná platba: hlavička pokryje jen chybějící část, bez dvojího započtení", () => {
    const partial = mapIdokladApiDataToBundle(
      dump({
        issuedInvoices: [unpaid(4, { Prices: { TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 1000, TotalPaid: 300 } })],
        issuedPayments: [pay(41, 4, 300, "2025-03-05"), pay(42, 4, 200)],
      }),
    );
    expect(partial.payments.map((p) => p.externalId)).toEqual(["payment:41"]);
    expect(partial.invoices[0]?.paidMinor).toBe(50000);

    const covered = mapIdokladApiDataToBundle(
      dump({
        issuedInvoices: [unpaid(5, { Prices: { TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 1000, TotalPaid: 500 } })],
        issuedPayments: [pay(51, 5, 300, "2025-03-05"), pay(52, 5, 200)],
      }),
    );
    expect(covered.invoices[0]?.paidMinor).toBe(50000);
  });

  it("vratka (opačný směr) se odečte a platba v jiné měně se nepřičte", () => {
    const bundle = mapIdokladApiDataToBundle(
      dump({
        currencies: [{ Id: 1, Code: "CZK" }, { Id: 2, Code: "EUR" }],
        issuedInvoices: [unpaid(6)],
        issuedPayments: [
          pay(61, 6, 700),
          pay(62, 6, -100),
          pay(63, 6, 50, undefined, { CurrencyId: 2 }),
        ],
      }),
    );
    expect(bundle.invoices[0]?.paidMinor).toBe(60000);
    expect(bundle.warnings.join("\n")).toMatch(/Platba #63 .* je v jiné měně \(EUR\) než doklad \(CZK\)/);
  });

  it("nedatovaná vratka: datované úhrady nepřevýší doloženou uhrazenou částku", () => {
    const bundle = mapIdokladApiDataToBundle(
      dump({
        issuedInvoices: [unpaid(20, { Prices: { TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 1000, TotalPaid: 600 } })],
        issuedPayments: [pay(201, 20, 700, "2025-03-05"), pay(202, 20, -100)],
      }),
    );
    expect(bundle.payments).toEqual([]);
    expect(bundle.invoices[0]).toMatchObject({ paidMinor: 60000, paidAt: null });
    expect(bundle.warnings.join("\n")).toMatch(/Doklad FV-20: kvůli vratce bez data úhrady/);
  });

  it("0001-01-01 jako datum vystavení i úhrady: paidAt zůstane prázdné, nikdy dnešek", () => {
    const empty = { DateOfIssue: "0001-01-01T00:00:00", DateOfPayment: "0001-01-01T00:00:00" };
    const bundle = mapIdokladApiDataToBundle(
      dump({
        issuedInvoices: [invoice(21, empty)],
        receivedInvoices: [
          { Id: 22, DocumentNumber: "PF-22", PartnerId: 10, PaymentStatus: 1, Prices: { TotalWithoutVat: 100, TotalVat: 0, TotalWithVat: 100, TotalPaid: 100 }, ...empty },
        ],
      }),
    );
    expect(bundle.invoices[0]?.paidAt).toBeNull();
    expect(bundle.purchases[0]?.paidAt).toBeNull();
    // Kontrola: s platným datem vystavení se náhrada použije jako dosud.
    const ok = mapIdokladApiDataToBundle(
      dump({
        receivedInvoices: [
          { Id: 23, DocumentNumber: "PF-23", PartnerId: 10, PaymentStatus: 1, DateOfIssue: "2025-04-02", Prices: { TotalWithoutVat: 100, TotalVat: 0, TotalWithVat: 100, TotalPaid: 100 } },
        ],
      }),
    );
    expect(ok.purchases[0]?.paidAt).toBe("2025-04-02");
  });

  it("neplatné vyplněné datum úhrady dokladu nedá datum vystavení ani dnešek", () => {
    const bad = mapIdokladApiDataToBundle(dump({ issuedInvoices: [invoice(7, { DateOfPayment: "2025-02-30T00:00:00" })] }));
    expect(bad.invoices[0]?.paidAt).toBeNull();
    const missing = mapIdokladApiDataToBundle(dump({ issuedInvoices: [invoice(8, { DateOfPayment: "0001-01-01T00:00:00" })] }));
    expect(missing.invoices[0]?.paidAt).toBe("2025-03-01");
  });
});

describe.skipIf(!localTestDbEnabled())("iDoklad import platby bez data do izolovaného PostgreSQL", () => {
  it("částečná platba bez data se zapíše jako uhrazená část dokladu bez úhrady s dneškem", async () => {
    await ensureDatabaseReady();
    const now = new Date().toISOString();
    const companyId = `test-co-${crypto.randomUUID()}`;
    const userId = `test-user-${crypto.randomUUID()}`;
    try {
      await db.insert(companies).values({ id: companyId, name: "Import úhrad", vatPayer: false, createdAt: now, updatedAt: now });
      await db.insert(companyMemberships).values({ id: crypto.randomUUID(), companyId, userId, role: "owner", createdAt: now });
      const bundle = mapIdokladApiDataToBundle(
        dump({
          issuedInvoices: [
            unpaid(9),
            unpaid(10, { Prices: { TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 1000, TotalPaid: 600 } }),
            unpaid(11, { Prices: { TotalWithoutVat: 1000, TotalVat: 0, TotalWithVat: 1000, TotalPaid: 600 } }),
          ],
          issuedPayments: [
            pay(91, 9, 400, "0001-01-01T00:00:00"),
            pay(101, 10, 200, "2025-03-04"),
            pay(102, 10, 400),
            // Datovaná úhrada 700 a vratka 100 bez data: výsledek musí být 600, ne 700.
            pay(111, 11, 700, "2025-03-05"),
            pay(112, 11, -100),
          ],
        }),
      );
      const run = () =>
        executeImportBundle({
          bundle,
          userId,
          userEmail: "test@example.com",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
      await run();
      // Opakovaný import nesmí nic zdvojit.
      await run();

      const rows = await db.select().from(invoices).where(eq(invoices.companyId, companyId));
      const byNumber = new Map(rows.map((r) => [r.number, r]));
      const fv9 = byNumber.get("FV-9")!;
      expect(fv9).toMatchObject({ paidMinor: 40000, paidAt: null });
      expect(deriveInvoiceStatus(fv9, "2025-03-10").derived).toBe("partial");
      const fv10 = byNumber.get("FV-10")!;
      expect(fv10.paidMinor).toBe(60000);
      expect(fv10.paidAt?.slice(0, 10)).toBe("2025-03-04");

      const fv11 = byNumber.get("FV-11")!;
      expect(fv11).toMatchObject({ paidMinor: 60000, paidAt: null });
      expect(deriveInvoiceStatus(fv11, "2025-03-10")).toMatchObject({ derived: "partial", remainingMinor: 40000 });

      const pays = await db.select().from(payments).where(and(eq(payments.companyId, companyId)));
      expect(pays.map((p) => [p.amountMinor, p.paidAt.slice(0, 10)])).toEqual([[20000, "2025-03-04"]]);
      expect(pays.some((p) => p.paidAt.slice(0, 10) === today)).toBe(false);
    } finally {
      await db.delete(companies).where(eq(companies.id, companyId));
    }
  }, 30000);
});
