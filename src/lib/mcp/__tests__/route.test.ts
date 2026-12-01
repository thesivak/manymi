import { existsSync } from "node:fs";
import path from "node:path";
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
  };
});

const { GET, POST } = await import("@/app/api/mcp/route");
const { authenticateMcpBearer, MCP_TOOLS } = await import("@/lib/mcp/server");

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

  it("platný API klíč projde a vrátí všech 7 nástrojů", async () => {
    const res = await post({ authorization: `Bearer ${VALID_KEY}` });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(json.result.tools).toHaveLength(MCP_TOOLS.length);
    expect(MCP_TOOLS).toHaveLength(7);
  });

  it("GET popis endpointu neinzeruje OAuth ani well-known", async () => {
    const res = await GET(new Request("https://app.manymi.cz/api/mcp"));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/oauth|well-known/i);
    expect(JSON.parse(text).auth).toContain("Authorization: Bearer");
  });

  it("aplikace neobsluhuje OAuth discovery v kořeni domény", () => {
    const appDir = path.resolve(__dirname, "../../../app");
    for (const route of [
      ".well-known/oauth-protected-resource",
      ".well-known/oauth-authorization-server",
      ".well-known/openid-configuration",
    ]) {
      expect(existsSync(path.join(appDir, route)), route).toBe(false);
    }
    // Rewrite cíl existuje, /mcp jako samostatná route ne (obsluhuje ji middleware).
    expect(existsSync(path.join(appDir, "api/mcp/route.ts"))).toBe(true);
    expect(existsSync(path.join(appDir, "mcp"))).toBe(false);
  });
});
