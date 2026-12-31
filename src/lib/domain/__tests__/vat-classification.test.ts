import { describe, expect, it } from "vitest";
import {
  buildIsdocXml,
  buildPohodaXml,
  buildVatLinesCsv,
  findUnmappedPohodaLines,
  type ExportableInvoice,
  type ExportablePurchase,
} from "../exports";
import { allocateProportionally } from "../money";
import {
  DEFAULT_POHODA_VAT_IDS,
  defaultPurchaseVatClassification,
  defaultSalesVatClassification,
  manualSalesVatClassification,
  MAX_POHODA_IDS_LENGTH,
  parsePohodaVatMap,
  pohodaVatClassFor,
  PURCHASE_VAT_CLASSIFICATIONS,
  SALES_VAT_CLASSIFICATIONS,
  validateVatClassification,
  vatClassificationWarnings,
} from "../vat-classification";

describe("číselník členění DPH", () => {
  it("má 14 kódů pro prodej a 17 pro nákup", () => {
    expect(SALES_VAT_CLASSIFICATIONS.map((c) => c.code)).toEqual([
      "0U", "01-02", "01-02c", "01-02p", "20", "21", "22", "23", "24", "25", "26", "26z", "31", "50",
    ]);
    expect(PURCHASE_VAT_CLASSIFICATIONS.map((c) => c.code)).toEqual([
      "0P", "03-04", "05-06", "07-08", "09", "10-11", "12-13", "30", "32",
      "40-41", "40-41k", "40-41m", "40-41mk", "42", "42k", "42m", "42mk",
    ]);
  });

  it("odmítne neznámý kód i kód opačného směru", () => {
    expect(validateVatClassification("sale", null)).toBeNull();
    expect(validateVatClassification("sale", "01-02")).toBeNull();
    expect(validateVatClassification("sale", "40-41")).toMatch(/pro prodej/);
    expect(validateVatClassification("purchase", "01-02")).toMatch(/pro nákup/);
    expect(validateVatClassification("purchase", "99")).toMatch(/Neplatné/);
  });
});

