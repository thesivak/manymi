import { describe, it, expect } from "vitest";
import { calculateInvoiceTotals } from "../money";
import {
  buildInvoicesCsv,
  buildIsdocXml,
  buildPohodaXml,
  type ExportableInvoice,
} from "../exports";
import { extractDocumentMetadata, parseBankCsvStatement } from "../bank-and-inbox";

const SAMPLE_INVOICE: ExportableInvoice = {
  id: "11111111-2222-3333-4444-555555555555",
  number: "2026-0042",
  docType: "invoice",
  status: "issued",
  issueDate: "2026-11-24",
  duzp: "2026-11-24",
  dueDate: "2026-12-08",
  variableSymbol: "20260042",
  constantSymbol: "0308",
  currency: "CZK",
  vatMode: "standard",
  roundToWhole: false,
  discountPercent: 0,
  subtotalMinor: 100000,
  vatTotalMinor: 21000,
  totalMinor: 121000,
  paidMinor: 0,
  supplier: {
    name: "Studio Lípa s.r.o.",
    ico: "08765430",
    dic: "CZ08765430",
    street: "Vodičkova 710/31",
    city: "Praha 1",
    zip: "110 00",
  },
  customer: {
    name: "Alza.cz a.s.",
    ico: "27082440",
    dic: "CZ27082440",
    street: "Jankovcova 1522/53",
    city: "Praha 7",
    zip: "170 00",
  },
  bank: {
    accountNumber: "19-2000145399/0800",
    iban: "CZ6508000000192000145399",
    swift: "GIBACZPX",
  },
  items: [
    {
      description: "Vývoj fakturačního modulu",
      quantityMilli: 1000,
      unit: "ks",
      unitPriceMinor: 100000,
      vatRate: 21,
      subtotalMinor: 100000,
      vatMinor: 21000,
      totalMinor: 121000,
    },
  ],
};

describe("parita výpočtů s iDoklad (cena S DPH, odpočet zálohy)", () => {
  it("správně počítá základ a DPH u položky zadané S DPH (§ 37 ZDPH)", () => {
    const totals = calculateInvoiceTotals({
      vatMode: "standard",
      roundToWhole: false,
      priceType: "with_vat",
      items: [{ quantityMilli: 1000, unitPriceMinor: 121000, vatRate: 21 }],
    });
    expect(totals.subtotalMinor).toBe(100000);
    expect(totals.vatTotalMinor).toBe(21000);
    expect(totals.totalMinor).toBe(121000);
  });

  it("odečte uhrazenou zálohu na konečné vyúčtovací faktuře", () => {
    const totals = calculateInvoiceTotals({
      vatMode: "standard",
      roundToWhole: false,
      proformaDeductionMinor: 50000,
      items: [{ quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 21 }],
    });
    expect(totals.subtotalMinor).toBe(100000);
    expect(totals.vatTotalMinor).toBe(21000);
    expect(totals.totalMinor).toBe(71000);
  });
});

describe("účetní exporty (ISDOC 6.0.2, Pohoda XML, CSV)", () => {
  it("generuje validní ISDOC 6.0.2 XML a vytěží jej zpět v Inboxu", () => {
    const xml = buildIsdocXml(SAMPLE_INVOICE);
    expect(xml).toContain('xmlns="http://isdoc.cz/namespace/2013" version="6.0.2"');
    expect(xml).toContain("<ID>2026-0042</ID>");
    expect(xml).toContain("<PayableAmount>1210.00</PayableAmount>");

    const extracted = extractDocumentMetadata("faktura-2026-0042.isdoc", xml);
    expect(extracted.externalNumber).toBe("2026-0042");
    expect(extracted.variableSymbol).toBe("20260042");
    expect(extracted.supplierIco).toBe("08765430");
    expect(extracted.supplierName).toBe("Studio Lípa s.r.o.");
    expect(extracted.totalMinor).toBe(121000);
  });

  it("přenese cizí měnu a reálný kurz ČNB do ISDOC 6.0.2 XML", () => {
    const eurXml = buildIsdocXml({
      ...SAMPLE_INVOICE,
      currency: "EUR",
      exchangeRateMilli: 24455,
    });
    expect(eurXml).toContain("<LocalCurrencyCode>CZK</LocalCurrencyCode>");
    expect(eurXml).toContain("<ForeignCurrencyCode>EUR</ForeignCurrencyCode>");
    expect(eurXml).toContain("<CurrRate>24.455</CurrRate>");
  });

  it("generuje Pohoda XML a CSV se středníkem a BOM", () => {
    const pohoda = buildPohodaXml("08765430", [SAMPLE_INVOICE]);
    expect(pohoda).toContain("stormware.cz/schema/version_2/data.xsd");
    expect(pohoda).toContain("<typ:numberRequested>2026-0042</typ:numberRequested>");

    const csv = buildInvoicesCsv([SAMPLE_INVOICE]);
    expect(csv.startsWith("\uFEFFČíslo;Typ;")).toBe(true);
    expect(csv).toContain("2026-0042;invoice;issued;standard;Alza.cz a.s.");
  });
});

