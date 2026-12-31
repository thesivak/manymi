import { afterAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { contacts, invoices, type Company } from "@/db/schema";
import { PATCH as PATCH_CONTACT } from "@/app/api/contacts/[id]/route";
import { POST } from "@/app/api/invoices/route";
import { PATCH } from "@/app/api/invoices/[id]/route";
import { POST as ACTION } from "@/app/api/invoices/[id]/actions/route";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import {
  addContact, importInvoice, invoiceRow, itemRows, mcp, mcpError, newCompany, nextNumber, OWNER, removeCompanies, storedPdf, YEAR,
} from "@/__tests__/helpers/review-fixtures";
import { todayIso } from "@/lib/domain/czech";
import { localizeRegistryNote, resolveDocumentLanguage } from "@/lib/domain/document-language";
import { calculateInvoiceTotals, type VatMode } from "@/lib/domain/money";
import { storedAmountsBreakdown } from "@/lib/domain/stored-amounts";

/** Jazyk dokladu a regresní testy ke čtvrtému kolu review PR #44. */

vi.mock("@/lib/domain/cnb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domain/cnb")>()),
  resolveCnbQuoteForDate: async (currency: string, date: string) => ({ currency, amount: 1, rate: "24.490", rateNumeric: 24.49, perUnit: 24.49, publishedDate: date, listNumber: "1" }),
}));
const auth = vi.hoisted(() => ({ company: null as unknown }));
vi.mock("@/lib/auth", () => ({ getAuthContext: async () => ({ ...OWNER, activeCompany: auth.company }) }));

