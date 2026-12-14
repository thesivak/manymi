import crypto from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { apiKeys, companies, invoiceItems, invoices, numberSequences, type Company } from "@/db/schema";
import { POST } from "@/app/api/mcp/route";
import { addDaysIso, todayIso } from "@/lib/domain/czech";
import { safeInvoiceFileStem } from "@/lib/pdf/invoice-pdf-loader";
import { MCP_READ_TOOLS } from "@/lib/oauth-mcp";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { MAX_MCP_RESPONSE_BYTES, mcpToolResponseBytes } from "../body";
import { assertWithinMcpResponseBudget, type McpContent } from "../invoice-pdf";
import { callMcpTool, generateApiKey } from "../server";

type Content = Awaited<ReturnType<typeof callMcpTool>>["content"];

async function expectToolError(company: Company, name: string, args: Record<string, unknown>, match: RegExp) {
  const res = await callMcpTool(company, name, args);
  expect(res.isError, JSON.stringify(args)).toBe(true);
  expect(res.content[0].text).toMatch(match);
}

function pdfFrom(content: Content) {
  const meta = JSON.parse(content[0].text ?? "{}");
  const resource = content[1];
  if (resource?.type !== "resource") throw new Error("Chybí vložené PDF.");
  const bytes = Buffer.from(resource.resource.blob, "base64");
  return { meta, resource: resource.resource, bytes };
}

describe("get_invoice_pdf / list_invoices — validace argumentů (bez DB)", () => {
  const company = { id: "no-db", defaultVatRate: 21 } as Company;

  it("get_invoice_pdf vyžaduje právě jedno z id a number", async () => {
    await expectToolError(company, "get_invoice_pdf", {}, /právě jedno z id nebo number/);
    await expectToolError(company, "get_invoice_pdf", { id: "a", number: "b" }, /právě jedno/);
    await expectToolError(company, "get_invoice_pdf", { id: "  " }, /prázdný/);
    await expectToolError(company, "get_invoice_pdf", { id: 42 }, /id musí být text/);
    await expectToolError(company, "get_invoice_pdf", { number: "1", docType: "x" }, /docType/);
    await expectToolError(company, "get_invoice_pdf", { invoiceId: "x" }, /Neznámý argument: invoiceId/);
  });

  it("get_invoice_pdf stačí se scope manymi:read", () => {
    expect(MCP_READ_TOOLS.has("get_invoice_pdf")).toBe(true);
  });

  it("list_invoices odmítne neplatná data a obrácený rozsah", async () => {
    await expectToolError(company, "list_invoices", { issueDateFrom: "2026-02-30" }, /issueDateFrom/);
    await expectToolError(company, "list_invoices", { issueDateTo: "1. 1. 2026" }, /issueDateTo/);
    await expectToolError(company, "list_invoices", { duzpFrom: 20260101 }, /duzpFrom/);
    await expectToolError(company, "list_invoices", { duzpTo: "2026-13-01" }, /duzpTo/);
    await expectToolError(
      company,
      "list_invoices",
      { issueDateFrom: "2026-03-01", issueDateTo: "2026-02-01" },
      /issueDateFrom nesmí být později/,
    );
    await expectToolError(
      company,
      "list_invoices",
      { duzpFrom: "2026-03-01", duzpTo: "2026-02-28" },
      /duzpFrom nesmí být později/,
    );
    await expectToolError(company, "list_invoices", { status: "unpaid" }, /status/);
  });

  it("rozpočet celé odpovědi: přesně na hranici projde, o bajt víc ne", () => {
    const content = (blobChars: number): McpContent[] => [
      { type: "text", text: "{}" },
      { type: "resource", resource: { uri: "manymi://invoices/x/x.pdf", mimeType: "application/pdf", blob: "A".repeat(blobChars) } },
    ];
    const overhead = mcpToolResponseBytes(content(0));
    const atLimit = content(MAX_MCP_RESPONSE_BYTES - overhead);
    expect(mcpToolResponseBytes(atLimit)).toBe(MAX_MCP_RESPONSE_BYTES);
    expect(() => assertWithinMcpResponseBudget(atLimit, "PDF")).not.toThrow();
    const over = content(MAX_MCP_RESPONSE_BYTES - overhead + 1);
    expect(() => assertWithinMcpResponseBudget(over, "PDF dokladu X")).toThrow(/PDF dokladu X je pro MCP příliš velké/);
    // Rezerva pod limitem Vercelu 4,5 MB.
    expect(MAX_MCP_RESPONSE_BYTES).toBeLessThanOrEqual(4_000_000);
  });

  it("název souboru z čísla dokladu je bezpečný", () => {
    expect(safeInvoiceFileStem("2026-0017")).toBe("2026-0017");
    expect(safeInvoiceFileStem("FV/2026/č.5")).toBe("FV_2026_c_5");
    expect(safeInvoiceFileStem("../../etc/passwd")).toBe("______etc_passwd");
    expect(safeInvoiceFileStem("")).toBe("doklad");
    expect(safeInvoiceFileStem("///", "doklad-x")).toBe("doklad-x");
  });
});