describe("bankovní CSV import", () => {
  it("parsuje příchozí a odchozí platby s VS a českým datem", () => {
    const csv = [
      "Datum;Částka;Měna;VS;Protiúčet;Název protiúčtu;Poznámka",
      "24. 11. 2026;36300,00;CZK;20260017;123456/0800;Alza.cz a.s.;Úhrada faktury",
      "2026-11-23;-4500,50;CZK;998877;987654/2010;Hosting s.r.o.;Server",
    ].join("\n");
    const rows = parseBankCsvStatement(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      bookedAt: "2026-11-24",
      direction: "credit",
      amountMinor: 3630000,
      variableSymbol: "20260017",
    });
    expect(rows[1]).toMatchObject({
      bookedAt: "2026-11-23",
      direction: "debit",
      amountMinor: 450050,
      variableSymbol: "998877",
    });
  });
});

describe("exporty berou uložené částky dokladu (council review)", () => {
  it("ISDOC zachová odpočet zálohy a zaokrouhlení z vystaveného dokladu", () => {
    const xml = buildIsdocXml({
      ...SAMPLE_INVOICE,
      proformaDeductionMinor: 40000,
      roundingMinor: 0,
      totalMinor: SAMPLE_INVOICE.subtotalMinor + SAMPLE_INVOICE.vatTotalMinor - 40000,
    });
    expect(xml).toContain("<PaidDepositsAmount>400.00</PaidDepositsAmount>");
    expect(xml).toContain(`<PayableAmount>${((SAMPLE_INVOICE.subtotalMinor + SAMPLE_INVOICE.vatTotalMinor - 40000) / 100).toFixed(2)}</PayableAmount>`);
  });

  it("Pohoda rozepíše DPH podle sazeb a cizí měnu přepočte do Kč", () => {
    const items = [
      { ...SAMPLE_INVOICE.items[0], quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 21, subtotalMinor: 10000, vatMinor: 2100, totalMinor: 12100 },
      { ...SAMPLE_INVOICE.items[0], quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 12, subtotalMinor: 10000, vatMinor: 1200, totalMinor: 11200 },
    ];
    const czk = buildPohodaXml("08765430", [{ ...SAMPLE_INVOICE, discountPercent: 0, vatMode: "standard", items }]);
    expect(czk).toContain("<typ:priceHigh>100.00</typ:priceHigh>");
    expect(czk).toContain("<typ:priceLow>100.00</typ:priceLow>");
    expect(czk).toContain("<typ:priceLowVAT>12.00</typ:priceLowVAT>");

    const eur = buildPohodaXml("08765430", [{ ...SAMPLE_INVOICE, discountPercent: 0, vatMode: "standard", items, currency: "EUR", exchangeRateMilli: 25000 }]);
    expect(eur).toContain("<typ:priceHigh>2500.00</typ:priceHigh>");
    expect(eur).toContain("<typ:ids>EUR</typ:ids>");
    expect(eur).toContain("<inv:foreignCurrency>");
  });

  it("CSV neutralizuje vzorce v textu, záporné částky ponechá", () => {
    const csv = buildInvoicesCsv([
      { ...SAMPLE_INVOICE, customer: { ...SAMPLE_INVOICE.customer, name: "=HYPERLINK(\"http://x\")" }, paidMinor: -500 },
    ]);
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain(";-5,00");
  });
});

describe("zaokrouhlení DPH (council review)", () => {
  it("cena s DPH 100 Kč dá na faktuře přesně 100 Kč", async () => {
    const { calculateInvoiceTotals } = await import("@/lib/domain/money");
    const t = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 21, priceType: "with_vat" }],
      vatMode: "standard",
      roundToWhole: false,
    });
    expect(t.totalMinor).toBe(10000);
    expect(t.vatTotalMinor + t.subtotalMinor).toBe(10000);
  });

  it("dobropis je přesný opak faktury (symetrické zaokrouhlení)", async () => {
    const { calculateInvoiceTotals } = await import("@/lib/domain/money");
    const invoice = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: 1250, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
    });
    const credit = calculateInvoiceTotals({
      items: [{ quantityMilli: 1000, unitPriceMinor: -1250, vatRate: 21 }],
      vatMode: "standard",
      roundToWhole: false,
    });
    expect(credit.vatTotalMinor).toBe(-invoice.vatTotalMinor);
    expect(credit.totalMinor).toBe(-invoice.totalMinor);
  });
});

