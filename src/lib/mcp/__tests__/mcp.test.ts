import crypto from "node:crypto";
import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { apiKeys, companies, numberSequences, type Company } from "@/db/schema";
import { todayIso } from "@/lib/domain/czech";
import {
  authenticateMcpBearer,
  callMcpTool,
  generateApiKey,
  handleMcpJsonRpc,
  MCP_TOOLS,
} from "../server";

describe("MCP — validace argumentů (bez DB)", () => {
  // Validace proběhne před jakýmkoli dotazem do DB, stačí prázdná firma.
  const company = { id: "no-db", defaultVatRate: 21 } as Company;

  async function expectToolError(name: string, args: Record<string, unknown>, match: RegExp) {
    const res = await callMcpTool(company, name, args);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(match);
  }

  it("list_invoices odmítne neplatný limit a status", async () => {
    await expectToolError("list_invoices", { limit: 0 }, /limit/);
    await expectToolError("list_invoices", { limit: 101 }, /limit/);
    await expectToolError("list_invoices", { limit: 2.5 }, /limit/);
    await expectToolError("list_invoices", { limit: "10" }, /limit/);
    await expectToolError("list_invoices", { status: "unpaid" }, /status/);
  });

  it("create_invoice odmítne neznámou action místo vystavení", async () => {
    await expectToolError(
      "create_invoice",
      { action: "send", customerName: "X", items: [{ description: "A", unitPriceCzk: 1 }] },
      /action/,
    );
    await expectToolError(
      "create_invoice",
      { customerName: "X", items: [{ description: "A", unitPriceCzk: -5 }] },
      /unitPriceCzk/,
    );
    await expectToolError(
      "create_invoice",
      { customerName: "X", items: [{ description: "A", unitPriceCzk: 1, vatRate: 15 }] },
      /vatRate/,
    );
  });

  it("record_payment validuje částku, datum, způsob a měnu", async () => {
    const base = { invoiceId: "x" };
    await expectToolError("record_payment", { ...base, amountCzk: 0 }, /kladné/);
    await expectToolError("record_payment", { ...base, amountCzk: -10 }, /kladné/);
    await expectToolError("record_payment", { ...base, amountCzk: 10.001 }, /desetinná/);
    await expectToolError("record_payment", { ...base, amountCzk: 10, paidAt: "2026-02-30" }, /paidAt/);
    await expectToolError("record_payment", { ...base, amountCzk: 10, paidAt: "2999-01-01" }, /budoucnosti/);
    await expectToolError("record_payment", { ...base, amountCzk: 10, method: "crypto" }, /method/);
    await expectToolError(
      "record_payment",
      { ...base, amountCzk: 10, amount: 10 },
      /ne obojí/,
    );
    await expectToolError(
      "record_payment",
      { ...base, amountCzk: 10, currency: "EUR" },
      /currency/,
    );
  });
});

