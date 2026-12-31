import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { catalogItems, closedPeriods, companies, documentAuditEvents, purchases, type Company } from "@/db/schema";
import { PATCH as catalogPatch, POST as catalogPost } from "@/app/api/catalog/route";
import { GET as exportGet, POST as exportPost } from "@/app/api/exports/route";
import { PATCH as invoicePatch } from "@/app/api/invoices/[id]/route";
import { POST as invoicePost } from "@/app/api/invoices/route";
import { POST as invoiceAction } from "@/app/api/invoices/[id]/actions/route";
import { POST as purchasePost } from "@/app/api/purchases/route";
import { POST as settingsPost } from "@/app/api/settings/route";
import { PATCH } from "@/app/api/vat-classification/route";
import { issueAdvanceTaxDocument } from "@/lib/domain/documents";
import { lockInvoice, recordInvoicePayment } from "@/lib/domain/settlement";
import { localTestDbEnabled } from "./helpers/local-test-db";
import { invoiceRow, itemRows, mcp, mcpError, newCompany, OWNER, removeCompanies, YEAR } from "./helpers/review-fixtures";

// Členění DPH na položkách: REST, MCP, nákupy, dodatečná oprava, nastavení a exporty.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const auth = vi.hoisted(() => ({ company: null as unknown, extra: {} as Record<string, unknown> }));
vi.mock("@/lib/auth", () => {
  const ctx = async () => ({ ...OWNER, activeCompany: auth.company, ...auth.extra });
  return { getAuthContext: ctx, getReadOnlyAuthContext: ctx };
});