describe.skipIf(!localTestDbEnabled())("get_invoice_pdf a list_invoices proti izolovanému PostgreSQL", () => {
  const year = Number(todayIso().slice(0, 4));
  const today = todayIso();
  const created: string[] = [];

  async function newCompany(ico: string): Promise<Company> {
    await ensureDatabaseReady();
    const now = new Date().toISOString();
    const id = `pdf-${crypto.randomUUID()}`;
    created.push(id);
    await db.insert(companies).values({
      id,
      name: `PDF Test ${ico}`,
      ico,
      dic: `CZ${ico}`,
      street: "Karlínské náměstí 12",
      city: "Praha",
      zip: "186 00",
      registryNote: "Zapsána v OR u MS v Praze, oddíl C, vložka 123456",
      vatPayer: true,
      createdAt: now,
      updatedAt: now,
    });
    // Stejný prefix pro faktury i zálohy: obě řady dají stejné číslo (PDF-<rok>-0001).
    for (const docType of ["invoice", "proforma"]) {
      await db.insert(numberSequences).values({
        id: crypto.randomUUID(),
        companyId: id,
        docType,
        name: docType,
        prefix: "PDF-",
        year,
        nextNumber: 1,
        padding: 4,
        isDefault: true,
        createdAt: now,
      });
    }
    const [company] = await db.select().from(companies).where(eq(companies.id, id));
    return company!;
  }
  async function newKey(companyId: string) {
    const { rawKey, keyPrefix, keyHash } = generateApiKey();
    await db.insert(apiKeys).values({
      id: crypto.randomUUID(), companyId, name: "test", keyPrefix, keyHash, createdAt: new Date().toISOString(),
    });
    return rawKey;
  }
  /** Celá HTTP cesta /api/mcp: firmu určuje výhradně API klíč. */
  async function http(key: string, name: string, args: Record<string, unknown>) {
    const res = await POST(
      new Request("https://app.manymi.cz/api/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: "pdf-1", method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    expect(res.status).toBe(200);
    const raw = await res.text();
    const { result } = JSON.parse(raw) as { result: { isError?: boolean; content: Content } };
    return { isError: Boolean(result.isError), content: result.content, rawBytes: Buffer.byteLength(raw) };
  }
  async function issue(company: Company, args: Record<string, unknown> = {}) {
    const res = await callMcpTool(company, "create_invoice", {
      customerName: "Odběratel s.r.o.",
      customerStreet: "Jankovcova 1522/53",
      customerCity: "Praha 7",
      items: [{ description: "Konzultace", quantity: 3, unit: "den", unitPrice: 8000 }],
      action: "issue",
      ...args,
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    return JSON.parse(res.content[0].text ?? "{}") as { id: string; number: string };
  }
  async function list(company: Company, args: Record<string, unknown>) {
    const res = await callMcpTool(company, "list_invoices", args);
    expect(res.isError, res.content[0].text).toBeFalsy();
    return JSON.parse(res.content[0].text ?? "{}") as {
      count: number;
      invoices: Array<{ id: string; number: string; status: string } & Record<string, unknown>>;
    };
  }
  const ids = async (company: Company, args: Record<string, unknown>) =>
    (await list(company, args)).invoices.map((i) => i.id).sort();
  const sorted = (...v: string[]) => [...v].sort();

  afterAll(async () => {
    for (const id of created) await db.delete(companies).where(eq(companies.id, id));
  });

  it("přes API klíč vrátí PDF jen vlastní firmy; stejné číslo ve dvou firmách i u dvou typů dokladu", async () => {
    const a = await newCompany("08765430");
    const b = await newCompany("27082440");
    const keyA = await newKey(a.id);
    const keyB = await newKey(b.id);

    const invA = await issue(a, { duzp: `${year}-01-15` });
    const proformaA = await issue(a, { docType: "proforma" });
    const draftA = await callMcpTool(a, "create_invoice", {
      customerName: "Koncept s.r.o.", customerCity: "Praha", items: [{ description: "X", unitPrice: 100 }],
    });
    const draftId = JSON.parse(draftA.content[0].text ?? "{}").id as string;
    const invB = await issue(b);
    expect(invA.number).toBe(`PDF-${year}-0001`);
    expect(proformaA.number).toBe(invA.number);
    expect(invB.number).toBe(invA.number);

    // Jednotka se uloží tak, jak přišla (bod 3b).
    const [item] = await db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, invA.id));
    expect(item!.unit).toBe("den");

    // Podle id přes HTTP
    const byId = await http(keyA, "get_invoice_pdf", { id: invA.id });
    expect(byId.isError).toBe(false);
    const pdf = pdfFrom(byId.content);
    expect(pdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.resource.mimeType).toBe("application/pdf");
    expect(pdf.meta).toMatchObject({
      id: invA.id, number: invA.number, docType: "invoice", status: "issued",
      total: 29040, currency: "CZK", filename: `${invA.number}.pdf`, sizeBytes: pdf.bytes.byteLength,
    });
    expect(byId.rawBytes).toBeLessThanOrEqual(MAX_MCP_RESPONSE_BYTES);

    // Stejné číslo u faktury i zálohy: bez docType chyba, s docType správný doklad
    const ambiguous = await http(keyA, "get_invoice_pdf", { number: invA.number });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content[0].text).toMatch(/více dokladům \((invoice, proforma|proforma, invoice)\)/);
    const proformaPdf = await http(keyA, "get_invoice_pdf", { number: invA.number, docType: "proforma" });
    expect(pdfFrom(proformaPdf.content).meta).toMatchObject({ id: proformaA.id, docType: "proforma" });

    // Firma B se stejným číslem dostane svůj doklad, ne doklad firmy A
    const bByNumber = await http(keyB, "get_invoice_pdf", { number: invB.number });
    expect(pdfFrom(bByNumber.content).meta.id).toBe(invB.id);

    // Cizí id: stejná hláška jako neexistující doklad
    for (const args of [{ id: invA.id }, { id: proformaA.id }, { id: crypto.randomUUID() }]) {
      const res = await http(keyB, "get_invoice_pdf", args);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toBe("Doklad nebyl nalezen.");
    }

    // Koncept: PDF jako v aplikaci (vodotisk), status draft
    const draftPdf = pdfFrom((await http(keyA, "get_invoice_pdf", { id: draftId })).content);
    expect(draftPdf.meta.status).toBe("draft");
    expect(draftPdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");

    // Neplatný klíč se k nástroji vůbec nedostane
    const bad = await POST(
      new Request("https://app.manymi.cz/api/mcp", {
        method: "POST",
        headers: { authorization: "Bearer mnm_live_neplatny" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_invoice_pdf", arguments: { id: invA.id } } }),
      }),
    );
    expect(bad.status).toBe(401);
  }, 60000);

  it("list_invoices: stavy sent/partial/overdue/paid/cancelled, data, hledání a limit", async () => {
    const c = await newCompany("25596641");
    const sent = await issue(c, { duzp: `${year}-01-15`, customerName: "Alfa s.r.o." });
    const partial = await issue(c, { duzp: `${year}-02-10`, customerName: "Beta s.r.o." });
    const paid = await issue(c, { customerName: "Gama s.r.o." });
    const overdue = await issue(c, { customerName: "Delta s.r.o." });
    const cancelled = await issue(c, { customerName: "Epsilon s.r.o." });
    const draftRes = await callMcpTool(c, "create_invoice", {
      customerName: "Koncept s.r.o.", customerCity: "Praha", items: [{ description: "X", unitPrice: 100 }],
    });
    const draft = JSON.parse(draftRes.content[0].text ?? "{}").id as string;

    expect((await callMcpTool(c, "record_payment", { invoiceId: partial.id, amount: 1000 })).isError).toBeFalsy();
    expect((await callMcpTool(c, "record_payment", { invoiceId: paid.id, amount: 29040 })).isError).toBeFalsy();
    await db.update(invoices).set({ dueDate: addDaysIso(today, -5) }).where(and(eq(invoices.companyId, c.id), eq(invoices.id, overdue.id)));
    await db.update(invoices).set({ status: "cancelled" }).where(and(eq(invoices.companyId, c.id), eq(invoices.id, cancelled.id)));
    await db.update(invoices).set({ issueDate: `${year}-01-20` }).where(and(eq(invoices.companyId, c.id), eq(invoices.id, sent.id)));

    const issuedAll = sorted(sent.id, partial.id, paid.id, overdue.id);
    expect(await ids(c, {})).toEqual(sorted(...issuedAll, cancelled.id, draft));
    expect(await ids(c, { status: "draft" })).toEqual([draft]);
    expect(await ids(c, { status: "issued" })).toEqual(issuedAll);
    expect(await ids(c, { status: "cancelled" })).toEqual([cancelled.id]);
    expect(await ids(c, { status: "sent" })).toEqual([sent.id]);
    expect(await ids(c, { status: "partial" })).toEqual([partial.id]);
    expect(await ids(c, { status: "paid" })).toEqual([paid.id]);
    expect(await ids(c, { status: "overdue" })).toEqual([overdue.id]);

    expect(await ids(c, { issueDateFrom: `${year}-01-20`, issueDateTo: `${year}-01-20` })).toEqual([sent.id]);
    expect(await ids(c, { issueDateTo: `${year}-01-19` })).toEqual([]);
    expect(await ids(c, { duzpFrom: `${year}-02-01`, duzpTo: `${year}-02-28`, status: "partial" })).toEqual([partial.id]);
    expect(await ids(c, { duzpFrom: `${year}-02-01`, duzpTo: `${year}-02-28`, status: "paid" })).toEqual([]);
    expect(await ids(c, { duzpFrom: `${year}-01-15`, duzpTo: `${year}-01-15` })).toEqual([sent.id]);

    // Hledání a limit se kombinují s filtry
    expect(await ids(c, { search: "beta" })).toEqual([partial.id]);
    expect(await ids(c, { search: "s.r.o.", status: "issued", limit: 2 })).toHaveLength(2);
    const limited = await list(c, { status: "issued", limit: 3 });
    expect(limited.count).toBe(3);

    // Měnová pole: subtotal/total v měně dokladu, *Czk v Kč (u CZK shodné)
    const [row] = (await list(c, { status: "paid" })).invoices;
    expect(row).toMatchObject({ currency: "CZK", subtotal: 24000, vatTotal: 5040, total: 29040, totalCzk: 29040, status: "paid" });
  }, 60000);
});
