import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { companies, invoiceAdvanceDeductions, invoices, numberSequences, type Company } from "@/db/schema";
import { stubCnbFetch } from "@/__tests__/helpers/cnb-fixture";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { callMcpTool } from "@/lib/mcp/server";
import type { InvoicePdfData } from "../invoice-pdf";
import { buildStoredInvoicePdf, effectiveQuoteStatus } from "../invoice-pdf-loader";

// Zachytí přesně ta data, která loader předá generátoru (obsah PDF jako text číst nejde).
const captured = vi.hoisted(() => ({ last: null as InvoicePdfData | null }));
vi.mock("../invoice-pdf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../invoice-pdf")>();
  return {
    ...actual,
    generateInvoicePdfBuffer: async (data: InvoicePdfData) => {
      captured.last = data;
      return Buffer.from("%PDF-1.3 test");
    },
  };
});

describe("effectiveQuoteStatus — stejné pravidlo jako detail dokladu", () => {
  it("záloha je vyúčtovaná jen s vystaveným vyúčtováním, uložený příznak nerozhoduje", () => {
    expect(effectiveQuoteStatus({ docType: "proforma", quoteStatus: "converted" }, null)).toBe("open");
    expect(effectiveQuoteStatus({ docType: "proforma", quoteStatus: "open" }, { id: "x" })).toBe("converted");
    expect(effectiveQuoteStatus({ docType: "quote", quoteStatus: "accepted" }, null)).toBe("accepted");
    expect(effectiveQuoteStatus({ docType: "invoice", quoteStatus: "" }, null)).toBe("open");
  });
});

describe.skipIf(!localTestDbEnabled())("buildStoredInvoicePdf proti izolovanému PostgreSQL", () => {
  let company: Company;
  const companyId = `pdf-loader-${crypto.randomUUID()}`;

  beforeAll(async () => {
    stubCnbFetch();
    await ensureDatabaseReady();
    const now = new Date().toISOString();
    await db.insert(companies).values({
      id: companyId, name: "Loader s.r.o.", ico: "08765430", dic: "CZ08765430", street: "Karlínské náměstí 12",
      city: "Praha", zip: "186 00", registryNote: "Zapsána v OR u MS v Praze, oddíl C, vložka 123456",
      vatPayer: true, createdAt: now, updatedAt: now,
    });
    for (const docType of ["invoice", "proforma"]) {
      await db.insert(numberSequences).values({
        id: crypto.randomUUID(), companyId, docType, name: docType, prefix: docType === "invoice" ? "FV-" : "ZF-",
        year: 2026, nextNumber: 1, padding: 4, isDefault: true, createdAt: now,
      });
    }
    [company] = await db.select().from(companies).where(eq(companies.id, companyId)) as [Company];
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await db.delete(companies).where(eq(companies.id, companyId));
  });

  async function issue(args: Record<string, unknown>) {
    const res = await callMcpTool(company, "create_invoice", {
      action: "issue", customerName: "Odběratel s.r.o.", customerCity: "Praha", duzp: "2026-11-30",
      items: [{ description: "Služba", unitPrice: 1000 }], ...args,
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    return JSON.parse(res.content[0].text ?? "{}") as { id: string; number: string };
  }
  const row = async (id: string) =>
    (await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.id, id))))[0]!;
  const pdfData = async (id: string) => {
    captured.last = null;
    await buildStoredInvoicePdf(companyId, await row(id));
    return captured.last!;
  };
  const setRow = (id: string, values: Partial<typeof invoices.$inferInsert>) =>
    db.update(invoices).set(values).where(and(eq(invoices.companyId, companyId), eq(invoices.id, id)));

  it("záloha s uloženým converted, ale bez vystaveného vyúčtování se tiskne jako otevřená", async () => {
    const proforma = await issue({ docType: "proforma" });
    await setRow(proforma.id, { quoteStatus: "converted" });
    expect((await pdfData(proforma.id)).quoteStatus).toBe("open");
  });

  it("vystavené vyúčtování bez uloženého příznaku: záloha se tiskne jako vyúčtovaná", async () => {
    const proforma = await issue({ docType: "proforma" });
    const settlement = await issue({});
    await setRow(proforma.id, { quoteStatus: "open" });
    await setRow(settlement.id, { relatedDocumentId: proforma.id });
    expect((await pdfData(proforma.id)).quoteStatus).toBe("converted");
    // Koncept vyúčtování zálohu neuzavírá.
    await setRow(settlement.id, { status: "draft" });
    expect((await pdfData(proforma.id)).quoteStatus).toBe("open");
  });

  it("odpočet zálohy v EUR nese historický kurz daňového dokladu k platbě", async () => {
    const taxDoc = await issue({ currency: "EUR" });
    await setRow(taxDoc.id, { docType: "tax_document", exchangeRate: "24.100", exchangeRateAmount: 1, exchangeRateSource: "manual" });
    const final = await issue({ currency: "EUR", items: [{ description: "Dodávka", unitPrice: 2000 }] });
    await db.insert(invoiceAdvanceDeductions).values({
      id: crypto.randomUUID(), companyId, invoiceId: final.id, sourceTaxDocumentId: taxDoc.id, sourceNumber: taxDoc.number,
      taxRate: 21, baseMinor: 1000_00, vatMinor: 210_00, totalMinor: 1210_00, baseCzkMinor: 24100_00, vatCzkMinor: 5061_00,
      hasHistoricalCzk: true, sourceDate: "2026-11-20", wasTaxed: true, createdAt: new Date().toISOString(),
    });
    const data = await pdfData(final.id);
    expect(data.currency).toBe("EUR");
    expect(data.advanceDeductions).toHaveLength(1);
    expect(data.advanceDeductions![0]).toMatchObject({
      sourceNumber: taxDoc.number, totalMinor: 1210_00, historicalRate: 24.1, historicalRateAmount: 1, hasHistoricalCzk: true,
    });
    // Kurz konečné faktury je ČNB k DUZP (30. 11. 2026), ne kurz zálohy.
    expect(Number(String(data.exchangeRate).replace(",", "."))).toBeCloseTo(24.41, 3);
    expect(data.items[0]).toMatchObject({ description: "Dodávka", unit: "ks" });
  });
});
