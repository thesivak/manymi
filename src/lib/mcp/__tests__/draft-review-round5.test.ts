import crypto from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { documentAuditEvents, invoiceAdvanceDeductions, invoices, numberSequences, type Company } from "@/db/schema";
import { POST } from "@/app/api/invoices/route";
import { PATCH } from "@/app/api/invoices/[id]/route";
import { POST as ACTION } from "@/app/api/invoices/[id]/actions/route";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import {
  addContact, importInvoice, invoiceRow, itemRows, mcp, mcpError, newCompany, nextNumber, OWNER, removeCompanies, storedPdf, YEAR,
} from "@/__tests__/helpers/review-fixtures";
import { todayIso } from "@/lib/domain/czech";
import { documentSettlementNote, incomingSettlementNote, settlementNote, splitSettlementNote } from "@/lib/domain/document-language";
import { loadSettlementNote } from "@/lib/domain/settlement-note";
import { suggestSequenceNumber, type SequenceOption } from "@/lib/domain/sequence-format";

/** Regresní testy k pátému kolu review PR #44. */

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
const plain = (text: string) => text.replace(/\s/g, " ");

const CUSTOMER = { customerName: "Odběratel", customerStreet: "Ulice 1", customerCity: "Praha" };
const NEXT = YEAR + 1;
const NEXT_DAY = `${NEXT}-01-02`;

describe("sdílená pravidla (bez DB)", () => {
  const deductions = [{ wasTaxed: true, sourceNumber: "DD(P)-1", totalMinor: 20000 }, { wasTaxed: false, sourceNumber: "", totalMinor: 10000 }];
  const base = { proformaNumber: "Z(F) 1", currency: "CZK", deductions };

  it("věta o vyúčtování se skládá z odpočtu a jazyka, bez odpočtu není", () => {
    expect(plain(documentSettlementNote("en", { ...base, deductedMinor: 30000 }))).toBe("Final settlement of proforma invoice No. Z(F) 1 (advance payment deducted: 300 CZK, tax document No. DD(P)-1).");
    expect(documentSettlementNote("cs", { ...base, deductedMinor: 0 })).toBe("");
  });

  it("starší koncept: převezme se jen celý nezměněný text aplikace, cokoli jiného je text uživatele", () => {
    const sentence = settlementNote("cs", { ...base, deductedMinor: 30000, taxDocumentNumbers: ["DD(P)-1"] });
    const old = { ...base, settlementNote: null };
    expect(splitSettlementNote({ ...old, noteBefore: sentence })).toEqual({ managed: true, noteBefore: "" });
    for (const noteBefore of [`Dobrý den. ${sentence}`, sentence.replace("300", "200"), "", "Vlastní text"]) {
      expect(splitSettlementNote({ ...old, noteBefore })).toEqual({ managed: false, noteBefore });
    }
    // Doklad bez zálohy ani nový doklad text uživatele nikdy nemění.
    expect(splitSettlementNote({ ...old, proformaNumber: null, noteBefore: sentence })).toEqual({ managed: false, noteBefore: sentence });
    expect(splitSettlementNote({ ...base, settlementNote: "", noteBefore: sentence })).toEqual({ managed: true, noteBefore: sentence });
  });

  it("nabídka čísla pro rok, který řadu nemá, nevezme řadu jiného roku", () => {
    const s = (extra: Partial<SequenceOption>): SequenceOption => ({ id: "a", docType: "invoice", name: "F", prefix: "F", separator: "-", year: 2026, padding: 4, pattern: "yyyy-n", isDefault: true, nextFormatted: "F2026-0030", ...extra });
    expect(suggestSequenceNumber([s({})], "invoice", 2026)).toEqual({ sequenceId: "a", number: "F2026-0030" });
    expect(suggestSequenceNumber([s({})], "invoice", 2027)).toEqual({ sequenceId: "", number: "F2027-0001" });
    expect(suggestSequenceNumber([s({ pattern: "n", nextFormatted: "F0030" })], "invoice", 2027)).toEqual({ sequenceId: "", number: "F0030" });
  });
});