const DAY = `${YEAR}-01-05`;
const request = (method: string, body?: unknown, query = "") =>
  new Request(`http://localhost/api${query}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
const read = async (res: Promise<Response>): Promise<{ status: number; body: Json }> => {
  const r = await res;
  return { status: r.status, body: await r.json() };
};
const ok = async (res: Promise<Response>) => {
  const r = await read(res);
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body;
};
const withId = (id: string) => ({ params: Promise.resolve({ id }) });
const line = (extra: Json = {}) => ({ description: "Servis", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100000, vatRate: 21, ...extra });
const doc = (items: Json[], extra: Json = {}) => ({
  action: "issue", docType: "invoice", issueDate: DAY, duzp: DAY, dueDate: DAY,
  customer: { name: "Odběratel", street: "U 1", city: "Praha", zip: "11000" }, items, ...extra,
});
const codes = async (id: string) => (await itemRows(id)).map((it) => it.vatClassification);

describe.skipIf(!localTestDbEnabled())("členění DPH proti izolovanému PostgreSQL", () => {
  let company: Company;
  const use = async (extra: Partial<Company> = {}) => {
    company = (await newCompany(extra)).company;
    auth.company = company;
    auth.extra = {};
  };
  beforeEach(() => use());
  afterAll(removeCompanies);

  const reload = async () => {
    [company] = await db.select().from(companies).where(eq(companies.id, company.id));
    auth.company = company;
  };
  const create = (body: Json) => ok(invoicePost(request("POST", body)));
  const update = (id: string, body: Json) => ok(invoicePatch(request("PATCH", body), withId(id)));
  const buy = (body: Json) =>
    read(purchasePost(request("POST", { supplier: { name: "Dodavatel", dic: "CZ27082440" }, issueDate: DAY, duzp: DAY, ...body })));
  const purchaseItems = async (id: string): Promise<Json[]> =>
    JSON.parse((await db.select().from(purchases).where(eq(purchases.id, id)))[0]!.itemsJson);
  const currentCodes = async (body: Json): Promise<Array<string | null>> =>
    body.direction === "sale"
      ? codes(body.id)
      : (await purchaseItems(body.id)).map((it) => it.vatClassification ?? null);
  // Bez `previousCodes` se chová jako právě načtená stránka.
  const fix = async (body: Json) =>
    read(PATCH(request("PATCH", { ...body, previousCodes: body.previousCodes ?? (await currentCodes(body)) })));
  const exported = async (query: string) => {
    const res = await exportGet(request("GET", undefined, `?${query}`));
    return { status: res.status, text: await res.text() };
  };

  it("vystavení doplní kód podle režimu, ruční volba má přednost a daň se nemění", async () => {
    const inv = await create(doc([line(), line({ vatClassification: "01-02p" })]));
    expect(await codes(inv.id)).toEqual(["01-02", "01-02p"]);
    expect(await invoiceRow(inv.id)).toMatchObject({ subtotalMinor: 200000, vatTotalMinor: 42000 });
    const bad = await read(invoicePost(request("POST", doc([line({ vatClassification: "40-41" })]))));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Neplatné členění DPH/);
  });

  it("koncept drží jen ruční volbu, vystavením se členění zafixuje", async () => {
    const draft = await create(doc([line(), line({ vatClassification: "26" })], { action: "draft" }));
    expect(await codes(draft.id)).toEqual([null, "26"]);
    const [a, b] = await itemRows(draft.id);
    // Starší klient pole neposílá: uložená volba zůstává. Výslovné null ji zruší.
    await update(draft.id, { action: "update", items: [line({ id: a!.id }), line({ id: b!.id })] });
    expect(await codes(draft.id)).toEqual([null, "26"]);
    await update(draft.id, { action: "update", items: [line({ id: a!.id, vatClassification: "01-02c" }), line({ id: b!.id, vatClassification: null })] });
    expect(await codes(draft.id)).toEqual(["01-02c", null]);
    await update(draft.id, { action: "issue" });
    expect(await codes(draft.id)).toEqual(["01-02c", "01-02"]);
  });

  it("duplikát přenese jen ruční volbu", async () => {
    const inv = await create(doc([line(), line({ vatClassification: "01-02p" })]));
    const copy = await ok(invoiceAction(request("POST", { action: "duplicate" }), withId(inv.id)));
    expect(await codes(copy.id)).toEqual([null, "01-02p"]);
  });

  it("neplátce: REST kód ignoruje, MCP ho odmítne, nákup klíč nemá", async () => {
    await use({ vatPayer: false, vatStatus: "non_vat_payer", dic: "" });
    const inv = await create(doc([line({ vatRate: 0, vatClassification: "01-02" })], { vatMode: "non_vat" }));
    expect(await codes(inv.id)).toEqual([null]);
    const args = { customerName: "Odběratel", customerStreet: "U 1", customerCity: "Praha" };
    expect(await mcpError(company, "create_invoice", { ...args, items: [{ description: "A", unitPrice: 1, vatClassification: "01-02" }] })).toMatch(/neplátce/);
    const pur = await buy({ items: [line({ vatClassification: "40-41" })] });
    expect((await purchaseItems(pur.body.id))[0]).not.toHaveProperty("vatClassification");
    expect((await fix({ direction: "sale", id: inv.id, codes: ["01-02"] })).status).toBe(400);
  });

  it("MCP: založení, čtení a úprava konceptu", async () => {
    const args = { customerName: "Odběratel", customerStreet: "U 1", customerCity: "Praha" };
    const items = [{ description: "A", unitPrice: 100 }, { description: "B", unitPrice: 100, vatClassification: "26z" }];
    const draft = await mcp(company, "create_invoice", { ...args, items });
    const list = async () => (await mcp(company, "get_invoice", { invoiceId: draft.id })).items.map((it: Json) => it.vatClassification);
    expect(await list()).toEqual([null, "26z"]);
    await mcp(company, "update_invoice_draft", { invoiceId: draft.id, items: [{ index: 0, vatClassification: "01-02p" }, { index: 1, vatClassification: null }] });
    expect(await list()).toEqual(["01-02p", null]);
    await mcp(company, "update_invoice_draft", { invoiceId: draft.id, noteAfter: "Díky" });
    expect(await list()).toEqual(["01-02p", null]);
    expect(await mcpError(company, "update_invoice_draft", { invoiceId: draft.id, items: [{ index: 0, vatClassification: "40-41" }] })).toMatch(/Neplatné členění/);
  });

  it("nákup: výchozí kód, ruční volba a MCP", async () => {
    const auto = await buy({ items: [line()] });
    expect((await purchaseItems(auto.body.id))[0].vatClassification).toBe("40-41");
    const manual = await buy({ unitPriceMinor: 1000, vatClassification: "40-41m" });
    expect((await purchaseItems(manual.body.id))[0].vatClassification).toBe("40-41m");
    expect((await buy({ items: [line({ vatClassification: "01-02" })] })).status).toBe(400);
    const viaMcp = await mcp(company, "create_received_invoice", {
      supplierName: "Cloud Ltd", supplierCountry: "IE", supplierDic: "IE6388047V", externalNumber: "X-1", issueDate: DAY, currency: "CZK", vatMode: "reverse_charge",
      items: [{ description: "Hosting", unitPrice: 10 }, { description: "Server", unitPrice: 10, vatClassification: "03-04" }],
    });
    expect(viaMcp.items.map((it: Json) => it.vatClassification)).toEqual(["05-06", "03-04"]);
  });

  it("dodatečná oprava mění jen členění, zapíše se do auditu a respektuje uzávěrku", async () => {
    const inv = await create(doc([line(), line()]));
    const before = await invoiceRow(inv.id);
    expect((await fix({ direction: "sale", id: inv.id, codes: ["01-02", "26"] })).body).toEqual({ ok: true, changed: 1 });
    expect(await codes(inv.id)).toEqual(["01-02", "26"]);
    expect({ ...(await invoiceRow(inv.id)), updatedAt: "" }).toEqual({ ...before, updatedAt: "" });
    const audit = await db.select().from(documentAuditEvents)
      .where(and(eq(documentAuditEvents.companyId, company.id), eq(documentAuditEvents.action, "vat_classification_changed")));
    expect(audit.map((a) => JSON.parse(a.detailJson))).toEqual([{ changes: [{ position: 1, from: "01-02", to: "26" }] }]);

    const pur = await buy({ items: [line()] });
    expect((await fix({ direction: "purchase", id: pur.body.id, codes: ["40-41k"] })).body.changed).toBe(1);
    expect((await purchaseItems(pur.body.id))[0]).toMatchObject({ vatClassification: "40-41k", unitPriceMinor: 100000 });

    expect((await fix({ direction: "sale", id: inv.id, codes: ["01-02"] })).status).toBe(409);
    expect((await fix({ direction: "sale", id: inv.id, codes: ["40-41", null] })).status).toBe(400);
    const draft = await create(doc([line()], { action: "draft" }));
    expect((await fix({ direction: "sale", id: draft.id, codes: ["26"] })).status).toBe(409);
    auth.extra = { role: "accountant" };
    expect((await fix({ direction: "sale", id: inv.id, codes: [null, null] })).status).toBe(403);
    auth.extra = {};

    await db.insert(closedPeriods).values({ id: crypto.randomUUID(), companyId: company.id, closedThroughDuzp: DAY, closedBy: "t", note: "", createdAt: DAY });
    expect((await fix({ direction: "sale", id: inv.id, codes: [null, null] })).status).toBe(409);
    expect((await fix({ direction: "purchase", id: pur.body.id, codes: [null] })).status).toBe(409);
    expect(await codes(inv.id)).toEqual(["01-02", "26"]);
  });

  it("souběžná oprava nepřepíše cizí změnu", async () => {
    const inv = await create(doc([line(), line()]));
    const opened = await codes(inv.id);
    expect((await fix({ direction: "sale", id: inv.id, codes: ["26", "01-02"], previousCodes: opened })).status).toBe(200);
    const late = await fix({ direction: "sale", id: inv.id, codes: ["01-02", "01-02p"], previousCodes: opened });
    expect(late.status).toBe(409);
    expect(late.body.error).toMatch(/mezitím změnil/);
    expect(await codes(inv.id)).toEqual(["26", "01-02"]);

    const pur = await buy({ items: [line()] });
    expect((await fix({ direction: "purchase", id: pur.body.id, codes: ["40-41k"], previousCodes: ["40-41"] })).status).toBe(200);
    expect((await fix({ direction: "purchase", id: pur.body.id, codes: ["40-41m"], previousCodes: ["40-41"] })).status).toBe(409);
    expect((await purchaseItems(pur.body.id))[0].vatClassification).toBe("40-41k");
  });

  it.each([
    ["čtyři stejné skupiny", 10_002, ["01-02", "01-02c", "01-02p", "26"]],
    ["víc skupin než haléřů", 3, ["01-02", "01-02c", "01-02p", "26", "26z"]],
  ])("daňový doklad k platbě: %s dají přesně přijatou částku", async (_name, amountMinor, chosen) => {
    const proforma = await create(doc(chosen.map((vatClassification) => line({ vatClassification })), { docType: "proforma" }));
    await db.transaction(async (tx) => {
      await recordInvoicePayment(tx, {
        companyId: company.id, invoice: (await lockInvoice(tx, company.id, proforma.id))!, allocMinor: amountMinor,
        currency: "CZK", paidAt: DAY, method: "bank_transfer", variableSymbol: "1", note: "",
      });
    });
    const td = await issueAdvanceTaxDocument({ company, proformaId: proforma.id });
    const row = await invoiceRow(td.id);
    const items = await itemRows(td.id);
    expect(row.totalMinor).toBe(amountMinor);
    expect(row.subtotalMinor + row.vatTotalMinor).toBe(amountMinor);
    expect(items.reduce((s, it) => s + it.totalMinor, 0)).toBe(amountMinor);
    expect(items.every((it) => it.totalMinor > 0)).toBe(true);
    if (amountMinor > 100) expect(items.map((it) => it.totalMinor)).toEqual([2501, 2500, 2501, 2500]);
  });

  it("cizí firma doklad neopraví", async () => {
    const inv = await create(doc([line()]));
    const pur = await buy({ items: [line()] });
    await use();
    expect((await fix({ direction: "sale", id: inv.id, codes: ["26"] })).status).toBe(404);
    expect((await fix({ direction: "purchase", id: pur.body.id, codes: ["40-41k"] })).status).toBe(404);
    expect(await codes(inv.id)).toEqual(["01-02"]);
  });

  it("export do POHODY: kód bez zkratky zastaví, potvrzení nebo zkratka v Nastavení pustí", async () => {
    await create(doc([line({ vatClassification: "26z" })]));
    const stopped = await exported("format=pohoda");
    expect(stopped.status).toBe(409);
    expect(JSON.parse(stopped.text)).toMatchObject({ code: "pohoda_vat_unmapped", lines: [{ code: "26z" }] });
    // Zablokovaný export nesmí doklady zamknout.
    expect((await read(exportPost(request("POST", { action: "export", format: "pohoda", markExported: true })))).status).toBe(409);
    const [inv] = await db.query.invoices.findMany({ where: (t, { eq: is }) => is(t.companyId, company.id) });
    expect(inv!.exportedAt).toBeNull();
    expect((await exported("format=pohoda&allowUnmapped=1")).status).toBe(200);

    await ok(settingsPost(request("POST", { kind: "pohoda_vat_map", map: { "26z": " UDzlato ", "xx": "Y", "20": "" } })));
    await reload();
    expect(JSON.parse(company.pohodaVatMapJson!)).toEqual({ "26z": "UDzlato" });
    expect((await exported("format=pohoda")).text).toContain("<typ:ids>UDzlato</typ:ids>");
    expect((await read(settingsPost(request("POST", { kind: "pohoda_vat_map", map: { "20": "x".repeat(21) } })))).status).toBe(400);
    await ok(settingsPost(request("POST", { kind: "pohoda_vat_map", map: {} })));
    await reload();
    expect(company.pohodaVatMapJson).toBeNull();
  });

  it("řádkové CSV má prodej i nákup jen aktivní firmy", async () => {
    await create(doc([line({ description: "Cizí" })]));
    await use();
    await create(doc([line({ description: "Moje" })]));
    await buy({ items: [line({ description: "Nakoupeno" })] });
    const csv = await exported("format=vat-lines");
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Moje");
    expect(csv.text).toContain("Nakoupeno");
    expect(csv.text).not.toContain("Cizí");
  });

  it("ceník ukládá výchozí členění a chybný kód odmítne", async () => {
    const item = { name: "Zlato", unitPriceMinor: 100, vatRate: 0 };
    const { id } = await ok(catalogPost(request("POST", { ...item, vatClassification: "26z" })));
    const stored = async () => (await db.select().from(catalogItems).where(eq(catalogItems.id, id)))[0]!.vatClassification;
    expect(await stored()).toBe("26z");
    await ok(catalogPatch(request("PATCH", { ...item, id })));
    expect(await stored()).toBe("26z");
    await ok(catalogPatch(request("PATCH", { ...item, id, vatClassification: null })));
    expect(await stored()).toBeNull();
    expect((await read(catalogPost(request("POST", { ...item, vatClassification: "40-41" })))).status).toBe(400);
  });
});