describe("výchozí členění", () => {
  const sale = (vatRegime: string, vatRate = 0, taxCategory = "standard", vatStatus = "vat_payer") =>
    defaultSalesVatClassification({ vatStatus, vatRegime, vatRate, taxCategory } as never);
  const purchase = (vatRegime: string, vatRate = 21, extra: Record<string, unknown> = {}) =>
    defaultPurchaseVatClassification({ vatStatus: "vat_payer", vatRegime, vatRate, ...extra } as never);

  it("prodej podle režimu a důvodu nulové sazby", () => {
    expect(sale("domestic", 21)).toBe("01-02");
    expect(sale("domestic", 12)).toBe("01-02");
    expect(sale("domestic_rc_92a")).toBe("25");
    expect(sale("eu_service_rc")).toBe("21");
    expect(sale("eu_goods_exempt")).toBe("20");
    expect(sale("export_goods_exempt")).toBe("22");
    expect(sale("exempt_without_credit")).toBe("50");
    expect(sale("domestic", 0, "exempt_without_credit")).toBe("50");
    expect(sale("domestic", 0, "out_of_scope")).toBe("0U");
  });

  it("nejasné případy nechá neurčené", () => {
    expect(sale("domestic", 0)).toBeNull();
    expect(sale("domestic", 0, "exempt_books_71i")).toBeNull();
    expect(sale("third_country_service")).toBeNull();
    expect(purchase("third_country_service")).toBeNull();
    expect(purchase("domestic", 0)).toBeNull();
    expect(purchase("domestic", 21, { supplierDic: "DE123456789" })).toBeNull();
    expect(purchase("domestic_rc_92a", 21, { supplierCountry: "DE" })).toBeNull();
    // Bez země i DIČ (nebo s neznámou zemí) není jisté, že jde o českého plátce.
    expect(purchase("domestic", 21)).toBeNull();
    expect(purchase("domestic_rc_92a", 0, { supplierCountry: "", supplierDic: "" })).toBeNull();
    expect(purchase("domestic", 21, { supplierCountry: "Atlantida" })).toBeNull();
    expect(purchase("domestic", 21, { supplierCountry: "Česká republika" })).toBe("40-41");
  });

  it("nákup podle režimu", () => {
    expect(purchase("domestic", 21, { supplierDic: "CZ27082440" })).toBe("40-41");
    expect(purchase("domestic_rc_92a", 0, { supplierCountry: "CZ" })).toBe("10-11");
    expect(purchase("eu_service_rc", 0, { supplierCountry: "IE" })).toBe("05-06");
    expect(purchase("eu_goods_exempt", 0, { supplierCountry: "DE" })).toBe("03-04");
  });

  it("neplátce nemá nikdy nic, identifikovaná osoba jen přeshraniční plnění", () => {
    for (const regime of ["domestic", "eu_service_rc", "domestic_rc_92a", "non_vat"]) {
      expect(sale(regime, 21, "standard", "non_vat_payer")).toBeNull();
      expect(purchase(regime, 21, { vatStatus: "non_vat_payer" })).toBeNull();
    }
    expect(sale("eu_service_rc", 0, "standard", "identified_person")).toBe("21");
    expect(sale("domestic", 21, "standard", "identified_person")).toBeNull();
    expect(purchase("eu_service_rc", 0, { vatStatus: "identified_person", supplierCountry: "IE" })).toBe("05-06");
  });

  it("do kopie se přenáší jen ruční volba", () => {
    const ctx = { vatStatus: "vat_payer", vatRegime: "domestic", vatRate: 21, taxCategory: "standard" } as const;
    expect(manualSalesVatClassification("01-02", ctx)).toBeNull();
    expect(manualSalesVatClassification("01-02p", ctx)).toBe("01-02p");
  });

  it("upozorní na chybějící a neobvyklý kód, u neplátce mlčí", () => {
    const items = [{ description: "A", vatClassification: null }, { description: "B", vatClassification: "22" }];
    const warnings = vatClassificationWarnings("sale", "vat_payer", "domestic", items);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("„A“");
    expect(warnings[1]).toContain("„B“");
    expect(vatClassificationWarnings("sale", "non_vat_payer", "domestic", items)).toEqual([]);
  });
});

describe("zkratky POHODY", () => {
  it("firemní zkratka má přednost, neznámé kódy a prázdné hodnoty se zahodí", () => {
    const map = parsePohodaVatMap(JSON.stringify({ "01-02": " UDA5 ", "99": "X", "20": "", "21": 5 }));
    expect(map).toEqual({ "01-02": "UDA5" });
    expect(pohodaVatClassFor("01-02", map)).toEqual({ ids: "UDA5" });
    expect(pohodaVatClassFor("01-02")).toEqual({ ids: "UD", classificationVATType: "inland" });
    expect(pohodaVatClassFor("0U")).toEqual({ ids: "UN", classificationVATType: "nonSubsume" });
    expect(pohodaVatClassFor("26z")).toBeNull();
    expect(parsePohodaVatMap("{vadný json")).toEqual({});
  });

  it("výchozí zkratky patří existujícím kódům a vejdou se do pole", () => {
    const codes = [...SALES_VAT_CLASSIFICATIONS, ...PURCHASE_VAT_CLASSIFICATIONS].map((c) => c.code);
    for (const [code, ids] of Object.entries(DEFAULT_POHODA_VAT_IDS)) {
      expect(codes).toContain(code);
      expect(ids.length).toBeLessThanOrEqual(MAX_POHODA_IDS_LENGTH);
    }
  });
});

