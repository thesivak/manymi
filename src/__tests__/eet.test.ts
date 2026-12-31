import crypto from "node:crypto";
import type { ReactElement } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { bankTransactions, cashRegisters, cashVouchers, documentAuditEvents, invoices, payments, userPreferences, type Company } from "@/db/schema";
import { POST as bankPost } from "@/app/api/bank/route";
import { POST as cashPost } from "@/app/api/cash/route";
import { GET, PATCH } from "@/app/api/eet/route";
import { DELETE as dismissNotice } from "@/app/api/eet/notice/route";
import NewInvoicePage from "@/app/(app)/faktury/nova/page";
import { POST as invoiceAction } from "@/app/api/invoices/[id]/actions/route";
import { PATCH as invoicePatch } from "@/app/api/invoices/[id]/route";
import { DELETE as paymentDelete, POST as paymentPost } from "@/app/api/invoices/[id]/payments/route";
import { ingestBankRows } from "@/lib/bank-service";
import { recordInvoicePaymentWithBankCheck } from "@/lib/invoice-payment-client";
import { buildEetCsv, hasEetRecords, loadEetRecords } from "@/lib/eet-records";
import { localTestDbEnabled } from "./helpers/local-test-db";
import { invoiceRow, mcp, mcpError, newCompany, OWNER, removeCompanies } from "./helpers/review-fixtures";

// Příznak EET na úhradách, prodejkách a pokladních dokladech: REST, MCP, přehled a CSV.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const auth = vi.hoisted(() => ({ company: null as unknown, extra: {} as Record<string, unknown> }));
vi.mock("@/lib/auth", () => ({ getAuthContext: async () => ({ ...OWNER, activeCompany: auth.company, ...auth.extra }) }));