const request = (method: string, body: unknown) => new Request("http://localhost/api", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const call = async (res: Promise<Response>) => { const r = await res; return { status: r.status, body: await r.json() }; };
const create = (company: Company, body: Record<string, unknown>) => { auth.company = company; return call(POST(request("POST", body))); };
const patch = (company: Company, id: string, body: Record<string, unknown>) => { auth.company = company; return call(PATCH(request("PATCH", body), params(id))); };
const action = (company: Company, id: string, body: Record<string, unknown>) => { auth.company = company; return call(ACTION(request("POST", body), params(id))); };

const DAY = `${YEAR}-06-15`;
const CUSTOMER = { name: "Odběratel", street: "Ulice 1", city: "Praha" };
const MCP_CUSTOMER = { customerName: "Odběratel", customerStreet: "Ulice 1", customerCity: "Praha" };
const doc = (extra: Record<string, unknown> = {}) => ({
  action: "draft", customer: CUSTOMER, issueDate: DAY, duzp: DAY, dueDate: DAY, saveContact: false,
  items: [{ description: "Work", quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 0 }], ...extra,
});
const ONE = [{ description: "Consulting", quantity: 1, unit: "hour", unitPrice: 1234.5, vatRate: 21 }];

/** Česká slova z popisků, zákonných textů a systémových vět; v anglickém PDF nesmí být žádné. */
const CZECH = /Faktura|Nabídka|Záloh|Dobropis|Daňový|DODAVATEL|ODBĚRATEL|IČO|DIČ|Datum|Splatnost|Forma úhrady|Bankovní|Číslo účtu|symbol[^s]*ní|Položka|Množství|Cena|DPH|Celkem|Sazba|Základ|Kurz|Rekapitulace|Zaokrouhlení|Zbývá|Uhrazeno|Strana|KONCEPT|Vystaveno|Přenesení|Daň odvede|Osvobozeno|Neplátce|Zapsán|Děkujeme|Česká|Belgie|Německo|Vyúčtování|Přijatá|Odpočet|Důvod|Původní|QR Platba| Kč|(?<!\d)§ \d+[a-z]? (?:odst|ZDPH)/u;
const expectEnglish = (text: string) => expect(CZECH.exec(text)?.[0] ?? null, text).toBeNull();

describe("sdílená pravidla (bez DB)", () => {
  it("jazyk: doklad > odběratel > čeština", () => {
    expect(resolveDocumentLanguage({ explicit: "cs", contactDefault: "en" })).toEqual({ language: "cs", source: "explicit" });
    expect(resolveDocumentLanguage({ contactDefault: "en" })).toEqual({ language: "en", source: "contact" });
    expect(resolveDocumentLanguage({ contactDefault: null })).toEqual({ language: "cs", source: "default" });
    expect(resolveDocumentLanguage({ explicit: "de", contactDefault: "" })).toEqual({ language: "cs", source: "default" });
  });

  it("zápis v rejstříku se překládá jen v ustáleném znění", () => {
    expect(localizeRegistryNote("Zapsána v OR u Městského soudu v Praze, oddíl C, vložka 123456", "en")).toBe("Registered in the Commercial Register kept by the Municipal Court in Prague, Section C, Insert 123456");
    expect(localizeRegistryNote("Fyzická osoba zapsaná v živnostenském rejstříku", "en")).toMatch(/Trade Licensing Register/);
    expect(localizeRegistryNote("Vlastní text firmy", "en")).toBe("Vlastní text firmy");
    expect(localizeRegistryNote("Zapsána v OR u Městského soudu v Praze, oddíl C, vložka 1", "cs")).toMatch(/^Zapsána/);
  });

  describe("rozpis DPH z uložených částek", () => {
    type Line = [rate: number, price: number, base: number, vat: number];
    const run = (lines: Line[], stored: [number, number, number], vatMode: VatMode = "standard") => {
      const totals = calculateInvoiceTotals({ items: lines.map(([vatRate, unitPriceMinor]) => ({ quantityMilli: 1000, unitPriceMinor, vatRate, priceType: "without_vat" as const })), vatMode, roundToWhole: false });
      return storedAmountsBreakdown({
        totals, vatMode, currency: "CZK", rateNumeric: 1, rateAmount: 1,
        stored: { subtotalMinor: stored[0], vatTotalMinor: stored[1], roundingMinor: 0, totalMinor: stored[2] },
        lines: lines.map(([vatRate, , subtotalMinor, vatMinor]) => ({ vatRate, subtotalMinor, vatMinor, totalMinor: subtotalMinor + vatMinor })),
      })!;
    };
    const rates = (r: ReturnType<typeof run>) => r.breakdown?.vatBreakdown.map((b) => [b.rate, b.baseMinor, b.vatMinor]).sort((a, b) => b[0]! - a[0]!) ?? null;

    it("chybějící řádek jednoznačné sazby se doplní, uložené částky druhé sazby zůstanou", () => {
      expect(rates(run([[12, 90000, 90001, 10800], [21, 10000, 0, 0]], [100001, 12900, 112901]))).toEqual([[21, 10000, 2100], [12, 90001, 10800]]);
      // Rozdíl jednoho haléře patří jediné sazbě bez uložených částek.
      expect(rates(run([[12, 90000, 90000, 10800], [21, 10000, 0, 0]], [100000, 12901, 112901]))).toEqual([[21, 10000, 2101], [12, 90000, 10800]]);
    });

    it("DPH se nikdy nepřipíše sazbě 0 % a nejednoznačný rozdíl rozpis nemá", () => {
      expect(run([[12, 100000, 100000, 12000], [0, 100, 0, 0]], [100100, 12001, 112101]).breakdown).toBeNull();
      expect(run([[12, 50000, 0, 0], [21, 50000, 0, 0]], [100000, 16501, 116501]).breakdown).toBeNull();
      // Rozdíl, který sazbě neodpovídá, není zaokrouhlení.
      expect(run([[21, 100000, 0, 0]], [100000, 12000, 112000]).breakdown).toBeNull();
      // Samotná nulová sazba s daní v hlavičce.
      expect(run([[0, 100000, 0, 0]], [100000, 21000, 121000]).breakdown).toBeNull();
    });
  });
});

describe.skipIf(!localTestDbEnabled())("jazyk dokladu a čtvrté kolo review, proti izolovanému PostgreSQL", () => {
  afterAll(removeCompanies);

  const zapfloor = (company: Company, eur: string, extra = {}) =>
    addContact(company, { name: "Zapfloor NV", ico: "", dic: "BE0552588214", country: "Belgie", vatPayer: true, defaultCurrency: "EUR", defaultBankAccountId: eur, defaultLanguage: "en", ...extra });

  it("MCP: jazyk odběratele platí pro fakturu, zálohu i nabídku; výslovný má přednost", async () => {
    const { company, acc } = await newCompany();
    const contactId = await zapfloor(company, acc.eur);
    const plain = await addContact(company, { name: "Bez jazyka", ico: "27082440" });
    for (const docType of ["invoice", "proforma", "quote"]) {
      const made = await mcp(company, "create_invoice", { docType, contactId, vatRegime: "eu_service_rc", items: ONE });
      expect(made).toMatchObject({ language: "en", languageSource: "contact", currency: "EUR" });
      expect((await invoiceRow(made.id)).printLanguage).toBe("en");
      expect(await mcp(company, "get_invoice", { invoiceId: made.id })).toMatchObject({ language: "en" });
    }
    expect(await mcp(company, "create_invoice", { contactId, vatRegime: "eu_service_rc", language: "cs", items: ONE })).toMatchObject({ language: "cs", languageSource: "explicit" });
    expect(await mcp(company, "create_invoice", { contactId: plain, items: ONE })).toMatchObject({ language: "cs", languageSource: "default" });
    // Kontakt nalezený podle DIČ platí stejně jako contactId.
    expect(await mcp(company, "create_invoice", { customerName: "Zapfloor NV", customerDic: "BE0552588214", customerStreet: "Rue 1", customerCity: "Gent", customerCountry: "Belgie", vatRegime: "eu_service_rc", items: ONE })).toMatchObject({ language: "en", languageSource: "contact" });
    expect(await mcpError(company, "create_invoice", { contactId, language: "de", items: ONE })).toMatch(/cs|en/);
  });

  it("kontakt: jazyk jde nastavit, změnit i zrušit přes MCP a API", async () => {
    const { company } = await newCompany();
    const stored = async (id: string) => (await db.select().from(contacts).where(eq(contacts.id, id)))[0]!.defaultLanguage;
    await mcp(company, "create_contact", { name: "Zapfloor NV", dic: "BE0552588214", country: "Belgie", language: "en" });
    const [made] = await db.select().from(contacts).where(eq(contacts.companyId, company.id));
    expect(made!.defaultLanguage).toBe("en");
    await mcp(company, "update_contact", { contactId: made!.id, email: "ap@example.test" });
    expect(await stored(made!.id)).toBe("en");
    await mcp(company, "update_contact", { contactId: made!.id, language: null });
    expect(await stored(made!.id)).toBeNull();
    expect(await mcpError(company, "update_contact", { contactId: made!.id, language: "de" })).toMatch(/jazyk|language/i);
    auth.company = company;
    const res = await call(PATCH_CONTACT(request("PATCH", { name: "Zapfloor NV", defaultLanguage: "en" }), params(made!.id)));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stored(made!.id)).toBe("en");
    expect(JSON.stringify(await mcp(company, "list_contacts", {}))).toContain('"language":"en"');
  });

  it("API: bez jazyka platí odběratel, zastaralý automatický jazyk je 409, výslovný projde", async () => {
    const { company, acc } = await newCompany();
    const contactId = await zapfloor(company, acc.eur, { ico: "27082440", defaultCurrency: null, defaultBankAccountId: null });
    const body = doc({ contactId, customer: { ...CUSTOMER, name: "Zapfloor NV", ico: "27082440" } });
    const made = await create(company, body);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await invoiceRow(made.body.id)).printLanguage).toBe("en");
    expect((await create(company, { ...body, printLanguage: "cs", printLanguageSource: "auto" })).status).toBe(409);
    const explicit = await create(company, { ...body, printLanguage: "cs", printLanguageSource: "explicit" });
    expect(explicit.status).toBe(201);
    expect((await invoiceRow(explicit.body.id)).printLanguage).toBe("cs");
  });

  it("update_invoice_draft language nezmění částky, měnu, kurz, účet, VS ani položky", async () => {
    const { company, acc } = await newCompany();
    const contactId = await zapfloor(company, acc.eur, { defaultLanguage: null });
    const draft = await mcp(company, "create_invoice", { contactId, vatRegime: "eu_service_rc", items: [{ ...ONE[0], description: "Vývoj aplikace" }] });
    await mcp(company, "update_invoice_draft", { invoiceId: draft.id, variableSymbol: "4360" });
    const { company: other } = await newCompany();
    // Uložené částky zdroje, které se od výpočtu z položek liší (3 × 33,33).
    const imported = await importInvoice(other, {
      items: [{ description: "Práce", quantityMilli: 3000, unitPriceMinor: 3333, vatRate: 21, subtotalMinor: 10000, vatMinor: 2100, totalMinor: 12100 }],
      subtotalMinor: 10000, vatTotalMinor: 2100, totalMinor: 12100, variableSymbol: "123",
    });
    for (const [c, id] of [[company, draft.id], [other, imported.id]] as const) {
      const before = { row: await invoiceRow(id), items: await itemRows(id) };
      expect(before.row.printLanguage).toBe("cs");
      await mcp(c, "update_invoice_draft", { invoiceId: id, language: "en" });
      const after = { row: await invoiceRow(id), items: await itemRows(id) };
      expect(after.row.printLanguage).toBe("en");
      const changed = Object.keys(after.row).filter((k) => JSON.stringify(after.row[k as keyof typeof after.row]) !== JSON.stringify(before.row[k as keyof typeof before.row]));
      expect(changed.filter((k) => !["printLanguage", "updatedAt", "vatClause"].includes(k))).toEqual([]);
      expect(after.items).toEqual(before.items);
    }
    const text = await storedPdf(company, draft.id);
    expect(text).toContain("Vývoj aplikace");
    expect(text).toMatch(/reverse charge/i);
    expectEnglish(text);
  });

  it("anglické PDF: faktura, záloha, nabídka, dobropis a režimy DPH bez českých textů", async () => {
    const { company, acc } = await newCompany();
    const contactId = await zapfloor(company, acc.eur);
    const issue = (args: Record<string, unknown>) => mcp(company, "create_invoice", { action: "issue", contactId, items: ONE, duzp: DAY, ...args });
    const made = [
      await issue({ vatRegime: "eu_service_rc" }),
      await issue({ vatRegime: "eu_goods_exempt" }),
      await issue({ vatRegime: "domestic" }),
      await issue({ docType: "proforma", vatRegime: "eu_service_rc" }),
      await issue({ docType: "quote", vatRegime: "eu_service_rc" }),
    ];
    const credit = await action(company, made[2].id, { action: "credit_note", reason: "Returned goods" });
    expect(credit.status, JSON.stringify(credit.body)).toBe(201);
    const texts = [];
    for (const id of [...made.map((m) => m.id), credit.body.id]) texts.push(await storedPdf(company, id));
    texts.forEach(expectEnglish);
    expect(texts[0]).toMatch(/1,234\.50.EUR/);
    expect(texts[0]).toContain("Belgium");
    expect(texts[0]).toContain("SUPPLIER");
    expect(texts[2]).toContain("CNB exchange rate");
    expect(texts[5]).toMatch(/credit note/i);

    // Tentýž doklad v češtině zůstává beze změny znění.
    const czech = await storedPdf(company, (await mcp(company, "create_invoice", { ...MCP_CUSTOMER, items: ONE })).id);
    expect(czech).toMatch(/DODAVATEL.*Celkem k úhradě/);
  }, 60000);

  it("navazující doklady: jazyk odběratele, jinak zdroje; systémové texty v témže jazyce", async () => {
    const { company } = await newCompany();
    const contactId = await addContact(company, { name: "Zapfloor NV", ico: "27082440", defaultLanguage: "en" });
    const args = { action: "issue", contactId, items: ONE };
    const language = async (id: string) => (await invoiceRow(id)).printLanguage;

    const quote = await mcp(company, "create_invoice", { ...args, docType: "quote" });
    const converted = await action(company, quote.id, { action: "convert_to_invoice" });
    expect(converted.status, JSON.stringify(converted.body)).toBe(201);
    expect(await language(converted.body.id)).toBe("en");

    const proforma = await mcp(company, "create_invoice", { ...args, docType: "proforma" });
    await mcp(company, "record_payment", { invoiceId: proforma.id, amount: 500 });
    const existing = (await db.select().from(invoices).where(and(eq(invoices.companyId, company.id), eq(invoices.docType, "tax_document"))))[0];
    const taxId = existing?.id ?? (await action(company, proforma.id, { action: "tax_document" })).body.id;
    expect(await language(taxId)).toBe("en");
    expectEnglish(await storedPdf(company, taxId));
    const settlement = await action(company, proforma.id, { action: "convert_to_invoice" });
    expect(settlement.status, JSON.stringify(settlement.body)).toBe(201);
    expect(await language(settlement.body.id)).toBe("en");
    expectEnglish(await storedPdf(company, settlement.body.id));

    // Odběratel bez nastaveného jazyka: rozhoduje zdrojový doklad.
    const plain = await mcp(company, "create_invoice", { action: "issue", ...MCP_CUSTOMER, customerIco: "25063677", language: "en", items: ONE });
    for (const name of ["credit_note", "duplicate"]) {
      const next = await action(company, plain.id, { action: name, ...(name === "duplicate" ? {} : { reason: "Returned" }) });
      expect(next.status, JSON.stringify(next.body)).toBe(201);
      expect(await language(next.body.id)).toBe("en");
    }
  }, 60000);

  it("PDF importované faktury: DPH není u 0 %, neurčitelný rozpis nahradí upozornění", async () => {
    const line = (vatRate: number, unitPriceMinor: number, sums: [number, number] | null) => ({ description: `Položka ${vatRate}`, unitPriceMinor, vatRate, ...(sums ? { subtotalMinor: sums[0], vatMinor: sums[1], totalMinor: sums[0] + sums[1] } : {}) });
    const { company } = await newCompany();
    const bad = await importInvoice(company, {
      status: "issued", items: [line(12, 100000, [100000, 12000]), line(0, 99, null)], subtotalMinor: 100099, vatTotalMinor: 12001, totalMinor: 112100,
    });
    const text = await storedPdf(company, bad.id);
    expect(text).toContain("nelze z uložených částek dokladu spolehlivě určit");
    expect(text).not.toMatch(/\b0,01/);
    expect(text).toMatch(/1.121/);
    const { company: second } = await newCompany();
    const good = await importInvoice(second, {
      status: "issued", items: [line(12, 90000, [90000, 10800]), line(21, 10000, null)], subtotalMinor: 100000, vatTotalMinor: 12901, totalMinor: 112901,
    });
    const resolved = await storedPdf(second, good.id);
    expect(resolved).not.toContain("nelze z uložených částek");
    expect(resolved).toMatch(/21,01/);
    expect(resolved).toMatch(/108/);
  });

  it("vyúčtování: potvrzení se porovnává s konečnými částkami v transakci, zamítnutí nic nezapíše", async () => {
    const { company } = await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" });
    const makeProforma = () => mcp(company, "create_invoice", { docType: "proforma", action: "issue", ...MCP_CUSTOMER, items: [{ description: "Work", unitPrice: 1000 }] });
    const proforma = await makeProforma();
    // Odečítají se jen platby do DUZP, proto dnešní data.
    const today = { issueDate: todayIso(), duzp: todayIso(), dueDate: todayIso(), relatedDocumentId: proforma.id };
    const draft = await create(company, doc({ ...today, expectedAmounts: { subtotalMinor: 100000, vatTotalMinor: 0, roundingMinor: 0, totalMinor: 100000 } }));
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect((await invoiceRow(draft.body.id)).totalMinor).toBe(100000);
    await mcp(company, "record_payment", { invoiceId: proforma.id, amount: 200 });

    const before = await invoiceRow(draft.body.id);
    for (const confirm of [{}, { confirmRecalculatedTotalMinor: 100000 }, { confirmRecalculatedTotalMinor: 80000, confirmRecalculatedVatTotalMinor: 1 }]) {
      const res = await patch(company, draft.body.id, { action: "issue", ...confirm });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ code: "amounts_confirmation_required", amounts: { calculated: { totalMinor: 80000 } } });
      expect(await invoiceRow(draft.body.id)).toEqual(before);
      expect(await nextNumber(company)).toBe(2);
    }
    const amounts = (totalMinor: number) => ({ subtotalMinor: 100000, vatTotalMinor: 0, roundingMinor: 0, totalMinor });
    const second = await makeProforma();
    await mcp(company, "record_payment", { invoiceId: second.id, amount: 200 });
    const direct = await create(company, doc({ ...today, relatedDocumentId: second.id, action: "issue", expectedAmounts: amounts(100000) }));
    expect(direct).toMatchObject({ status: 409, body: { code: "amounts_confirmation_required", reason: "changed" } });
    expect(await nextNumber(company)).toBe(2);
    expect((await db.select().from(invoices).where(and(eq(invoices.companyId, company.id), eq(invoices.docType, "invoice"))))).toHaveLength(1);

    const ok = await patch(company, draft.body.id, { action: "issue", confirmRecalculatedTotalMinor: 80000, confirmRecalculatedVatTotalMinor: 0 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await invoiceRow(draft.body.id)).toMatchObject({ status: "issued", totalMinor: 80000, proformaDeductionMinor: 20000 });
    expect(await nextNumber(company)).toBe(3);
  });

  it("číselná řada: předvyplněné číslo ji posune, zpět nejde a vlastní číslo ji nemění", async () => {
    const { company } = await newCompany();
    const draftWith = async (number: string) => {
      const draft = await mcp(company, "create_invoice", { ...MCP_CUSTOMER, items: ONE });
      await db.update(invoices).set({ number }).where(eq(invoices.id, draft.id));
      return draft.id as string;
    };
    const issue = async (id: string) => {
      const res = await patch(company, id, { action: "issue", number: (await invoiceRow(id)).number });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return (await invoiceRow(id)).number;
    };
    // Koncept z doby před opravou: předvyplněné číslo už má uložené.
    expect(await issue(await draftWith(`${YEAR}-0002`))).toBe(`${YEAR}-0002`);
    expect(await nextNumber(company)).toBe(3);
    const next = await mcp(company, "create_invoice", { action: "issue", ...MCP_CUSTOMER, items: ONE });
    expect((await invoiceRow(next.id)).number).toBe(`${YEAR}-0003`);
    // Nižší nevyužité číslo čítač nevrátí.
    expect(await issue(await draftWith(`${YEAR}-0001`))).toBe(`${YEAR}-0001`);
    expect(await nextNumber(company)).toBe(4);
    expect(await issue(await draftWith("VLASTNI/77"))).toBe("VLASTNI/77");
    expect(await nextNumber(company)).toBe(4);
    // Řada, která zůstala pozadu za vystavenými čísly, je při dalším vystavení přeskočí.
    const ahead = await draftWith(`${YEAR}-0004`);
    const other = await mcp(company, "create_invoice", { action: "issue", ...MCP_CUSTOMER, items: ONE });
    expect((await invoiceRow(other.id)).number).toBe(`${YEAR}-0005`);
    expect(await issue(ahead)).toBe(`${YEAR}-0004`);
    expect(await nextNumber(company)).toBe(6);
  });

  it("souběžné vystavení dvou konceptů s předvyplněnými čísly posune řadu za vyšší", async () => {
    const { company } = await newCompany();
    const ids: string[] = [];
    for (const n of [2, 3]) {
      const draft = await mcp(company, "create_invoice", { ...MCP_CUSTOMER, items: ONE });
      await db.update(invoices).set({ number: `${YEAR}-000${n}` }).where(eq(invoices.id, draft.id));
      ids.push(draft.id);
    }
    const results = await Promise.all(ids.map((id) => patch(company, id, { action: "issue" })));
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await nextNumber(company)).toBe(4);
  });
});
