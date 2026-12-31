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
  invoicePdfDownload,
  invoicePdfLinksEnabled,
  invoicePdfTokenFromAuthorization,
  verifyInvoicePdfToken,
  type InvoicePdfDownload,
} from "@/lib/invoice-pdf-link";
import { invoicePdfContent } from "@/lib/mcp/invoice-pdf";
import { mcpToolResponseBytes } from "@/lib/mcp/body";
import { callMcpTool } from "@/lib/mcp/server";
import { streamBuffer } from "@/lib/pdf/stream-buffer";
import { localTestDbEnabled } from "./helpers/local-test-db";

// Přihlášení řídí test: výchozí stav „nikdo není přihlášený“ (podepsaný odkaz nesmí po cookie sáhnout).
const authState = vi.hoisted(() => ({ ctx: null as null | { activeCompany: { id: string } } }));
vi.mock("@/lib/auth", () => ({ getAuthContext: async () => authState.ctx }));

// Volitelně obří PDF (nad limitem nestreamované odpovědi Vercelu 4,5 MB).
const pdfState = vi.hoisted(() => ({ bigBytes: 0 }));
vi.mock("@/lib/pdf/invoice-pdf-loader", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/pdf/invoice-pdf-loader")>();
  return {
    ...original,
    buildStoredInvoicePdf: async (...args: Parameters<typeof original.buildStoredInvoicePdf>) => {
      if (pdfState.bigBytes > 0) {
        const big = Buffer.alloc(pdfState.bigBytes, 0x20);
        big.write("%PDF-1.7\n", 0, "latin1");
        return big;
      }
      return original.buildStoredInvoicePdf(...args);
    },
  };
});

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
    expect(token.startsWith("mpdf1.")).toBe(true);
    const [payload, sig] = token.slice("mpdf1.".length).split(".") as [string, string];
    const forgedPayload = Buffer.from(JSON.stringify({ c: "c2", i: "inv1", e: 9_999_999_999 })).toString("base64url");
    expect(verifyInvoicePdfToken(`mpdf1.${forgedPayload}.${sig}`, "inv1", now)).toBeNull();
    expect(verifyInvoicePdfToken(`mpdf1.${payload}.${sig.slice(0, -2)}AA`, "inv1", now)).toBeNull();
    expect(verifyInvoicePdfToken(`mpdf1.${payload}`, "inv1", now)).toBeNull();
    // Bez prefixu (např. API klíč) se token neověřuje vůbec.
    expect(verifyInvoicePdfToken(`${payload}.${sig}`, "inv1", now)).toBeNull();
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

  it("token nikdy není v URL (cesta ani query končí v logách): jen v hlavičce, curl a fragmentu", () => {
    const d = invoicePdfDownload({ companyId: "c1", invoiceId: "inv-1", filename: "FV-0001.pdf" });
    const parsed = new URL(d.url);
    expect(parsed.origin).toBe("https://app.manymi.cz");
    expect(parsed.pathname).toBe("/api/invoices/inv-1/pdf");
    expect([...parsed.searchParams.keys()]).toEqual(["download"]);
    const token = invoicePdfTokenFromAuthorization(d.headers.Authorization)!;
    expect(d.url).not.toContain(token);
    expect(verifyInvoicePdfToken(token, "inv-1")).toEqual({ companyId: "c1" });
    expect(d).toMatchObject({ method: "GET", expiresAt: expect.any(String) });
    expect(d.curl).toBe(`curl -fsS -H 'Authorization: Bearer ${token}' -o 'FV-0001.pdf' '${d.url}'`);
    // Pro prohlížeč: token až za #, který prohlížeč serveru neposílá.
    const browser = new URL(d.browserUrl);
    expect(browser.pathname).toBe("/stazeni-pdf/inv-1");
    expect(browser.search).toBe("");
    expect(browser.hash).toBe(`#${token}`);
  });

  it("hlavička Authorization: jen Bearer s prefixem mpdf1.", () => {
    expect(invoicePdfTokenFromAuthorization("Bearer mpdf1.a.b")).toBe("mpdf1.a.b");
    expect(invoicePdfTokenFromAuthorization("bearer   mpdf1.a.b ")).toBe("mpdf1.a.b");
    expect(invoicePdfTokenFromAuthorization("Bearer mnm_live_x")).toBeNull();
    expect(invoicePdfTokenFromAuthorization("Basic mpdf1.a.b")).toBeNull();
    expect(invoicePdfTokenFromAuthorization(null)).toBeNull();
  });
});