describe("council kolo 2", () => {
  it("zaokrouhlení na celé koruny je symetrické", async () => {
    const { calculateInvoiceTotals } = await import("@/lib/domain/money");
    const a = calculateInvoiceTotals({ items: [{ quantityMilli: 1000, unitPriceMinor: 10050, vatRate: 0 }], vatMode: "non_vat", roundToWhole: true });
    const b = calculateInvoiceTotals({ items: [{ quantityMilli: 1000, unitPriceMinor: -10050, vatRate: 0 }], vatMode: "non_vat", roundToWhole: true });
    expect(b.totalMinor).toBe(-a.totalMinor);
  });

  it("ISDOC rozpis DPH počítá po slevě stejně jako hlavička", () => {
    const xml = buildIsdocXml({
      ...SAMPLE_INVOICE,
      discountPercent: 10,
      vatMode: "standard",
      subtotalMinor: 9000,
      vatTotalMinor: 1890,
      totalMinor: 10890,
      items: [{ ...SAMPLE_INVOICE.items[0], quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 21 }],
    });
    expect(xml).toContain("<TaxableAmount>90.00</TaxableAmount>");
  });
});

describe("council kolo 4", () => {
  it("rozpis DPH nativní faktury sedí s řádky i hlavičkou u haléřových položek", async () => {
    const { calculateInvoiceTotals, buildVatBreakdownSnapshot } = await import("@/lib/domain/money");
    const lineItems = [0, 1].map(() => ({ quantityMilli: 1000, unitPriceMinor: 3, vatRate: 21 }));
    const t = calculateInvoiceTotals({ items: lineItems, vatMode: "standard", roundToWhole: false });
    const items = t.items.map((row, i) => ({
      ...SAMPLE_INVOICE.items[0],
      ...lineItems[i],
      subtotalMinor: row.subtotalMinor,
      vatMinor: row.vatMinor,
      totalMinor: row.totalMinor,
    }));
    const snap = buildVatBreakdownSnapshot(t, {
      currency: "CZK",
      exchangeRate: "1",
      exchangeRateAmount: 1,
      exchangeRateDate: null,
    });
    const xml = buildIsdocXml({
      ...SAMPLE_INVOICE,
      discountPercent: 0,
      vatMode: "standard",
      items,
      subtotalMinor: t.subtotalMinor,
      vatTotalMinor: t.vatTotalMinor,
      totalMinor: t.totalMinor,
      vatBreakdownJson: JSON.stringify(snap),
    });
    const sub = [...xml.matchAll(/<TaxSubTotal>[\s\S]*?<TaxAmount>([\d.]+)<\/TaxAmount>/g)].map((m) => m[1]);
    // Každý řádek 0,03 × 21 % = 0,01 → součet řádků = 0,02, hlavička i TaxSubTotal = 0,02 (100% shoda)
    expect(t.vatTotalMinor).toBe(2);
    expect(sub).toEqual(["0.02"]);
    expect(xml).toContain("<TaxAmount>0.02</TaxAmount>");
  });
});

describe("council kolo 4 — Claude A", () => {
  it("2 × 101,50 Kč při 21 %: součet řádků, rozpis DPH i hlavička v ISDOC sedí (42,64 Kč)", async () => {
    const { calculateInvoiceTotals, buildVatBreakdownSnapshot } = await import("@/lib/domain/money");
    const lineItems = [0, 1].map(() => ({ quantityMilli: 1000, unitPriceMinor: 10150, vatRate: 21 }));
    const t = calculateInvoiceTotals({ items: lineItems, vatMode: "standard", roundToWhole: false });
    expect(t.vatTotalMinor).toBe(4264);
    const items = t.items.map((row, i) => ({ ...SAMPLE_INVOICE.items[0], ...lineItems[i], subtotalMinor: row.subtotalMinor, vatMinor: row.vatMinor, totalMinor: row.totalMinor }));
    const xml = buildIsdocXml({
      ...SAMPLE_INVOICE,
      discountPercent: 0,
      vatMode: "standard",
      items,
      subtotalMinor: t.subtotalMinor,
      vatTotalMinor: t.vatTotalMinor,
      totalMinor: t.totalMinor,
      vatBreakdownJson: JSON.stringify(
        buildVatBreakdownSnapshot(t, {
          currency: "CZK",
          exchangeRate: "1",
          exchangeRateAmount: 1,
          exchangeRateDate: null,
        }),
      ),
    });
    const sub = [...xml.matchAll(/<TaxSubTotal>[\s\S]*?<TaxAmount>([\d.]+)<\/TaxAmount>/g)].map((m) => m[1]);
    expect(sub).toEqual(["42.64"]);
  });
});