const party = { name: "Test s.r.o.", ico: "08765430", dic: "CZ08765430", street: "U 1", city: "Praha", zip: "11000", vatPayer: true, vatStatus: "vat_payer" };
const saleDoc = (items: Array<{ code?: string | null; description?: string }>, extra: Record<string, unknown> = {}) =>
  ({
    id: "inv", docType: "invoice", number: "2026-0001", status: "issued", issueDate: "2026-06-01", duzp: "2026-06-01", dueDate: "2026-06-15",
    paymentMethod: "bank_transfer", variableSymbol: "20260001", constantSymbol: "0308", currency: "CZK", vatMode: "standard", vatRegime: "domestic",
    priceType: "without_vat", discountPercent: 0, roundToWhole: false, noteBefore: "", noteAfter: "",
    subtotalMinor: 10000 * items.length, vatTotalMinor: 2100 * items.length, totalMinor: 12100 * items.length, paidMinor: 0,
    supplier: party, customer: { ...party, name: "Odběratel" }, bank: { accountNumber: "1", bankCode: "0100", iban: "", swift: "" },
    items: items.map((it, i) => ({
      description: it.description ?? `Položka ${i + 1}`, quantityMilli: 1000, unit: "ks", unitPriceMinor: 10000, priceType: "without_vat",
      vatRate: 21, taxCategory: "standard", vatClassification: it.code ?? null, subtotalMinor: 10000, vatMinor: 2100, totalMinor: 12100,
    })),
    ...extra,
  }) as unknown as ExportableInvoice;
const purchaseDoc = (items: Array<{ code?: string | null; price?: number; rate?: number }>, extra: Record<string, unknown> = {}) => {
  const rows = items.map((it, i) => ({
    description: `Nákup ${i + 1}`, quantityMilli: 1000, unit: "ks", unitPriceMinor: it.price ?? 10000, vatRate: it.rate ?? 21,
    ...(it.code !== undefined ? { vatClassification: it.code } : {}),
  }));
  const base = rows.reduce((s, r) => s + r.unitPriceMinor, 0);
  const vat = rows.reduce((s, r) => s + Math.round((r.unitPriceMinor * r.vatRate) / 100), 0);
  return {
    id: "pur", docType: "received_invoice", number: "FP-1", externalNumber: "EXT-1", status: "active", description: "Nákup",
    receivedDate: "2026-06-01", issueDate: "2026-06-01", duzp: "2026-06-01", dueDate: "2026-06-15", variableSymbol: "1", paymentMethod: "bank_transfer",
    currency: "CZK", exchangeRate: "1", exchangeRateAmount: 1, vatMode: "standard", vatRegime: "domestic",
    subtotalMinor: base, vatTotalMinor: vat, totalMinor: base + vat, subtotalCzkMinor: base, vatTotalCzkMinor: vat, totalCzkMinor: base + vat,
    paidMinor: 0, itemsJson: JSON.stringify(rows), supplier: { ...party, name: "Dodavatel" }, note: "", ...extra,
  } as unknown as ExportablePurchase;
};
const count = (xml: string, part: string) => xml.split(part).length - 1;
const header = (xml: string) => xml.slice(xml.indexOf("<inv:invoiceHeader>"), xml.indexOf("</inv:invoiceHeader>"));
const detail = (xml: string) => xml.slice(xml.indexOf("<inv:invoiceDetail>"), xml.indexOf("</inv:invoiceDetail>"));

