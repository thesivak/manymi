import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Company } from "@/db/schema";

const VALID_KEY = "mnm_live_valid";

vi.mock("@/lib/mcp/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/server")>();
  return {
    ...actual,
    authenticateMcpBearer: vi.fn(async (header: string | null) =>
      header === `Bearer ${VALID_KEY}` ? { company: { id: "c1", name: "Test s.r.o." } as Company, apiKeyId: "k1" } : null,
    ),
    handleMcpJsonRpc: vi.fn(actual.handleMcpJsonRpc),
  };
});

const { GET, POST } = await import("@/app/api/mcp/route");
const { authenticateMcpBearer, handleMcpJsonRpc, MCP_TOOLS } = await import("@/lib/mcp/server");
const { MAX_MCP_RESPONSE_BYTES, mcpToolResponseBytes } = await import("@/lib/mcp/body");

function post(headers: Record<string, string>, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }) {
  return POST(
    new Request("https://app.manymi.cz/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

function expectNoOAuthDiscovery(res: Response) {
  const challenge = res.headers.get("www-authenticate") ?? "";
  expect(challenge).toMatch(/^Bearer realm="Manymi MCP"/);
  expect(challenge).not.toMatch(/resource_metadata|oauth|scope=/i);
}

describe("MCP route — jen API klíč, bez OAuth discovery", () => {
  beforeEach(() => vi.mocked(authenticateMcpBearer).mockClear());

  it("bez hlavičky Authorization vrátí 401 s prostou Bearer výzvou bez resource_metadata", async () => {
    const res = await post({});
    expect(res.status).toBe(401);
    expectNoOAuthDiscovery(res);
    expect(authenticateMcpBearer).not.toHaveBeenCalled();
  });

  it("neplatný klíč i OAuth JWT odmítne 401 invalid_token, opět bez resource_metadata", async () => {
    for (const token of ["mnm_live_revoked", "eyJhbGciOiJFZERTQSJ9.eyJhdWQiOiJ4In0.sig"]) {
      const res = await post({ authorization: `Bearer ${token}` });
      expect(res.status).toBe(401);
      expectNoOAuthDiscovery(res);
      expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    }
  });

  it("platný API klíč projde a vrátí všech 12 nástrojů", async () => {
    const res = await post({ authorization: `Bearer ${VALID_KEY}` });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(json.result.tools).toHaveLength(MCP_TOOLS.length);
    expect(MCP_TOOLS).toHaveLength(12);
  });

  it("GET popis endpointu neinzeruje OAuth ani well-known", async () => {
    const res = await GET(new Request("https://app.manymi.cz/api/mcp"));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/oauth|well-known/i);
    expect(JSON.parse(text).auth).toContain("Authorization: Bearer");
  });
});

describe("MCP route — id požadavku a rozpočet skutečné odpovědi", () => {
  const auth = { authorization: `Bearer ${VALID_KEY}` };
  const longEuroId = "€".repeat(128);

  it("odmítne id jiného typu nebo delší než 128 znaků, 128 znaků € projde", async () => {
    for (const id of ["x".repeat(129), "€".repeat(129), { a: 1 }, [1], true]) {
      const res = await post(auth, { jsonrpc: "2.0", id, method: "tools/list" });
      expect(res.status, JSON.stringify(id)).toBe(400);
      expect(((await res.json()) as { id: unknown }).id).toBeNull();
    }
    for (const id of [longEuroId, 7, null]) {
      const res = await post(auth, { jsonrpc: "2.0", id, method: "tools/list" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { id: unknown }).id).toEqual(id);
    }
  });

  it("odpověď přesně na rozpočtu projde, o bajt větší se nahradí chybou nástroje", async () => {
    const response = (textChars: number) => ({
      jsonrpc: "2.0",
      id: longEuroId,
      result: { content: [{ type: "text", text: "a".repeat(textChars) }] },
    });
    const overhead = Buffer.byteLength(JSON.stringify(response(0)), "utf8");
    const exact = MAX_MCP_RESPONSE_BYTES - overhead;

    vi.mocked(handleMcpJsonRpc).mockResolvedValueOnce(response(exact));
    const ok = await post(auth, { jsonrpc: "2.0", id: longEuroId, method: "tools/call", params: { name: "x" } });
    const okBody = await ok.text();
    expect(ok.status).toBe(200);
    expect(Buffer.byteLength(okBody, "utf8")).toBe(MAX_MCP_RESPONSE_BYTES);

    vi.mocked(handleMcpJsonRpc).mockResolvedValueOnce(response(exact + 1));
    const over = await post(auth, { jsonrpc: "2.0", id: longEuroId, method: "tools/call", params: { name: "x" } });
    expect(over.status).toBe(200);
    const json = (await over.json()) as { id: string; result: { isError: boolean; content: Array<{ text: string }> } };
    expect(json.id).toBe(longEuroId);
    expect(json.result.isError).toBe(true);
    expect(json.result.content[0].text).toMatch(/Odpověď je pro MCP příliš velká/);
  });

  it("odhad v nástroji je horní mez i pro nejhorší povolené id", () => {
    const content = [{ type: "text", text: "x" }];
    for (const id of [longEuroId, "\u0001".repeat(128), "😀".repeat(64), "x".repeat(128)]) {
      const actual = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result: { content } }), "utf8");
      expect(mcpToolResponseBytes(content)).toBeGreaterThanOrEqual(actual);
    }
  });
});
