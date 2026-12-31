import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { db, ensureDatabaseReady } from "@/db";
import { companies, numberSequences, type Company } from "@/db/schema";
import { GET } from "@/app/api/invoices/[id]/pdf/route";
import middleware from "@/middleware";
import { todayIso } from "@/lib/domain/czech";
import {
  createInvoicePdfToken,
  INVOICE_PDF_LINK_TTL_SECONDS,
  invoicePdfDownloadUrl,
  invoicePdfLinksEnabled,
  verifyInvoicePdfToken,
} from "@/lib/invoice-pdf-link";
import { invoicePdfContent } from "@/lib/mcp/invoice-pdf";
import { mcpToolResponseBytes } from "@/lib/mcp/body";
import { callMcpTool } from "@/lib/mcp/server";
import { localTestDbEnabled } from "./helpers/local-test-db";

// Podepsaný odkaz nesmí nikdy sáhnout po cookie: přihlášení „neexistuje“.
vi.mock("@/lib/auth", () => ({ getAuthContext: async () => null }));

const SECRET = "test-secret-for-signed-pdf-links-0123456789";
let previousSecret: string | undefined;
beforeAll(() => {
  previousSecret = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = SECRET;
});
afterAll(() => {
  if (previousSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = previousSecret;
});

describe("podepsaný odkaz na PDF — token", () => {
  const now = Date.UTC(2026, 11, 31, 8, 0, 0);

  it("platí 15 minut jen pro svůj doklad a firmu", () => {
    const { token, expiresAt } = createInvoicePdfToken({ companyId: "c1", invoiceId: "inv1", nowMs: now });
    expect(INVOICE_PDF_LINK_TTL_SECONDS).toBe(900);
    expect(expiresAt).toBe(new Date(now + 900_000).toISOString());
    expect(verifyInvoicePdfToken(token, "inv1", now)).toEqual({ companyId: "c1" });
    expect(verifyInvoicePdfToken(token, "inv1", now + 899_000)).toEqual({ companyId: "c1" });
    expect(verifyInvoicePdfToken(token, "inv1", now + 900_000)).toBeNull();
    expect(verifyInvoicePdfToken(token, "inv2", now)).toBeNull();
  });

  it("odmítne podvržený podpis, payload i jiný tajný klíč", () => {
    const { token } = createInvoicePdfToken({ companyId: "c1", invoiceId: "inv1", nowMs: now });
    const [payload, sig] = token.split(".") as [string, string];
    const forgedPayload = Buffer.from(JSON.stringify({ c: "c2", i: "inv1", e: 9_999_999_999 })).toString("base64url");
    expect(verifyInvoicePdfToken(`${forgedPayload}.${sig}`, "inv1", now)).toBeNull();
    expect(verifyInvoicePdfToken(`${payload}.${sig.slice(0, -2)}AA`, "inv1", now)).toBeNull();
    expect(verifyInvoicePdfToken(`${payload}`, "inv1", now)).toBeNull();
    expect(verifyInvoicePdfToken("", "inv1", now)).toBeNull();
    expect(verifyInvoicePdfToken("x".repeat(5000), "inv1", now)).toBeNull();
    process.env.BETTER_AUTH_SECRET = "jiny-tajny-klic-0123456789-0123456789-xyz";
    try {
      expect(verifyInvoicePdfToken(token, "inv1", now)).toBeNull();
    } finally {
      process.env.BETTER_AUTH_SECRET = SECRET;
    }
  });

  it("bez tajného klíče se odkazy nepodepisují", () => {
    process.env.BETTER_AUTH_SECRET = "kratky";
    try {
      expect(invoicePdfLinksEnabled()).toBe(false);
      expect(() => createInvoicePdfToken({ companyId: "c", invoiceId: "i" })).toThrow(/BETTER_AUTH_SECRET/);
    } finally {
      process.env.BETTER_AUTH_SECRET = SECRET;
    }
    expect(invoicePdfLinksEnabled()).toBe(true);
  });

  it("odkaz míří na /api/invoices/:id/pdf aplikace", () => {
    const { url } = invoicePdfDownloadUrl({ companyId: "c1", invoiceId: "inv-1" });
    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://app.manymi.cz");
    expect(parsed.pathname).toBe("/api/invoices/inv-1/pdf");
    expect(parsed.searchParams.get("download")).toBe("1");
    expect(verifyInvoicePdfToken(parsed.searchParams.get("token")!, "inv-1")).toEqual({ companyId: "c1" });
  });
});

describe("podepsaný odkaz na PDF — middleware", () => {
  const call = (url: string, method = "GET") =>
    middleware(new NextRequest(url, { method, headers: { host: new URL(url).host } }));

  it("GET PDF s tokenem pustí bez cookie, bez tokenu vrátí 401, zápis s tokenem neprojde", () => {
    const withToken = call("https://app.manymi.cz/api/invoices/abc/pdf?token=x.y");
    expect(withToken.headers.get("x-middleware-next")).toBe("1");
    expect(call("https://app.manymi.cz/api/invoices/abc/pdf").status).toBe(401);
    expect(call("https://app.manymi.cz/api/invoices/abc/pdf?token=x.y", "DELETE").status).not.toBe(200);
    // Token neotevírá jiné cesty
    expect(call("https://app.manymi.cz/api/invoices/abc?token=x.y").status).toBe(401);
    expect(call("https://app.manymi.cz/api/invoices/abc/isdoc?token=x.y").status).toBe(401);
  });
});

describe("get_invoice_pdf — limit velikosti odpovědi", () => {
  const metadata = { id: "i", number: "1", downloadUrl: "https://app.manymi.cz/api/invoices/i/pdf?token=t" };
  const uri = "manymi://invoices/i/1.pdf";

  it("PDF pod limitem vloží, nad limitem vrátí jen metadata s odkazem, bez odkazu chybu", () => {
    const small = invoicePdfContent({ metadata, uri, pdfBase64: "QUJD", label: "PDF" });
    expect(small).toHaveLength(2);
    expect(JSON.parse(small[0]!.text!).pdfEmbedded).toBe(true);

    const budget = mcpToolResponseBytes(small) + 10;
    const big = invoicePdfContent({ metadata, uri, pdfBase64: "A".repeat(100), label: "PDF", budget });
    expect(big).toHaveLength(1);
    expect(JSON.parse(big[0]!.text!)).toMatchObject({ pdfEmbedded: false, downloadUrl: metadata.downloadUrl });

    expect(() =>
      invoicePdfContent({ metadata: { ...metadata, downloadUrl: null }, uri, pdfBase64: "A".repeat(100), label: "PDF X", budget }),
    ).toThrow(/PDF X je pro MCP příliš velké/);
  });
});

describe.skipIf(!localTestDbEnabled())("podepsaný odkaz na PDF proti izolovanému PostgreSQL", () => {
  const created: string[] = [];
  const year = Number(todayIso().slice(0, 4));

  async function newCompany(ico: string): Promise<Company> {
    await ensureDatabaseReady();
    const now = new Date().toISOString();
    const id = `link-${crypto.randomUUID()}`;
    created.push(id);
    await db.insert(companies).values({
      id, name: `Odkaz ${ico}`, ico, dic: `CZ${ico}`, street: "Karlínské náměstí 12", city: "Praha", zip: "186 00",
      registryNote: "Zapsána v OR u MS v Praze, oddíl C, vložka 123456", vatPayer: true, createdAt: now, updatedAt: now,
    });
    await db.insert(numberSequences).values({
      id: crypto.randomUUID(), companyId: id, docType: "invoice", name: "Faktury", prefix: "OD-", year,
      nextNumber: 1, padding: 4, isDefault: true, createdAt: now,
    });
    const [company] = await db.select().from(companies).where(eq(companies.id, id));
    return company!;
  }
  async function issue(company: Company) {
    const res = await callMcpTool(company, "create_invoice", {
      customerName: "Odběratel s.r.o.", customerStreet: "Jankovcova 1522/53", customerCity: "Praha 7",
      items: [{ description: "Konzultace", quantity: 1, unitPrice: 1000 }], action: "issue",
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    return JSON.parse(res.content[0].text!) as { id: string; number: string };
  }
  const get = (url: string, id: string) => GET(new Request(url), { params: Promise.resolve({ id }) });

  afterAll(async () => {
    for (const id of created) await db.delete(companies).where(eq(companies.id, id));
  });

  it("get_invoice_pdf vrátí blob i odkaz; odkaz stáhne PDF bez cookie jen pro svůj doklad", async () => {
    const a = await newCompany("08765430");
    const b = await newCompany("27082440");
    const invA = await issue(a);
    const invA2 = await issue(a);
    const invB = await issue(b);

    const res = await callMcpTool(a, "get_invoice_pdf", { id: invA.id });
    expect(res.isError).toBeFalsy();
    const meta = JSON.parse(res.content[0].text!);
    expect(meta).toMatchObject({ pdfEmbedded: true, mimeType: "application/pdf" });
    expect(res.content[1]).toMatchObject({ type: "resource", resource: { mimeType: "application/pdf" } });
    expect(new Date(meta.downloadUrlExpiresAt).getTime() - Date.now()).toBeGreaterThan(14 * 60_000);

    const ok = await get(meta.downloadUrl, invA.id);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/pdf");
    expect(ok.headers.get("content-disposition")).toMatch(/^attachment; filename="faktura-/);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");
    const bytes = Buffer.from(await ok.arrayBuffer());
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(bytes.byteLength).toBe(meta.sizeBytes);

    // Stejný token na jiný doklad téže firmy i cizí firmy → 403
    const token = new URL(meta.downloadUrl).searchParams.get("token")!;
    for (const id of [invA2.id, invB.id]) {
      const other = await get(`https://app.manymi.cz/api/invoices/${id}/pdf?token=${encodeURIComponent(token)}`, id);
      expect(other.status).toBe(403);
    }
    // Platný podpis s firmou A na doklad firmy B (nelze získat přes MCP) → 404, doklad je vázaný na firmu
    const crossToken = createInvoicePdfToken({ companyId: a.id, invoiceId: invB.id }).token;
    expect((await get(`https://app.manymi.cz/api/invoices/${invB.id}/pdf?token=${encodeURIComponent(crossToken)}`, invB.id)).status).toBe(404);
    // Prošlý odkaz → 403
    const expired = createInvoicePdfToken({ companyId: a.id, invoiceId: invA.id, ttlSeconds: -1 }).token;
    expect((await get(`https://app.manymi.cz/api/invoices/${invA.id}/pdf?token=${encodeURIComponent(expired)}`, invA.id)).status).toBe(403);
    // Bez tokenu a bez přihlášení → 401
    expect((await get(`https://app.manymi.cz/api/invoices/${invA.id}/pdf`, invA.id)).status).toBe(401);
  }, 60000);
});