describe("POHODA XML", () => {
  it("doklad bez členění se exportuje stejně jako doklad s výchozím kódem", () => {
    expect(buildPohodaXml("08765430", [saleDoc([{}, {}])])).toBe(buildPohodaXml("08765430", [saleDoc([{ code: "01-02" }, { code: "01-02" }])]));
  });

  it("jednotné členění je na hlavičce, odchylka na řádku", () => {
    const vatMap = { "01-02p": "UDpouz" };
    const uniform = buildPohodaXml("08765430", [saleDoc([{ code: "01-02p" }, { code: "01-02p" }])], { vatMap });
    expect(header(uniform)).toContain("<typ:ids>UDpouz</typ:ids>");
    expect(detail(uniform)).not.toContain("UDpouz");
    const mixed = buildPohodaXml("08765430", [saleDoc([{ code: "01-02" }, { code: "01-02p" }])], { vatMap });
    expect(header(mixed)).toContain("<typ:ids>UD</typ:ids>");
    expect(count(detail(mixed), "<typ:ids>UDpouz</typ:ids>")).toBe(1);
  });

  it("nákup bez členění je beze změny, jednotný kód jde na hlavičku", () => {
    const old = buildPohodaXml("08765430", [], { purchases: [purchaseDoc([{}])] });
    expect(old).not.toContain("classificationVAT");
    const coded = buildPohodaXml("08765430", [], { purchases: [purchaseDoc([{ code: "40-41" }])] });
    expect(header(coded)).toContain("<typ:ids>PD</typ:ids>");
    expect(coded).not.toContain("<inv:invoiceDetail>");
  });

  it("smíšené členění nákupu rozdělí sazbu a zachová součty na haléř", () => {
    const purchase = purchaseDoc([{ code: "40-41", price: 3333 }, { code: "40-41k", price: 3333 }, { code: "40-41k", price: 3335 }, { code: "40-41", price: 1001, rate: 12 }]);
    const xml = detail(buildPohodaXml("08765430", [], { purchases: [purchase], vatMap: { "40-41k": "PKrac" } }));
    const sum = (tag: string) => [...xml.matchAll(new RegExp(`<typ:${tag}>(-?[\\d.]+)</typ:${tag}>`, "g"))].reduce((s, m) => s + Math.round(Number(m[1]) * 100), 0);
    expect(count(xml, "<inv:invoiceItem>")).toBe(3);
    expect(count(xml, "<typ:ids>PKrac</typ:ids>")).toBe(1);
    expect(sum("price")).toBe(purchase.subtotalMinor);
    expect(sum("priceVAT")).toBe(purchase.vatTotalMinor);
  });

  // Základ a daň každého řádku XML podle zkratky členění (řádek bez zkratky ji dědí z hlavičky).
  const groups = (purchase: ExportablePurchase, currency = "homeCurrency") => {
    const xml = detail(buildPohodaXml("08765430", [], { purchases: [purchase], vatMap: { "40-41": "PPlny", "40-41k": "PKrac" } }));
    return Object.fromEntries(
      xml.split("<inv:invoiceItem>").slice(1).map((row) => {
        expect(row).toContain(`<inv:${currency}>`);
        const value = (tag: string) => row.match(new RegExp(`<typ:${tag}>(-?[\\d.]+)<`))![1];
        return [row.match(/<typ:ids>(P\w+)</)?.[1] ?? "?", [value("price"), value("priceVAT")]];
      }),
    );
  };
  const rows = (items: Array<Record<string, unknown>>) =>
    JSON.stringify(items.map((it) => ({ description: "Nákup", quantityMilli: 1000, unit: "ks", vatRate: 21, ...it })));
  const totals = (base: number, vat: number) => ({
    subtotalMinor: base, vatTotalMinor: vat, totalMinor: base + vat,
    subtotalCzkMinor: base, vatTotalCzkMinor: vat, totalCzkMinor: base + vat,
  });

  it("skupiny s cenou bez DPH a s DPH mají každá svůj skutečný základ a daň", () => {
    const itemsJson = rows([
      { unitPriceMinor: 10000, priceType: "without_vat", vatClassification: "40-41" },
      { unitPriceMinor: 12100, priceType: "with_vat", vatClassification: "40-41k" },
    ]);
    expect(groups(purchaseDoc([], { itemsJson, ...totals(20000, 4200) }))).toEqual({
      PPlny: ["100.00", "21.00"],
      PKrac: ["100.00", "21.00"],
    });
    // Starší dobropis: záporná hlavička, kladné položky.
    expect(groups(purchaseDoc([], { itemsJson, ...totals(-20000, -4200) }))).toEqual({
      PPlny: ["-100.00", "-21.00"],
      PKrac: ["-100.00", "-21.00"],
    });
  });

  it("uložené částky položek se nepřepočítávají ani u cizí měny", () => {
    const itemsJson = rows([
      { unitPriceMinor: 10000, subtotalMinor: 10000, vatMinor: 2099, vatClassification: "40-41" },
      { unitPriceMinor: 5000, subtotalMinor: 4500, vatMinor: 945, vatClassification: "40-41k" },
    ]);
    expect(groups(purchaseDoc([], { itemsJson, ...totals(14500, 3044) }))).toEqual({
      PPlny: ["100.00", "20.99"],
      PKrac: ["45.00", "9.45"],
    });
    const eur = purchaseDoc([], {
      itemsJson, ...totals(14500, 3044), currency: "EUR", exchangeRate: "24.415", exchangeRateSource: "manual",
      subtotalCzkMinor: 354018, vatTotalCzkMinor: 74319, totalCzkMinor: 428337,
    });
    expect(groups(eur, "foreignCurrency")).toEqual({ PPlny: ["100.00", "20.99"], PKrac: ["45.00", "9.45"] });
  });

  it("sleva jako záporná položka zůstane ve své skupině", () => {
    const itemsJson = rows([
      { unitPriceMinor: 10000, vatClassification: "40-41" },
      { unitPriceMinor: -9900, vatClassification: "40-41k" },
    ]);
    expect(groups(purchaseDoc([], { itemsJson, ...totals(100, 21) }))).toEqual({
      PPlny: ["100.00", "21.00"],
      PKrac: ["-99.00", "-20.79"],
    });
  });

  it("najde kódy bez zkratky, stornované nákupy vynechá", () => {
    const sales = [saleDoc([{ code: "26z" }, { code: "26z" }, { code: "01-02" }])];
    const bought = [purchaseDoc([{ code: "42k" }]), purchaseDoc([{ code: "42m" }], { status: "cancelled" })];
    expect(findUnmappedPohodaLines(sales, bought, {})).toEqual([{ number: "2026-0001", code: "26z" }, { number: "FP-1", code: "42k" }]);
    expect(findUnmappedPohodaLines(sales, bought, { "26z": "A", "42k": "B" })).toEqual([]);
  });
});