describe("streamované PDF", () => {
  it("rozdělí tělo na bloky a nic neztratí", async () => {
    const data = new Uint8Array(1000).map((_, i) => i % 251);
    const reader = streamBuffer(data, 300).getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(chunks.map((c) => c.byteLength)).toEqual([300, 300, 300, 100]);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(data));
    expect(await new Response(streamBuffer(new Uint8Array(0))).arrayBuffer()).toHaveProperty("byteLength", 0);
  });
});

describe("podepsaný odkaz na PDF — middleware", () => {
  const call = (url: string, method = "GET", authorization?: string) =>
    middleware(
      new NextRequest(url, {
        method,
        headers: { host: new URL(url).host, ...(authorization ? { authorization } : {}) },
      }),
    );
  const pdfAuth = "Bearer mpdf1.x.y";

  it("GET PDF s tokenem v hlavičce pustí bez cookie; token v URL ani jiný Bearer ne", () => {
    const withToken = call("https://app.manymi.cz/api/invoices/abc/pdf?download=1", "GET", pdfAuth);
    expect(withToken.headers.get("x-middleware-next")).toBe("1");
    expect(call("https://app.manymi.cz/api/invoices/abc/pdf").status).toBe(401);
    expect(call("https://app.manymi.cz/api/invoices/abc/pdf?token=mpdf1.x.y").status).toBe(401);
    expect(call("https://app.manymi.cz/api/invoices/abc/pdf", "GET", "Bearer mnm_live_abc").status).toBe(401);
    expect(call("https://app.manymi.cz/api/invoices/abc/pdf", "DELETE", pdfAuth).status).not.toBe(200);
    // Token neotevírá jiné cesty
    expect(call("https://app.manymi.cz/api/invoices/abc", "GET", pdfAuth).status).toBe(401);
    expect(call("https://app.manymi.cz/api/invoices/abc/isdoc", "GET", pdfAuth).status).toBe(401);
  });

  it("stránka pro stažení v prohlížeči je veřejná (token nese až fragment)", () => {
    expect(call("https://app.manymi.cz/stazeni-pdf/abc").headers.get("x-middleware-next")).toBe("1");
  });
});