describe("Manymi MCP server (JSON-RPC 2.0 + Supabase)", () => {
  const hasPg = Boolean(process.env.DATABASE_URL?.startsWith("postgres"));

  it.skipIf(!hasPg)(
    "ověří Bearer klíč, initialize, tools/list, create_invoice, record_payment a dashboard",
    async () => {
      await ensureDatabaseReady();
      const now = new Date().toISOString();
      const year = Number(todayIso().slice(0, 4));
      const companyId = `mcp-co-${crypto.randomUUID()}`;
      const { rawKey, keyPrefix, keyHash } = generateApiKey();

      try {
        await db.insert(companies).values({
          id: companyId,
          name: "MCP Test Studio s.r.o.",
          ico: "08765430",
          dic: "CZ08765430",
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
          companyId,
          docType: "invoice",
          name: "Vydané faktury",
          prefix: "MCP-",
          year,
          nextNumber: 1,
          padding: 4,
          isDefault: true,
          createdAt: now,
        });

        await db.insert(apiKeys).values({
          id: crypto.randomUUID(),
          companyId,
          name: "Vitest MCP Key",
          keyPrefix,
          keyHash,
          createdAt: now,
        });

        // 1. Auth check: invalid rejected, valid accepted
        expect(await authenticateMcpBearer(null)).toBeNull();
        expect(await authenticateMcpBearer("Bearer invalid_token")).toBeNull();
        const auth = await authenticateMcpBearer(`Bearer ${rawKey}`);
        expect(auth?.company.id).toBe(companyId);

        const company = auth!.company;

        // 2. initialize
        const initRes = await handleMcpJsonRpc(company, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {},
        });
        expect((initRes?.result as Record<string, unknown>)?.serverInfo).toEqual({
          name: "manymi-mcp",
          version: "1.0.0",
        });

        // 3. tools/list
        const listRes = await handleMcpJsonRpc(company, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        });
        const listedTools = (listRes?.result as { tools: typeof MCP_TOOLS }).tools;
        expect(listedTools.length).toBe(MCP_TOOLS.length);
        expect(listedTools.map((t) => t.name)).toContain("get_invoice_pdf");

        // 4. create_invoice via MCP
        const createRes = await handleMcpJsonRpc(company, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "create_invoice",
            arguments: {
              action: "issue",
              customerName: "MCP Odběratel s.r.o.",
              customerStreet: "Jankovcova 1522/53",
              customerCity: "Praha 7",
              customerZip: "170 00",
              dueDays: 14,
              items: [
                { description: "Vývoj MCP rozhraní", quantity: 2, unit: "hod", unitPriceCzk: 2500, vatRate: 21 },
              ],
            },
          },
        });
        const created = JSON.parse(
          (createRes?.result as { content: Array<{ text: string }> }).content[0].text,
        );
        expect(created.number).toBe(`MCP-${year}-0001`);
        expect(created.status).toBe("issued");
        expect(created.totalCzk).toBe(6050);

        // 4b. bez action vzniká koncept (nikdy tiché vystavení)
        const draftRes = await handleMcpJsonRpc(company, {
          jsonrpc: "2.0",
          id: 31,
          method: "tools/call",
          params: {
            name: "create_invoice",
            arguments: {
              customerName: "MCP Koncept s.r.o.",
              items: [{ description: "Konzultace", unitPriceCzk: 1000, vatRate: 21 }],
            },
          },
        });
        const draft = JSON.parse(
          (draftRes?.result as { content: Array<{ text: string }> }).content[0].text,
        );
        expect(draft.status).toBe("draft");
        expect(draft.number).toMatch(/^KONCEPT-/);

        // 5a. přeplatek je odmítnut
        const overRes = await handleMcpJsonRpc(company, {
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: {
            name: "record_payment",
            arguments: { invoiceId: created.id, amountCzk: 7000 },
          },
        });
        expect((overRes?.result as { isError?: boolean }).isError).toBe(true);

        // 5. record_payment via MCP
        const payRes = await handleMcpJsonRpc(company, {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "record_payment",
            arguments: {
              invoiceId: created.id,
              amountCzk: 6050,
              note: "Uhrazeno přes MCP test",
            },
          },
        });
        const paid = JSON.parse(
          (payRes?.result as { content: Array<{ text: string }> }).content[0].text,
        );
        expect(paid.status).toBe("paid");
        expect(paid.remainingCzk).toBe(0);

        // 6. get_dashboard_summary via MCP
        const dashRes = await handleMcpJsonRpc(company, {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "get_dashboard_summary", arguments: {} },
        });
        const summary = JSON.parse(
          (dashRes?.result as { content: Array<{ text: string }> }).content[0].text,
        );
        expect(summary.thisMonth.totalCzk).toBe(6050);
        expect(summary.unpaid.count).toBe(0);
      } finally {
        await db.delete(companies).where(eq(companies.id, companyId));
      }
    },
    20000,
  );
});