const DAY = "2027-02-10";
const request = (method: string, body?: unknown, query = "") =>
  new Request(`http://localhost/api${query}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
const read = async (res: Promise<Response>): Promise<{ status: number; body: Json }> => {
  const r = await res;
  return { status: r.status, body: await r.json() };
};
const withId = (id: string) => ({ params: Promise.resolve({ id }) });
const setFlag = (kind: string, id: string, subjectToEet: boolean) => read(PATCH(request("PATCH", { kind, id, subjectToEet })));
const ITEMS = [{ description: "Servis", unitPrice: 1000 }];
const CUSTOMER = { customerName: "Odběratel", customerStreet: "Ulice 1", customerCity: "Praha" };

describe.skipIf(!localTestDbEnabled())("EET 2.0 proti izolovanému PostgreSQL", () => {
  let company: Company;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${DAY}T10:00:00Z`) });
    company = (await newCompany()).company;
    auth.company = company;
    auth.extra = {};
  });
  afterEach(() => vi.useRealTimers());
  afterAll(removeCompanies);

  const invoice = () => mcp(company, "create_invoice", { ...CUSTOMER, items: ITEMS, action: "issue" });
  const pay = (id: string, body: Json) => read(paymentPost(request("POST", body), withId(id)));
  const paymentsOf = () => db.select().from(payments).where(eq(payments.companyId, company.id));
  const auditOf = async (action: string) =>
    (await db.select().from(documentAuditEvents).where(and(eq(documentAuditEvents.companyId, company.id), eq(documentAuditEvents.action, action))))
      .map((a) => ({ documentId: a.documentId, detail: JSON.parse(a.detailJson) as Json }));

  it("úhrada faktury dostane výchozí příznak, výslovná volba ho přepíše", async () => {
    const inv = await invoice();
    const cases: Array<[Json, string | null, boolean]> = [
      [{ method: "cash" }, null, true],
      [{ method: "card", channel: "terminal" }, "terminal", true],
      [{ method: "card", channel: "online" }, "online", false],
      [{ method: "bank_transfer" }, null, false],
      [{ method: "bank_transfer", channel: "on_site" }, "on_site", true],
      [{ method: "cash", subjectToEet: false }, null, false],
      [{ method: "bank_transfer", subjectToEet: true }, null, true],
    ];
    for (const [i, [body, channel, subjectToEet]] of cases.entries()) {
      const amountMinor = 1000 + i;
      expect((await pay(inv.id, { ...body, amountMinor, paidAt: DAY })).status, JSON.stringify(body)).toBeLessThan(300);
      expect((await paymentsOf()).find((p) => p.amountMinor === amountMinor)).toMatchObject({ method: body.method, channel, subjectToEet });
    }
    const bad = await pay(inv.id, { method: "cash", channel: "online", amountMinor: 500, paidAt: DAY });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.body.error).toMatch(/okolnost platby/);
    expect(await paymentsOf()).toHaveLength(cases.length);
  });

  /** Bankovní pohyb s VS dokladu, zatím nespárovaný. */
  const movement = async (inv: Json, bookedAt: string) => {
    const id = crypto.randomUUID();
    const { variableSymbol, totalMinor } = await invoiceRow(inv.id);
    await db.insert(bankTransactions).values({
      id, companyId: company.id, direction: "credit", bookedAt, amountMinor: totalMinor, currency: "CZK", variableSymbol, createdAt: DAY,
    });
    return id;
  };
  const pair = (transactionId: string, invoiceId: string, extra: Json = {}) =>
    read(bankPost(request("POST", { kind: "pair_manual", transactionId, invoiceId, ...extra })));

  it("přijaté spárování s bankou zachová okolnost i volbu EET z formuláře", async () => {
    // Skutečný klient proti skutečným routám: úhrada → 409 s čekajícím pohybem → pair_manual.
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      const req = new Request(`http://localhost${url}`, init);
      const id = url.match(/invoices\/([^/]+)\/payments/)?.[1];
      return id ? paymentPost(req, withId(id)) : bankPost(req);
    });
    try {
      const cases: Array<[Json, string, Json]> = [
        [{ channel: "on_site", subjectToEet: null }, DAY, { channel: "on_site", subjectToEet: true }],
        [{ channel: null, subjectToEet: true }, DAY, { channel: null, subjectToEet: true }],
        [{ channel: "on_site", subjectToEet: false }, DAY, { channel: "on_site", subjectToEet: false }],
        [{}, DAY, { channel: null, subjectToEet: false }],
        // Výchozí hodnota se řídí datem pohybu, ne datem z formuláře.
        [{ channel: "on_site", subjectToEet: null }, "2026-12-31", { channel: "on_site", subjectToEet: false }],
        [{ channel: "on_site", subjectToEet: null, paidAt: "2026-12-30" }, "2027-01-02", { channel: "on_site", subjectToEet: true }],
      ];
      for (const [choice, bookedAt, expected] of cases) {
        const inv = await invoice();
        const txId = await movement(inv, bookedAt);
        const { totalMinor } = await invoiceRow(inv.id);
        const result = await recordInvoicePaymentWithBankCheck(
          inv.id, { amountMinor: totalMinor, method: "bank_transfer", paidAt: DAY, note: "", ...choice }, async () => true,
        );
        expect(result, JSON.stringify(choice)).toEqual({ ok: true, paired: true });
        const [tx] = await db.select().from(bankTransactions).where(eq(bankTransactions.id, txId));
        const saved = (await paymentsOf()).filter((p) => p.originInvoiceId === inv.id);
        expect(saved).toHaveLength(1);
        expect(saved[0], JSON.stringify(choice)).toMatchObject({ id: tx.paymentId, method: "bank_transfer", paidAt: bookedAt, ...expected });
        expect((await loadEetRecords(company.id)).some((r) => r.id === saved[0].id)).toBe(expected.subjectToEet);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ruční párování odmítne neplatnou volbu a nic nezapíše, automatické zůstává běžným převodem", async () => {
    const inv = await invoice();
    const old = await movement(inv, "2026-12-31");
    const early = await pair(old, inv.id, { channel: "on_site", subjectToEet: true });
    expect(early.status).toBe(400);
    expect(early.body.error).toMatch(/1\. 1\. 2027/);
    for (const bad of [{ channel: "terminal" }, { channel: "pigeon" }, { subjectToEet: "ano" }]) {
      expect((await pair(old, inv.id, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await paymentsOf()).toHaveLength(0);
    expect((await db.select().from(bankTransactions).where(eq(bankTransactions.id, old)))[0].matchStatus).toBe("unmatched");
    expect((await pair(old, inv.id)).status).toBe(200);

    const auto = await invoice();
    const row = await invoiceRow(auto.id);
    expect((await ingestBankRows({
      companyId: company.id, creditedAccount: "CZ2808000000006755816339", source: "csas_email", sourceId: "eet-auto", actor: "test",
      rows: [{ direction: "credit", bookedAt: DAY, amountMinor: row.totalMinor, currency: "CZK", variableSymbol: row.variableSymbol, counterpartyAccount: "", counterpartyName: "Odběratel", note: "" }],
    })).matchedCount).toBe(1);
    expect((await paymentsOf()).map((p) => [p.channel, p.subjectToEet])).toEqual([[null, false], [null, false]]);
  });

  it("šablona prodejky přenese okolnost platby, rozhodnutí o EET ne", async () => {
    for (const [paymentMethod, paymentChannel] of [["card", "online"], ["bank_transfer", "on_site"]]) {
      const src = await mcp(company, "create_invoice", { docType: "sales_receipt", items: ITEMS, ...CUSTOMER, action: "issue", paymentMethod, paymentChannel, subjectToEet: true });
      const saved = await read(invoiceAction(request("POST", { action: "save_template", name: "Prodejka" }), withId(src.id)));
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      const page = (await NewInvoicePage({ searchParams: Promise.resolve({ templateId: saved.body.templateId }) })) as ReactElement<{ initialData: Json }>;
      expect(page.props.initialData).toMatchObject({ docType: "sales_receipt", paymentMethod, paymentChannel });
      expect(page.props.initialData.subjectToEet ?? null).toBeNull();
    }
  });

  it("smazaná EET úhrada zůstane v auditní stopě", async () => {
    const inv = await invoice();
    await pay(inv.id, { method: "cash", amountMinor: 1000, paidAt: DAY });
    const [p] = await paymentsOf();
    const res = await read(paymentDelete(new Request(`http://localhost/api?paymentId=${p.id}`, { method: "DELETE", body: JSON.stringify({ paymentId: p.id }) }), withId(inv.id)));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await paymentsOf()).toHaveLength(0);
    expect(await auditOf("eet_payment_removed")).toEqual([
      { documentId: inv.id, detail: expect.objectContaining({ paymentId: p.id, amountMinor: 1000, method: "cash" }) },
    ]);
  });

  it("MCP: record_payment a get_invoice vracejí příznak, upozornění jen u EET úhrady", async () => {
    const inv = await invoice();
    const cash = await mcp(company, "record_payment", { invoiceId: inv.id, amount: 100, method: "cash" });
    expect(cash).toMatchObject({ method: "cash", channel: null, subjectToEet: true, eetNotice: expect.stringContaining("neodesílá") });
    const online = await mcp(company, "record_payment", { invoiceId: inv.id, amount: 200, method: "card", channel: "online" });
    expect(online).toMatchObject({ channel: "online", subjectToEet: false });
    expect(online).not.toHaveProperty("eetNotice");

    const detail = await mcp(company, "get_invoice", { id: inv.id, invoiceId: inv.id });
    expect(detail.payments).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: "cash", channel: null, subjectToEet: true }),
      expect.objectContaining({ method: "card", channel: "online", subjectToEet: false }),
    ]));
    expect(await mcpError(company, "record_payment", { invoiceId: inv.id, amount: 1, channel: "pigeon" })).toMatch(/channel/);
    expect(await mcpError(company, "record_payment", { invoiceId: inv.id, amount: 1, subjectToEet: "ano" })).toMatch(/subjectToEet/);
    expect(await mcpError(company, "record_payment", { invoiceId: inv.id, amount: 1, method: "cash", paidAt: "2026-12-31", subjectToEet: true })).toMatch(/1\. 1\. 2027/);
    expect(await paymentsOf()).toHaveLength(2);
  });

  it("prodejka: koncept drží jen výslovnou volbu, příznak se určí při vystavení", async () => {
    const draft = await mcp(company, "create_invoice", { docType: "sales_receipt", items: ITEMS, ...CUSTOMER });
    expect(draft).toMatchObject({ paymentMethod: "cash", subjectToEet: null });
    expect(await loadEetRecords(company.id)).toEqual([]);
    // Koncept s výslovným „ano“ není tržba: nepočítá ho seznam ani banner v Přehledu.
    await db.update(invoices).set({ subjectToEet: true }).where(eq(invoices.id, draft.id));
    expect(await loadEetRecords(company.id)).toEqual([]);
    expect(await hasEetRecords(company.id)).toBe(false);
    await db.update(invoices).set({ subjectToEet: null }).where(eq(invoices.id, draft.id));
    const issued = await read(invoicePatch(request("PATCH", { action: "issue" }), withId(draft.id)));
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(await invoiceRow(draft.id)).toMatchObject({ status: "issued", subjectToEet: true });

    const online = await mcp(company, "create_invoice", { docType: "sales_receipt", items: ITEMS, ...CUSTOMER, action: "issue", paymentMethod: "card", paymentChannel: "online" });
    expect(online).toMatchObject({ paymentMethod: "card", paymentChannel: "online", subjectToEet: false });
    expect(await mcp(company, "get_invoice", { invoiceId: draft.id, id: draft.id })).toMatchObject({ paymentMethod: "cash", subjectToEet: true });
    expect(await mcpError(company, "create_invoice", { ...CUSTOMER, items: ITEMS, subjectToEet: true })).toMatch(/jen pro prodejku/);
    expect((await loadEetRecords(company.id)).map((r) => r.id)).toEqual([draft.id]);
  });

  it("pokladní doklad: příjem ano, výdej a interní převod ne", async () => {
    const reg = crypto.randomUUID();
    await db.insert(cashRegisters).values({ id: reg, companyId: company.id, name: "Pokladna", createdAt: DAY });
    const voucher = (body: Json) => read(cashPost(request("POST", { cashRegisterId: reg, amountMinor: 10_000, issuedAt: DAY, description: "x", counterpartyName: "Y", ...body })));
    for (const body of [{ direction: "in" }, { direction: "out" }, { direction: "in", isInternalTransfer: true, counterpartyName: "" }, { direction: "in", subjectToEet: false }]) {
      const res = await voucher(body);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
    const rows = await db.select().from(cashVouchers).where(eq(cashVouchers.companyId, company.id));
    expect(rows.filter((v) => v.subjectToEet)).toHaveLength(1);
    expect(rows.find((v) => v.subjectToEet)).toMatchObject({ direction: "in", isInternalTransfer: false });
    expect((await voucher({ direction: "in", isInternalTransfer: true, counterpartyName: "", subjectToEet: true })).status).toBe(400);
    const internal = rows.find((v) => v.isInternalTransfer)!;
    expect((await setFlag("cash_voucher", internal.id, true)).status).toBe(409);
    const out = rows.find((v) => v.direction === "out")!;
    expect((await setFlag("cash_voucher", out.id, true)).status).toBe(200);
    expect((await loadEetRecords(company.id)).find((r) => r.id === out.id)?.amountMinor).toBe(-10_000);
  });

  it("přehled, období, CSV a ruční změna s auditem", async () => {
    expect(await hasEetRecords(company.id)).toBe(false);
    const inv = await invoice();
    await pay(inv.id, { method: "cash", amountMinor: 1050, paidAt: "2027-02-01", note: "=1+1" });
    await pay(inv.id, { method: "card", channel: "terminal", amountMinor: 2000, paidAt: DAY });
    await pay(inv.id, { method: "bank_transfer", amountMinor: 3000, paidAt: DAY });
    expect(await hasEetRecords(company.id)).toBe(true);
    const all = await loadEetRecords(company.id);
    expect(all.map((r) => [r.date, r.amountMinor, r.documentNumber])).toEqual([[DAY, 2000, inv.number], ["2027-02-01", 1050, inv.number]]);
    expect((await read(GET(request("GET", undefined, "?from=2027-02-01&to=2027-02-01")))).body.data).toHaveLength(1);
    expect((await GET(request("GET", undefined, "?from=2027-02-31"))).status).toBe(400);

    const csv = await GET(request("GET", undefined, "?format=csv"));
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const text = Buffer.from(await csv.arrayBuffer()).toString("utf8");
    expect(text).toBe(buildEetCsv(all));
    expect(text.startsWith("\uFEFFDatum platby;")).toBe(true);
    expect(text).toContain("10,50");
    expect(text).toContain("Kartou na terminálu");
    expect(text).toContain("'=1+1");

    const card = all[0];
    expect((await setFlag("payment", card.id, false)).status).toBe(200);
    expect((await setFlag("payment", card.id, false)).status).toBe(200);
    expect((await loadEetRecords(company.id)).map((r) => r.id)).toEqual([all[1].id]);
    expect(await auditOf("eet_changed")).toEqual([{ documentId: inv.id, detail: { from: true, to: false, paymentId: card.id } }]);
  });

  it("neposouzená úhrada zůstane mimo přehled a cizí firma ani účetní ji nezmění", async () => {
    const inv = await invoice();
    await pay(inv.id, { method: "cash", amountMinor: 1000, paidAt: DAY });
    const [p] = await paymentsOf();
    await db.update(payments).set({ subjectToEet: null }).where(eq(payments.id, p.id));
    expect(await loadEetRecords(company.id)).toEqual([]);

    auth.company = (await newCompany()).company;
    expect((await setFlag("payment", p.id, true)).status).toBe(404);
    auth.company = company;
    auth.extra = { role: "accountant" };
    expect((await setFlag("payment", p.id, true)).status).toBe(403);
    auth.extra = {};
    expect((await paymentsOf())[0].subjectToEet).toBeNull();
    expect((await setFlag("payment", p.id, true)).status).toBe(200);

    await db.update(payments).set({ paidAt: "2026-12-31", subjectToEet: false }).where(eq(payments.id, p.id));
    expect((await setFlag("payment", p.id, true)).body.error).toMatch(/1\. 1\. 2027/);
  });

  it("skrytí upozornění se uloží uživateli, při impersonaci ne", async () => {
    const userId = `eet-${crypto.randomUUID()}`;
    const load = async () => (await db.select().from(userPreferences).where(eq(userPreferences.userId, userId)))[0];
    try {
      auth.extra = { userId, impersonating: true };
      expect((await dismissNotice()).status).toBe(403);
      expect(await load()).toBeUndefined();
      auth.extra = { userId };
      expect((await dismissNotice()).status).toBe(200);
      expect((await load())?.eetNoticeDismissedAt).toBe(new Date().toISOString());
    } finally {
      await db.delete(userPreferences).where(eq(userPreferences.userId, userId));
    }
  });
});