describe("ostatní exporty", () => {
  it("řádkové CSV obsahuje prodej i nákup a chrání před vzorci", () => {
    const csv = buildVatLinesCsv([saleDoc([{ code: "01-02", description: "=SUM(A1)" }, {}])], [purchaseDoc([{ code: "40-41k" }])], {});
    const lines = csv.trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain("01-02");
    expect(lines[1]).toContain("UD");
    expect(lines[1]).not.toMatch(/;"?=SUM/);
    expect(lines[3]).toContain("nákup");
    expect(lines[3]).toContain("40-41k");
    expect(lines[3]).toContain("100,00");
    expect(lines[3]).toContain("21,00");
  });

  it("řádkové CSV zachová uloženou daň importovaného nákupu", () => {
    const itemsJson = JSON.stringify([
      { description: "Import", quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 21, subtotalMinor: 10000, vatMinor: 2099 },
      { description: "Ručně", quantityMilli: 1000, unitPriceMinor: 12100, priceType: "with_vat", vatRate: 21 },
    ]);
    const [, first, second] = buildVatLinesCsv([], [purchaseDoc([], { itemsJson })], {}).trim().split("\n");
    expect(first).toContain(";100,00;20,99;");
    expect(second).toContain(";100,00;21,00;");
  });

  it("ISDOC se členěním nemění", () => {
    // UUID dokladu je odvozené od dokladu, výstup je proto porovnatelný.
    const clean = (xml: string) => xml.replace(/<UUID>.*?<\/UUID>/g, "");
    expect(clean(buildIsdocXml(saleDoc([{ code: "01-02p" }])))).toBe(clean(buildIsdocXml(saleDoc([{}]))));
  });
});

describe("rozdělení platby podle vah", () => {
  it("podíly nejsou záporné a dají přesně celek", () => {
    expect(allocateProportionally(10002, [1, 1, 1, 1])).toEqual([2501, 2500, 2501, 2500]);
    for (const [total, weights] of [[1, [5, 5, 5, 5, 5]], [3, Array(50).fill(121)], [0, [1, 2]], [100, [0, 7, 0]]] as Array<[number, number[]]>) {
      const shares = allocateProportionally(total, weights);
      expect(shares.reduce((s, v) => s + v, 0)).toBe(total);
      expect(Math.min(...shares)).toBeGreaterThanOrEqual(0);
    }
  });
});