describe.skipIf(!localTestDbEnabled())("review PR #44, páté kolo, proti izolovanému PostgreSQL", () => {
  afterAll(removeCompanies);

  it.each([
    ["bez kurzu", { exchangeRate: "0", exchangeRateAmount: 1, exchangeRateMilli: 0, exchangeRateSource: "import", totalCzkMinor: 0 }],
    ["placeholder 1:1", { exchangeRate: "1", exchangeRateAmount: 1, exchangeRateMilli: 1000, exchangeRateSource: "import", totalCzkMinor: 12100 }],
    ["kurz jen v milli", { exchangeRate: "1", exchangeRateAmount: 1, exchangeRateMilli: 25000, exchangeRateSource: "import", totalCzkMinor: 302500 }],
  ])("MF2: jazyk importovaného konceptu v EUR (%s) nezmění kurz, částky ani položky", async (_label, fx) => {
    const { company } = await newCompany();
    const inv = await importInvoice(company, {
      currency: "EUR", subtotalMinor: 10000, vatTotalMinor: 2100, totalMinor: 12100,
      items: [
        { description: "Práce A", unitPriceMinor: 5000, vatRate: 21, subtotalMinor: 5000, vatMinor: 1049, totalMinor: 6049 },
        { description: "Práce B", unitPriceMinor: 5000, vatRate: 21, subtotalMinor: 5000, vatMinor: 1051, totalMinor: 6051 },
      ],
    });
    await db.update(invoices).set({ ...fx, exchangeRateDate: null }).where(eq(invoices.id, inv.id));
    const before = await invoiceRow(inv.id);
    const items = await itemRows(inv.id);
    await mcp(company, "update_invoice_draft", { invoiceId: inv.id, language: "en" });
    const after = await invoiceRow(inv.id);
    expect(after.printLanguage).toBe("en");
    expect(after.updatedAt).not.toBe(before.updatedAt);
    expect({ ...after, printLanguage: before.printLanguage, updatedAt: before.updatedAt, vatClause: before.vatClause }).toEqual(before);
    expect(await itemRows(inv.id)).toEqual(items);
    const events = await db.select().from(documentAuditEvents).where(and(eq(documentAuditEvents.documentId, inv.id), eq(documentAuditEvents.action, "draft_updated")));
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]!.detailJson)).toContain("printLanguage");
    expect(JSON.stringify(events[0]!.detailJson)).not.toMatch(/exchangeRate|totalCzk/);

    // Změna výpočtu kurz doplní.
    const changed = await mcp(company, "update_invoice_draft", { invoiceId: inv.id, items: [{ index: 0, quantity: 2 }] });
    expect(changed.total).toBe(181.5);
    expect(Number(changed.exchangeRate)).toBe(fx.exchangeRateMilli === 25000 ? 25 : 24.49);
  }, 60000);

  it("MF2: vystavení konceptu bez kurzu kurz doplní", async () => {
    const { company } = await newCompany();
    const inv = await importInvoice(company, { currency: "EUR", subtotalMinor: 10000, vatTotalMinor: 2100, totalMinor: 12100, items: [{ description: "Práce", unitPriceMinor: 10000, vatRate: 21, subtotalMinor: 10000, vatMinor: 2100, totalMinor: 12100 }] });
    await db.update(invoices).set({ exchangeRate: "0", exchangeRateMilli: 0, totalCzkMinor: 0, exchangeRateSource: "cnb" }).where(eq(invoices.id, inv.id));
    await mcp(company, "update_invoice_draft", { invoiceId: inv.id, language: "en" });
    const res = await patch(company, inv.id, { action: "issue" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await invoiceRow(inv.id)).toMatchObject({ exchangeRate: "24.490", totalMinor: 12100, totalCzkMinor: 296329 });
  }, 60000);

  it("MF3: vyúčtování 1000, zaplaceno 200, angličtina, dalších 100 → 700 a text s 300 CZK", async () => {
    const { company } = await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" });
    const settle = async (paid: number) => {
      const proforma = await mcp(company, "create_invoice", { ...CUSTOMER, docType: "proforma", action: "issue", items: [{ description: "Work", unitPrice: 1000 }] });
      await mcp(company, "record_payment", { invoiceId: proforma.id, amount: paid });
      const draft = await action(company, proforma.id, { action: "convert_to_invoice" });
      expect(draft.status, JSON.stringify(draft.body)).toBe(201);
      return { proforma, id: draft.body.id as string };
    };
    const { proforma, id } = await settle(200);
    const system = async (invoiceId: string) => plain(await loadSettlementNote(db, await invoiceRow(invoiceId)));
    expect(await system(id)).toContain("(odpočet zálohy 200 Kč)");
    expect((await invoiceRow(id)).noteBefore).toBe("");
    await mcp(company, "update_invoice_draft", { invoiceId: id, language: "en", noteBefore: "Dear client," });
    expect(await system(id)).toBe(`Final settlement of proforma invoice No. ${proforma.number} (advance payment deducted: 200 CZK).`);
    await mcp(company, "record_payment", { invoiceId: proforma.id, amount: 100 });
    expect((await patch(company, id, { action: "issue" })).status).toBe(409);
    expect(await system(id)).toContain("200 CZK");
    const issued = await patch(company, id, { action: "issue", confirmRecalculatedTotalMinor: 70000, confirmRecalculatedVatTotalMinor: 0 });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(await invoiceRow(id)).toMatchObject({ status: "issued", totalMinor: 70000, proformaDeductionMinor: 30000, noteBefore: "Dear client," });
    expect(await system(id)).toBe(`Final settlement of proforma invoice No. ${proforma.number} (advance payment deducted: 300 CZK).`);
    const pdf = await storedPdf(company, id);
    expect(pdf).toMatch(/deducted: 300 CZK\)\. Dear client,/);
    expect(pdf).not.toMatch(/Vyúčtování|200 CZK/);

    // Starší koncept (text v poznámce): nezměněná věta se převezme, upravenou aplikace nechá být.
    for (const edited of [false, true]) {
      const other = await settle(200);
      const sentence = await loadSettlementNote(db, await invoiceRow(other.id));
      const text = edited ? `Dobrý den. ${sentence}` : sentence;
      await db.update(invoices).set({ settlementNote: null, noteBefore: text }).where(eq(invoices.id, other.id));
      await mcp(company, "update_invoice_draft", { invoiceId: other.id, language: "en" });
      expect((await patch(company, other.id, { action: "issue" })).status).toBe(200);
      const row = await invoiceRow(other.id);
      if (edited) expect(row).toMatchObject({ settlementNote: null, noteBefore: text });
      else {
        expect(row.noteBefore).toBe("");
        expect(await system(other.id)).toContain("advance payment deducted: 200 CZK");
      }
    }

    // Vystavený starší doklad se tiskne beze změny.
    const old = `Vyúčtování zálohové faktury č. ${proforma.number} (odpočet zálohy 300 Kč).`;
    await db.update(invoices).set({ settlementNote: null, noteBefore: old }).where(eq(invoices.id, id));
    expect(await storedPdf(company, id)).toContain(old);
  }, 60000);

  it("MF2 (6. kolo): závorky v čísle daňového dokladu, na PDF je jen konečný odpočet", async () => {
    const { company } = await newCompany();
    await db.insert(numberSequences).values({ id: crypto.randomUUID(), companyId: company.id, docType: "tax_document", name: "DDP", prefix: "DD(P)-", separator: "-", year: YEAR, nextNumber: 1, padding: 4, isDefault: true, createdAt: todayIso() });
    const proforma = await mcp(company, "create_invoice", { ...CUSTOMER, docType: "proforma", action: "issue", items: [{ description: "Work", unitPrice: 1000 }] });
    /** Úhrada zálohy s daňovým dokladem k platbě. */
    const payAndTax = async (amount: number) => {
      await mcp(company, "record_payment", { invoiceId: proforma.id, amount });
      const doc = await action(company, proforma.id, { action: "tax_document" });
      expect(doc.status, JSON.stringify(doc.body)).toBe(201);
      expect((await invoiceRow(doc.body.id)).number).toMatch(/^DD\(P\)-/);
    };
    await payAndTax(200);
    const draft = await action(company, proforma.id, { action: "convert_to_invoice" });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.id as string;
    expect(await loadSettlementNote(db, await invoiceRow(id))).toContain("DD(P)-");
    await mcp(company, "update_invoice_draft", { invoiceId: id, language: "en" });
    await payAndTax(100);
    const refused = await patch(company, id, { action: "issue" });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    const { calculated } = refused.body.amounts;
    const issued = await patch(company, id, { action: "issue", confirmRecalculatedTotalMinor: calculated.totalMinor, confirmRecalculatedVatTotalMinor: calculated.vatTotalMinor });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect((await invoiceRow(id)).totalMinor).toBe(91000);
    const pdf = await storedPdf(company, id);
    expect(pdf).toContain("advance payment deducted: 300 CZK");
    expect(pdf).not.toMatch(/Vyúčtování|deducted: 200/);
  }, 60000);

  it("MF2 (6. kolo): vlastní text podobný větě aplikace zůstane na faktuře i na vyúčtování", async () => {
    const { company } = await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" });
    const text = "Uhrazeno dle dohody. Vyúčtování zálohové faktury č. Z-123 (odpočet zálohy 500 Kč). Zbytek v hotovosti.";
    const plainInvoice = await mcp(company, "create_invoice", { ...CUSTOMER, items: [{ description: "Work", unitPrice: 100 }] });
    const proforma = await mcp(company, "create_invoice", { ...CUSTOMER, docType: "proforma", action: "issue", items: [{ description: "Work", unitPrice: 1000 }] });
    await mcp(company, "record_payment", { invoiceId: proforma.id, amount: 200 });
    const settlement = await action(company, proforma.id, { action: "convert_to_invoice" });
    for (const id of [plainInvoice.id, settlement.body.id]) {
      await mcp(company, "update_invoice_draft", { invoiceId: id, noteBefore: text });
      await mcp(company, "update_invoice_draft", { invoiceId: id, language: "en" });
      expect((await patch(company, id, { action: "issue" })).status).toBe(200);
      expect((await invoiceRow(id)).noteBefore).toBe(text);
    }
    expect((await invoiceRow(plainInvoice.id)).settlementNote).toBeNull();
  }, 60000);

  describe("MF2 (7. kolo): souběh starší a nové verze aplikace", () => {
    const day = todayIso();
    const paidProforma = async (company: Company) => {
      const proforma = await mcp(company, "create_invoice", { ...CUSTOMER, docType: "proforma", action: "issue", items: [{ description: "Work", unitPrice: 1000 }] });
      await mcp(company, "record_payment", { invoiceId: proforma.id, amount: 200 });
      return proforma as { id: string; number: string };
    };
    const sentence = (number: string, amount = 20000) => settlementNote("cs", { proformaNumber: number, currency: "CZK", deductedMinor: amount, taxDocumentNumbers: [] });
    const count = (pdf: string) => pdf.match(/Vyúčtování zálohové faktury č\./g)?.length ?? 0;

    it.each(["draft", "issue"])("POST vyúčtování ze starého editoru (%s) skončí výzvou k obnovení a nic nezaloží", async (kind) => {
      const { company } = await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" });
      const proforma = await paidProforma(company);
      await mcp(company, "record_payment", { invoiceId: proforma.id, amount: 100 });
      const body = {
        action: kind, customer: { name: "Odběratel", street: "Ulice 1", city: "Praha" }, issueDate: day, duzp: day, dueDate: day, saveContact: true,
        relatedDocumentId: proforma.id, noteBefore: sentence(proforma.number), items: [{ description: "Work", quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 0 }],
      };
      const res = await create(company, body);
      expect(res).toMatchObject({ status: 409, body: { error: expect.stringContaining("Obnovte stránku") } });
      expect(await db.select().from(invoices).where(and(eq(invoices.companyId, company.id), eq(invoices.docType, "invoice")))).toHaveLength(0);
      expect(await nextNumber(company)).toBe(2);
    }, 60000);

    it("koncept nové verze vystavený starou: PDF má jen konečný odpočet, i když sloupec drží starší větu", async () => {
      const { company } = await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" });
      const proforma = await paidProforma(company);
      const { body } = await action(company, proforma.id, { action: "convert_to_invoice" });
      const id = body.id as string;
      for (const stored of [(await invoiceRow(id)).settlementNote!, sentence(proforma.number)]) {
        // Stará verze při vystavení přepíše odpočty a částky, sloupec settlement_note nezná.
        await db.update(invoiceAdvanceDeductions).set({ baseMinor: 30000, totalMinor: 30000 }).where(eq(invoiceAdvanceDeductions.invoiceId, id));
        await db.update(invoices).set({ status: "issued", number: `${YEAR}-0002`, proformaDeductionMinor: 30000, totalMinor: 70000, settlementNote: stored }).where(eq(invoices.id, id));
        const pdf = await storedPdf(company, id);
        expect(pdf).toContain(plain(sentence(proforma.number, 30000)));
        expect(count(pdf)).toBe(1);
        expect(pdf).not.toMatch(/zálohy 200/);
      }
    }, 60000);

    it("uložení ze starého editoru větu nezdvojí, vlastní text za ní zůstane a po další platbě platí nová částka", async () => {
      const { company } = await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" });
      for (const legacy of [false, true]) {
        const proforma = await paidProforma(company);
        const { body } = await action(company, proforma.id, { action: "convert_to_invoice" });
        const id = body.id as string;
        const old = sentence(proforma.number);
        if (legacy) await db.update(invoices).set({ settlementNote: null, noteBefore: old }).where(eq(invoices.id, id));
        const saved = await patch(company, id, { action: "update", noteBefore: `${old}\nDěkujeme za platbu.` });
        expect(saved.status, JSON.stringify(saved.body)).toBe(200);
        expect((await invoiceRow(id)).noteBefore).toBe("Děkujeme za platbu.");
        expect((await patch(company, id, { action: "update", noteBefore: old })).status).toBe(200);
        expect((await invoiceRow(id)).noteBefore).toBe("");
        await mcp(company, "record_payment", { invoiceId: proforma.id, amount: 100 });
        const issued = await patch(company, id, { action: "issue", noteBefore: `${old}\nDěkujeme za platbu.`, confirmRecalculatedTotalMinor: 70000, confirmRecalculatedVatTotalMinor: 0 });
        expect(issued.status, JSON.stringify(issued.body)).toBe(200);
        const pdf = await storedPdf(company, id);
        expect(count(pdf)).toBe(1);
        expect(pdf).toContain(`${plain(sentence(proforma.number, 30000))} Děkujeme za platbu.`);
        expect(pdf).not.toMatch(/zálohy 200/);
      }
    }, 60000);

    it("větu staršího konceptu obalenou vlastním textem nechá celou uživateli a druhou nepřidá", async () => {
      const { company } = await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" });
      const proforma = await paidProforma(company);
      const { body } = await action(company, proforma.id, { action: "convert_to_invoice" });
      const old = sentence(proforma.number);
      await db.update(invoices).set({ settlementNote: null, noteBefore: old }).where(eq(invoices.id, body.id));
      const text = `Dobrý den.\n${old}`;
      expect((await patch(company, body.id, { action: "issue", noteBefore: text })).status).toBe(200);
      expect(await invoiceRow(body.id)).toMatchObject({ noteBefore: text, settlementNote: null });
      expect(count(await storedPdf(company, body.id))).toBe(1);
    }, 60000);

    it("z úvodního textu odebírá jen přesné znění na začátku", () => {
      const base = { proformaNumber: "Z-1", currency: "CZK", deductions: [{ wasTaxed: false, totalMinor: 20000 }] };
      const own = sentence("Z-1");
      expect(incomingSettlementNote(`${own} Text`, base)).toBe("Text");
      for (const text of [`Text ${own}`, sentence("Z-1", 50000), sentence("Z-2"), "", "Text"]) expect(incomingSettlementNote(text, base)).toBe(text);
    });
  });

  it("MF1 (7. kolo): MCP bere e-mail kontaktu jen pro stejný název a výslovně prázdný nechá prázdný", async () => {
    const { company } = await newCompany();
    const contactId = await addContact(company, { name: "Alfa", ico: "25063677", email: "alfa@example.test" });
    const beta = { customerName: "Beta s.r.o.", customerIco: "25063677" };
    const email = async (args: Record<string, unknown>) => {
      const res = await mcp(company, "create_invoice", { contactId, items: [{ description: "Work", unitPrice: 100 }], ...args });
      return { email: JSON.parse((await invoiceRow(res.id)).customerSnapshotJson).email, warned: res.warnings.some((w: string) => w.includes("e-mail nepřevzal")) };
    };
    expect(await email({})).toEqual({ email: "alfa@example.test", warned: false });
    expect(await email({ customerName: "ALFA" })).toEqual({ email: "alfa@example.test", warned: false });
    expect(await email({ customerEmail: "" })).toEqual({ email: "", warned: false });
    expect(await email({ ...beta, customerEmail: "" })).toEqual({ email: "", warned: false });
    expect(await email({ ...beta })).toEqual({ email: "", warned: true });
    expect(await email({ ...beta, customerEmail: "beta@example.test" })).toEqual({ email: "beta@example.test", warned: false });
  }, 60000);

  it("NB1, NB2: dobropis přebírá jazyk odběratele, jinak zdroje; přes MCP se zakládat nedá, jeho jazyk změnit ano", async () => {
    const { company } = await newCompany();
    const english = await addContact(company, { name: "English Ltd", dic: "NL123456789B01", country: "Nizozemsko", defaultLanguage: "en" });
    const plainContact = await addContact(company, { name: "Bez jazyka s.r.o.", ico: "27082440" });
    const credit = async (contactId: string, language: "cs" | "en") => {
      const src = await mcp(company, "create_invoice", { contactId, language, action: "issue", items: [{ description: "Work", unitPrice: 100 }] });
      const note = await action(company, src.id, { action: "credit_note", reason: "Oprava ceny" });
      expect(note.status, JSON.stringify(note.body)).toBe(201);
      return invoiceRow(note.body.id);
    };
    expect(await credit(english, "cs")).toMatchObject({ docType: "credit_note", printLanguage: "en" });
    expect((await credit(plainContact, "en")).printLanguage).toBe("en");
    const czech = await credit(plainContact, "cs");
    expect(czech.printLanguage).toBe("cs");
    expect(await mcpError(company, "create_invoice", { ...CUSTOMER, docType: "credit_note", items: [{ description: "Work", unitPrice: 100 }] })).toContain("Neplatný docType");
    if (czech.status === "draft") {
      await mcp(company, "update_invoice_draft", { invoiceId: czech.id, language: "en" });
      expect(await invoiceRow(czech.id)).toMatchObject({ printLanguage: "en", totalMinor: czech.totalMinor });
    }
  }, 60000);

  describe("NB3: číslo přes přelom roku", () => {
    /** Koncept s číslem uloženým z editoru. */
    const draftWithNumber = async (company: Company, sequenceId: string | null, number: string) => {
      const day = todayIso();
      const res = await create(company, {
        action: "draft", customer: { name: "Odběratel", street: "Ulice 1", city: "Praha" }, issueDate: day, duzp: day, dueDate: day, saveContact: false,
        items: [{ description: "Work", quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 21 }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await db.update(invoices).set({ number, sequenceId }).where(eq(invoices.id, res.body.id));
      return res.body.id as string;
    };
    const moved = { issueDate: NEXT_DAY, duzp: NEXT_DAY, dueDate: NEXT_DAY };
    const series = (company: Company) => db.select().from(numberSequences).where(and(eq(numberSequences.companyId, company.id), eq(numberSequences.docType, "invoice")));

    it("číslo řady loňského roku se odmítne s ID řady, bez něj i jako nově zadané", async () => {
      const { company, sequenceId } = await newCompany();
      const number = `${YEAR}-0002`;
      for (const seq of [sequenceId, null]) {
        const id = await draftWithNumber(company, seq, number);
        const res = await patch(company, id, { action: "issue", ...moved });
        expect(res.status).toBe(400);
        expect(res.body.error).toContain(`je pro rok ${YEAR}, ale datum vystavení je v roce ${NEXT}`);
        expect(await invoiceRow(id)).toMatchObject({ status: "draft", number });
        await db.delete(invoices).where(eq(invoices.id, id));
      }
      const id = await draftWithNumber(company, null, "KONCEPT-0A1B2C3D");
      expect((await patch(company, id, { action: "issue", ...moved, sequenceId: null, number })).status).toBe(400);
      expect(await nextNumber(company)).toBe(2);
      expect(await series(company)).toHaveLength(1);

      // Bez čísla se založí řada nového roku.
      const issued = await patch(company, id, { action: "issue", ...moved, sequenceId: null });
      expect(issued.status, JSON.stringify(issued.body)).toBe(200);
      expect((await invoiceRow(id)).number).toBe(`${NEXT}-0001`);
      expect(await nextNumber(company)).toBe(2);
    }, 60000);

    it("řada jiného typu dokladu se odmítne", async () => {
      const { company } = await newCompany();
      const id = crypto.randomUUID();
      await db.insert(numberSequences).values({ id, companyId: company.id, docType: "proforma", name: "Zálohy", prefix: "ZF", separator: "-", year: YEAR, nextNumber: 5, padding: 4, isDefault: true, createdAt: todayIso() });
      const draft = await draftWithNumber(company, id, `ZF${YEAR}-0005`);
      const res = await patch(company, draft, { action: "issue" });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("pro jiný typ dokladu");
      expect(await nextNumber(company, "proforma")).toBe(5);
    }, 60000);

    it("vlastní číslo mimo řady projde, čítač nemění a na loňskou řadu nezůstane navázané", async () => {
      const { company, sequenceId } = await newCompany();
      const id = await draftWithNumber(company, sequenceId, "VLASTNI/7");
      const res = await patch(company, id, { action: "issue", ...moved });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await invoiceRow(id)).toMatchObject({ status: "issued", number: "VLASTNI/7", sequenceId: null });
      expect(await nextNumber(company)).toBe(2);
    }, 60000);

    it("řada bez roku v čísle pokračuje v řadě založené pro nový rok", async () => {
      const { company, sequenceId } = await newCompany();
      await db.update(numberSequences).set({ prefix: "FV-", pattern: "n", nextNumber: 29 }).where(eq(numberSequences.id, sequenceId));
      const id = await draftWithNumber(company, sequenceId, "FV-0029");
      expect((await patch(company, id, { action: "issue", ...moved })).status).toBe(400);
      const res = await patch(company, id, { action: "issue", ...moved, sequenceId: null });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const created = (await series(company)).find((s) => s.year === NEXT)!;
      expect(created.nextNumber).toBe(30);
      expect(await invoiceRow(id)).toMatchObject({ number: "FV-0029", sequenceId: created.id });
    }, 60000);
  });
});
