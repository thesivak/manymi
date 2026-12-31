import { afterAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { contacts, invoices, type Company } from "@/db/schema";
import { POST } from "@/app/api/invoices/route";
import { PATCH } from "@/app/api/invoices/[id]/route";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { invoiceRow, itemRows, mcp, newCompany, nextNumber, OWNER, removeCompanies, YEAR } from "@/__tests__/helpers/review-fixtures";
import { todayIso } from "@/lib/domain/czech";
import { INVOICE_FORM_VERSION, isOutdatedInvoiceForm } from "@/lib/invoice-form-version";

/** Regresní testy k osmému kolu review PR #44: formulář staršího editoru a souběžné založení kontaktu. */

const auth = vi.hoisted(() => ({ company: null as unknown }));
vi.mock("@/lib/auth", () => ({ getAuthContext: async () => ({ ...OWNER, activeCompany: auth.company }) }));

const request = (method: string, body: unknown) => new Request("http://localhost/api", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const call = async (res: Promise<Response>) => { const r = await res; return { status: r.status, body: await r.json() }; };
const create = (company: Company, body: Record<string, unknown>) => { auth.company = company; return call(POST(request("POST", body))); };
const patch = (company: Company, id: string, body: Record<string, unknown>) => { auth.company = company; return call(PATCH(request("PATCH", body), { params: Promise.resolve({ id }) })); };

const BETA = "25063677";
const DAY = todayIso();
const OUTDATED = { status: 409, body: { code: "form_outdated", error: expect.stringContaining("Obnovte stránku") } };

/**
 * Skutečný požadavek editoru z `main` (025e8b3), zachycený po načtení Bety z ARES do konceptu Alfy; tady jen
 * s dnešními daty. Nový doklad posílá stejná pole. Editor `main` nemá verzi, revizi ani ochranu e-mailu.
 */
const mainEditorForm = {
  docType: "invoice", sequenceId: null, contactId: null, saveContact: true,
  customer: { name: "Beta s.r.o.", ico: BETA, dic: `CZ${BETA}`, vatPayer: true, street: "Betova 2", city: "Brno", zip: "602 00", country: "Česká republika", email: "alfa@example.test" },
  issueDate: DAY, duzp: DAY, dueDate: DAY, paymentMethod: "bank_transfer", bankAccountId: null, bankAccountNumber: "6755816339/0800",
  bankIban: "CZ2808000000006755816339", bankSwift: "GIBACZPX", variableSymbol: "", constantSymbol: "0308", specificSymbol: "", orderNumber: "",
  discountPercent: 0, currency: "CZK", exchangeRateMilli: 1000, exchangeRate: "1", exchangeRateAmount: 1, exchangeRateDate: null, exchangeRateSource: "czk",
  printLanguage: "cs", priceType: "without_vat", vatMode: "standard", vatRegime: "domestic", pdpCode: "", originalDocumentNumber: "", originalDuzp: null,
  correctionReason: "", correctionType: "", roundToWhole: false, showQr: true, noteBefore: "", noteAfter: "Děkujeme za spolupráci.",
  items: [{ description: "Práce", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100000, priceType: "without_vat", catalogItemId: null, vatRate: 21, taxCategory: "standard" }],
};
const ALFA = { customerName: "Alfa", customerEmail: "alfa@example.test", customerStreet: "Alfova 1", customerCity: "Praha", items: [{ description: "Práce", unitPrice: 1000 }] };
const directory = (company: Company) => db.select().from(contacts).where(eq(contacts.companyId, company.id));

describe("verze formuláře", () => {
  it("rozliší formulář editoru od úzkého požadavku", () => {
    const v = { formVersion: INVOICE_FORM_VERSION };
    for (const body of [null, "x", { noteBefore: "a" }, { action: "cancel", reason: "x" }, { customer: {}, contactId: null }, { items: [] }, { saveContact: false }, { ...v, saveContact: true, customer: {}, items: [], expectedUpdatedAt: "r" }]) {
      expect(isOutdatedInvoiceForm(body, "update"), JSON.stringify(body)).toBe(false);
    }
    for (const body of [{ saveContact: true }, { customer: {}, items: [] }, { ...v, customer: {}, items: [] }, { expectedUpdatedAt: "r", customer: {}, items: [] }, { formVersion: INVOICE_FORM_VERSION - 1, expectedUpdatedAt: "r" }]) {
      expect(isOutdatedInvoiceForm(body, "update"), JSON.stringify(body)).toBe(true);
    }
    expect(isOutdatedInvoiceForm({ customer: {}, items: [] }, "create")).toBe(false);
    expect(isOutdatedInvoiceForm({ ...v, saveContact: true }, "create")).toBe(false);
    expect(isOutdatedInvoiceForm({ saveContact: true }, "create")).toBe(true);
  });
});

describe.skipIf(!localTestDbEnabled())("review PR #44, osmé kolo, proti izolovanému PostgreSQL", () => {
  afterAll(removeCompanies);

  it.each(["issue", "update"])("MF1: koncept ze starého editoru (%s) se odmítne, novější částka, VS ani adresář se nezmění", async (action) => {
    const { company } = await newCompany();
    const draft = await mcp(company, "create_invoice", ALFA);
    const [item] = await itemRows(draft.id);
    await mcp(company, "update_invoice_draft", { invoiceId: draft.id, variableSymbol: "998877", items: [{ id: item!.id, unitPrice: 2000 }] });
    const before = await invoiceRow(draft.id);
    expect(before).toMatchObject({ totalMinor: 242000, variableSymbol: "998877" });
    expect(await patch(company, draft.id, { action, ...mainEditorForm, number: draft.number })).toMatchObject(OUTDATED);
    expect(await invoiceRow(draft.id)).toEqual(before);
    expect(await directory(company)).toHaveLength(0);
    expect(await nextNumber(company)).toBe(2);

    // Nový formulář: zastaralá revize je konflikt, aktuální projde.
    const form = { action, formVersion: INVOICE_FORM_VERSION, ...mainEditorForm, customer: { ...mainEditorForm.customer, email: "" } };
    expect((await patch(company, draft.id, { ...form, expectedUpdatedAt: "2026-01-01T00:00:00.000Z" })).body.error).toContain("mezitím změnil");
    const ok = await patch(company, draft.id, { ...form, expectedUpdatedAt: before.updatedAt });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  }, 60000);

  it.each(["issue", "draft"])("MF1: nový doklad ze starého editoru (%s) se odmítne a nic nezaloží", async (action) => {
    const { company } = await newCompany();
    expect(await create(company, { action, ...mainEditorForm, idempotencyKey: `x:${action}`, number: `${YEAR}-0002` })).toMatchObject(OUTDATED);
    expect(await db.select().from(invoices).where(eq(invoices.companyId, company.id))).toHaveLength(0);
    expect(await directory(company)).toHaveLength(0);
    expect(await nextNumber(company)).toBe(2);
  }, 60000);

  it("MF1: úzká úprava, vystavení, storno a nový doklad přes API verzi ani revizi nepotřebují", async () => {
    const { company } = await newCompany();
    const draft = await mcp(company, "create_invoice", ALFA);
    for (const body of [{ noteBefore: "Úvod" }, { customer: { ...mainEditorForm.customer, email: "" }, contactId: null }, { items: mainEditorForm.items }, { action: "issue" }, { action: "cancel", reason: "Omyl" }]) {
      const res = await patch(company, draft.id, body);
      expect(res.status, JSON.stringify([body, res.body])).toBe(200);
    }
    expect((await invoiceRow(draft.id)).status).toBe("cancelled");
    const { customer, items } = mainEditorForm;
    const made = await create(company, { action: "draft", customer, items, issueDate: DAY, duzp: DAY, dueDate: DAY });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
  }, 60000);

  it.each(["s IČO", "bez IČO"])("NB2: souběžné vystavení téhož nového odběratele %s založí jediný kontakt", async (kind) => {
    const { company } = await newCompany();
    const withIco = kind === "s IČO";
    const customer = { ...mainEditorForm.customer, email: "beta@example.test", ...(withIco ? {} : { ico: "", dic: "" }) };
    const form = { ...mainEditorForm, formVersion: INVOICE_FORM_VERSION, customer };
    const drafts: string[] = [];
    for (let i = 0; i < 3; i++) drafts.push((await mcp(company, "create_invoice", ALFA)).id);
    const revisions = await Promise.all(drafts.map(async (id) => (await invoiceRow(id)).updatedAt));
    const results = await Promise.all([
      ...drafts.map((id, i) => patch(company, id, { action: "issue", ...form, expectedUpdatedAt: revisions[i] })),
      create(company, { action: "issue", ...form }),
      create(company, { action: "issue", ...form }),
    ]);
    for (const res of results) expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    const saved = await directory(company);
    expect(saved).toHaveLength(1);
    const linked = (await db.select().from(invoices).where(eq(invoices.companyId, company.id))).filter((inv) => inv.contactId === saved[0]!.id);
    // Samotný název kontakt neurčí: bez IČO a DIČ je navázaný jen doklad, který kontakt založil.
    expect(linked).toHaveLength(withIco ? 5 : 1);
  }, 60000);
});
