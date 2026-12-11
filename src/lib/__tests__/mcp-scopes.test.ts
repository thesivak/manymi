import { describe, expect, it } from "vitest";
import type { Company } from "@/db/schema";
import { handleMcpJsonRpc, MCP_TOOLS } from "@/lib/mcp/server";
import { MCP_READ_TOOLS, MCP_TOOLS_WRITE_SAFE, MCP_WRITE_TOOLS } from "@/lib/oauth-mcp";

const company = { id: "c1", name: "Test s.r.o." } as Company;
const readOnly = new Set(MCP_TOOLS.map((t) => t.name).filter(MCP_TOOLS_WRITE_SAFE));

describe("MCP oprávnění podle OAuth scopes", () => {
  it("každý nástroj je zařazený právě do čtení, nebo zápisu", () => {
    expect([...MCP_READ_TOOLS, ...MCP_WRITE_TOOLS].sort()).toEqual(MCP_TOOLS.map((t) => t.name).sort());
  });

  it("API klíč (bez omezení) vidí všechny nástroje", async () => {
    const res = (await handleMcpJsonRpc(company, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(res.result.tools).toHaveLength(MCP_TOOLS.length);
  });

  it("token jen pro čtení nevidí ani nespustí zapisovací nástroje", async () => {
    const list = (await handleMcpJsonRpc(
      company,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { allowedTools: readOnly },
    )) as { result: { tools: Array<{ name: string }> } };
    const names = list.result.tools.map((t) => t.name);
    for (const write of MCP_WRITE_TOOLS) expect(names).not.toContain(write);
    expect(names).toEqual(
      expect.arrayContaining(["list_invoices", "list_received_invoices", "get_received_invoice"]),
    );

    for (const name of MCP_WRITE_TOOLS) {
      const call = (await handleMcpJsonRpc(
        company,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } },
        { allowedTools: readOnly },
      )) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(call.result.isError, name).toBe(true);
      expect(call.result.content[0].text, name).toContain("manymi:write");
    }
  });
});