describe("get_invoice_pdf — limit velikosti odpovědi", () => {
  const download: InvoicePdfDownload = {
    url: "https://app.manymi.cz/api/invoices/i/pdf?download=1",
    method: "GET",
    headers: { Authorization: "Bearer mpdf1.t.s" },
    expiresAt: "2026-12-31T08:15:00.000Z",
    curl: "curl …",
    browserUrl: "https://app.manymi.cz/stazeni-pdf/i#mpdf1.t.s",
  };
  const metadata = { id: "i", number: "1", download };
  const uri = "manymi://invoices/i/1.pdf";

  it("PDF pod limitem vloží, nad limitem vrátí jen metadata s odkazem, bez odkazu chybu", () => {
    const small = invoicePdfContent({ metadata, uri, pdfBase64: "QUJD", label: "PDF" });
    expect(small).toHaveLength(2);
    expect(JSON.parse(small[0]!.text!).pdfEmbedded).toBe(true);

    const budget = mcpToolResponseBytes(small) + 1000;
    const big = invoicePdfContent({ metadata, uri, pdfBase64: "A".repeat(5000), label: "PDF", budget });
    expect(big).toHaveLength(1);
    expect(JSON.parse(big[0]!.text!)).toMatchObject({ pdfEmbedded: false, download });

    expect(() =>
      invoicePdfContent({ metadata: { ...metadata, download: null }, uri, pdfBase64: "A".repeat(5000), label: "PDF X", budget }),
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
  const get = (url: string, id: string, headers: Record<string, string> = {}) =>
    GET(new Request(url, { headers }), { params: Promise.resolve({ id }) });
  const pdfUrl = (id: string) => `https://app.manymi.cz/api/invoices/${id}/pdf?download=1`;
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  afterAll(async () => {
    authState.ctx = null;
    pdfState.bigBytes = 0;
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
    expect(new Date(meta.download.expiresAt).getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(meta.download.url).toBe(pdfUrl(invA.id));
    expect(meta).not.toHaveProperty("downloadUrl");

    // Stažení tak, jak ho udělá agent: GET download.url s download.headers.
    const ok = await get(meta.download.url, invA.id, meta.download.headers);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/pdf");
    expect(ok.headers.get("content-disposition")).toMatch(/^attachment; filename="faktura-/);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");
    const bytes = Buffer.from(await ok.arrayBuffer());
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(bytes.byteLength).toBe(meta.sizeBytes);

    // Stejný token na jiný doklad téže firmy i cizí firmy → 403
    const token = invoicePdfTokenFromAuthorization(meta.download.headers.Authorization)!;
    for (const id of [invA2.id, invB.id]) {
      expect((await get(pdfUrl(id), id, bearer(token))).status).toBe(403);
    }
    // Token v query stringu se odmítá (skončil by v logách), i když je platný.
    const inQuery = await get(`${pdfUrl(invA.id)}&token=${encodeURIComponent(token)}`, invA.id);
    expect(inQuery.status).toBe(400);
    expect((await inQuery.json()).error).toMatch(/hlavičce Authorization/);
    // Platný podpis s firmou A na doklad firmy B (nelze získat přes MCP) → 404, doklad je vázaný na firmu
    const crossToken = createInvoicePdfToken({ companyId: a.id, invoiceId: invB.id }).token;
    const missing = await get(pdfUrl(invB.id), invB.id, bearer(crossToken));
    expect(missing.status).toBe(404);
    // I chybová odpověď podepsané cesty nese ochranné hlavičky.
    expect([missing.headers.get("cache-control"), missing.headers.get("referrer-policy"), missing.headers.get("x-robots-tag")]).toEqual([
      "no-store", "no-referrer", "noindex",
    ]);
    // Prošlý odkaz → 403
    const expired = createInvoicePdfToken({ companyId: a.id, invoiceId: invA.id, ttlSeconds: -1 }).token;
    expect((await get(pdfUrl(invA.id), invA.id, bearer(expired))).status).toBe(403);
    // Bez tokenu a bez přihlášení → 401
    expect((await get(pdfUrl(invA.id), invA.id)).status).toBe(401);

    // Původní stažení z aplikace přes přihlášenou session (bez tokenu) funguje dál, jen pro aktivní firmu.
    authState.ctx = { activeCompany: { id: a.id } };
    try {
      const viaSession = await get(`https://app.manymi.cz/api/invoices/${invA.id}/pdf`, invA.id);
      expect(viaSession.status).toBe(200);
      expect(viaSession.headers.get("content-disposition")).toMatch(/^inline; filename="faktura-/);
      expect(viaSession.headers.get("referrer-policy")).toBeNull();
      expect(Buffer.from(await viaSession.arrayBuffer()).subarray(0, 5).toString("latin1")).toBe("%PDF-");
      expect((await get(pdfUrl(invB.id), invB.id)).status).toBe(404);
      // Token má přednost před session: firmu určuje token, ne cookie.
      expect((await get(pdfUrl(invB.id), invB.id, bearer(crossToken))).status).toBe(404);
    } finally {
      authState.ctx = null;
    }
  }, 60000);

  it("PDF nad limitem Vercelu (4,5 MB) se v MCP nevloží a odkaz ho stáhne streamovaně", async () => {
    const a = await newCompany("25596641");
    const inv = await issue(a);
    pdfState.bigBytes = 6_000_000;
    try {
      const res = await callMcpTool(a, "get_invoice_pdf", { id: inv.id });
      expect(res.isError, res.content[0].text).toBeFalsy();
      expect(res.content).toHaveLength(1);
      const meta = JSON.parse(res.content[0].text!);
      expect(meta).toMatchObject({ pdfEmbedded: false, sizeBytes: 6_000_000 });

      const resp = await get(meta.download.url, inv.id, meta.download.headers);
      expect(resp.status).toBe(200);
      // Streamovaná odpověď: bez Content-Length, tělo po blocích.
      expect(resp.headers.get("content-length")).toBeNull();
      const reader = resp.body!.getReader();
      let chunks = 0;
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks += 1;
        total += value.byteLength;
      }
      expect(total).toBe(6_000_000);
      expect(chunks).toBeGreaterThan(1);
    } finally {
      pdfState.bigBytes = 0;
    }
  }, 60000);
});
