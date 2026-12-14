import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { companies, invoiceItems, invoices, numberSequences, type Company } from "@/db/schema";
import { todayIso } from "@/lib/domain/czech";
import { safeInvoiceFileStem } from "@/lib/pdf/invoice-pdf-loader";
import { MCP_READ_TOOLS } from "@/lib/oauth-mcp";
import { callMcpTool } from "../server";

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

  it("název souboru z čísla dokladu je bezpečný", () => {
    expect(safeInvoiceFileStem("2026-0017")).toBe("2026-0017");
    expect(safeInvoiceFileStem("FV/2026/č.5")).toBe("FV_2026_c_5");
    expect(safeInvoiceFileStem("../../etc/passwd")).toBe("______etc_passwd");
    expect(safeInvoiceFileStem("")).toBe("doklad");
    expect(safeInvoiceFileStem("///", "doklad-x")).toBe("doklad-x");
  });
});

describe("get_invoice_pdf a filtry list_invoices (Postgres)", () => {
  const hasPg = Boolean(process.env.DATABASE_URL?.startsWith("postgres"));

  it.skipIf(!hasPg)(
    "vrátí PDF podle id i čísla jen v rámci firmy klíče a filtruje list_invoices v SQL",
    async () => {
      await ensureDatabaseReady();
      const now = new Date().toISOString();
      const year = Number(todayIso().slice(0, 4));
      const companyA = `pdf-a-${crypto.randomUUID()}`;
      const companyB = `pdf-b-${crypto.randomUUID()}`;

      try {
        for (const [id, ico] of [
          [companyA, "08765430"],
          [companyB, "27082440"],
        ] as const) {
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
          await db.insert(numberSequences).values({
            id: crypto.randomUUID(),
            companyId: id,
            docType: "invoice",
            name: "Vydané faktury",
            prefix: "PDF-",
            year,
            nextNumber: 1,
            padding: 4,
            isDefault: true,
            createdAt: now,
          });
        }
        const [a] = await db.select().from(companies).where(eq(companies.id, companyA));
        const [b] = await db.select().from(companies).where(eq(companies.id, companyB));

        const create = async (args: Record<string, unknown>) => {
          const res = await callMcpTool(a!, "create_invoice", {
            customerName: "Odběratel s.r.o.",
            customerStreet: "Jankovcova 1522/53",
            customerCity: "Praha 7",
            items: [{ description: "Konzultace", quantity: 3, unit: "den", unitPrice: 8000 }],
            ...args,
          });
          expect(res.isError, res.content[0].text).toBeFalsy();
          return JSON.parse(res.content[0].text ?? "{}") as { id: string; number: string };
        };
        const issued = await create({ action: "issue", duzp: `${year}-01-15` });
        const issued2 = await create({ action: "issue", duzp: `${year}-02-10` });
        const draft = await create({});

        // Jednotka se uloží tak, jak přišla (bod 3b).
        const [item] = await db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, issued.id));
        expect(item!.unit).toBe("den");

        // Podle id
        const byId = await callMcpTool(a!, "get_invoice_pdf", { id: issued.id });
        expect(byId.isError).toBeFalsy();
        const pdf = pdfFrom(byId.content);
        expect(pdf.bytes.subarray(0, 4).toString("latin1")).toBe("%PDF");
        expect(pdf.resource.mimeType).toBe("application/pdf");
        expect(pdf.meta).toMatchObject({
          id: issued.id,
          number: issued.number,
          docType: "invoice",
          status: "issued",
          total: 29040,
          currency: "CZK",
          filename: `${issued.number}.pdf`,
          sizeBytes: pdf.bytes.byteLength,
        });
        expect(pdf.resource.uri).toContain(`${issued.number}.pdf`);

        // Podle čísla
        const byNumber = await callMcpTool(a!, "get_invoice_pdf", { number: issued2.number });
        expect(byNumber.isError).toBeFalsy();
        const pdf2 = pdfFrom(byNumber.content);
        expect(pdf2.meta.id).toBe(issued2.id);
        expect(pdf2.bytes.subarray(0, 4).toString("latin1")).toBe("%PDF");

        // Koncept: PDF jako v aplikaci (s vodotiskem), status draft
        const draftPdf = pdfFrom((await callMcpTool(a!, "get_invoice_pdf", { id: draft.id })).content);
        expect(draftPdf.meta.status).toBe("draft");
        expect(draftPdf.bytes.subarray(0, 4).toString("latin1")).toBe("%PDF");

        // Cizí firma: stejné „nenalezeno“ jako u neexistujícího dokladu
        await expectToolError(b!, "get_invoice_pdf", { id: issued.id }, /^Doklad nebyl nalezen\.$/);
        await expectToolError(b!, "get_invoice_pdf", { number: issued.number }, /^Doklad nebyl nalezen\.$/);
        await expectToolError(a!, "get_invoice_pdf", { id: crypto.randomUUID() }, /^Doklad nebyl nalezen\.$/);

        // list_invoices: datum vystavení posuneme přímo v DB, ať rozsah něco odfiltruje.
        await db
          .update(invoices)
          .set({ issueDate: `${year}-01-20` })
          .where(and(eq(invoices.companyId, companyA), eq(invoices.id, issued.id)));
        const list = async (args: Record<string, unknown>) => {
          const res = await callMcpTool(a!, "list_invoices", args);
          expect(res.isError, res.content[0].text).toBeFalsy();
          const body = JSON.parse(res.content[0].text ?? "{}") as {
            invoices: Array<{ id: string; status: string; subtotal: number; total: number; currency: string }>;
          };
          return body.invoices.map((i) => i.id).sort();
        };
        const sorted = (...ids: string[]) => [...ids].sort();

        expect(await list({})).toEqual(sorted(issued.id, issued2.id, draft.id));
        expect(await list({ status: "draft" })).toEqual([draft.id]);
        expect(await list({ status: "issued" })).toEqual(sorted(issued.id, issued2.id));
        expect(await list({ status: "sent" })).toEqual(sorted(issued.id, issued2.id));
        expect(await list({ status: "paid" })).toEqual([]);
        expect(await list({ status: "cancelled" })).toEqual([]);
        expect(await list({ issueDateFrom: `${year}-01-20`, issueDateTo: `${year}-01-20` })).toEqual([
          issued.id,
        ]);
        expect(await list({ issueDateTo: `${year}-01-19` })).toEqual([]);
        expect(await list({ duzpFrom: `${year}-02-01`, duzpTo: `${year}-02-28`, status: "issued" })).toEqual([
          issued2.id,
        ]);
        expect(await list({ duzpFrom: `${year}-01-15`, duzpTo: `${year}-01-15` })).toEqual([issued.id]);

        // Měnová pole: subtotal/total v měně dokladu, *Czk v Kč (u CZK shodné)
        const full = JSON.parse(
          (await callMcpTool(a!, "list_invoices", { status: "issued" })).content[0].text ?? "{}",
        ) as { invoices: Array<Record<string, unknown>> };
        expect(full.invoices[0]).toMatchObject({
          currency: "CZK",
          subtotal: 24000,
          vatTotal: 5040,
          total: 29040,
          totalCzk: 29040,
        });

        // Firma B nevidí nic z firmy A
        const other = JSON.parse((await callMcpTool(b!, "list_invoices", {})).content[0].text ?? "{}");
        expect(other.count).toBe(0);
      } finally {
        await db.delete(companies).where(eq(companies.id, companyA));
        await db.delete(companies).where(eq(companies.id, companyB));
      }
    },
    30000,
  );
});
