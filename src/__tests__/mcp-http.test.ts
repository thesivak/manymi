import { describe, expect, it, vi } from "vitest";
import type { Company } from "@/db/schema";
import { appFetch, matchAppEntry } from "./helpers/app-fetch";

// HTTP úroveň: middleware + skutečné route handlery. Bez DB: API klíč a Better Auth jsou nahrazené.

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

// Better Auth jako „černá skříňka“, která by na cokoli (i na /.well-known) odpověděla 200 s metadaty
// OAuth serveru, jak to dělá plugin oauth-provider. Test tak ověří, že 404 vrací naše route, ne knihovna.
const betterAuthHandler = vi.hoisted(() =>
  vi.fn(async (req: Request) =>
    Response.json({
      issuer: "https://app.manymi.cz/api/auth",
      authorization_endpoint: "https://app.manymi.cz/api/auth/oauth2/authorize",
      path: new URL(req.url).pathname,
    }),
  ),
);
vi.mock("better-auth/next-js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("better-auth/next-js")>()),
  toNextJsHandler: () => ({ GET: betterAuthHandler, POST: betterAuthHandler }),
}));
vi.mock("@/lib/better-auth", () => ({
  auth: { api: { getSession: async () => null, signOut: async () => undefined } },
}));
vi.mock("@/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db")>()),
  ensureDatabaseReady: async () => undefined,
}));

const APP = "https://app.manymi.cz";

const DISCOVERY_PROBES = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource/api/mcp",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/mcp",
  "/.well-known/oauth-authorization-server/api/mcp",
  "/.well-known/oauth-authorization-server/api/auth",
  "/.well-known/openid-configuration",
  "/.well-known/openid-configuration/api/auth",
  "/mcp/.well-known/oauth-authorization-server",
  "/mcp/.well-known/openid-configuration",
  "/api/mcp/.well-known/oauth-authorization-server",
  "/api/auth/.well-known/oauth-authorization-server",
  "/api/auth/.well-known/openid-configuration",
  "/api/auth/.well-known/oauth-protected-resource",
];

function expectPlainBearerChallenge(res: Response) {
  const challenge = res.headers.get("www-authenticate") ?? "";
  expect(challenge).toMatch(/^Bearer realm="Manymi MCP"/);
  expect(challenge).not.toMatch(/resource_metadata|oauth|scope=/i);
}

const toolsList = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

describe("HTTP — OAuth discovery se nikde nepublikuje", () => {
  it.each(DISCOVERY_PROBES)("GET %s → 404 bez přesměrování", async (probe) => {
    for (const host of [APP, "https://manymi.cz"]) {
      betterAuthHandler.mockClear();
      const res = await appFetch(`${host}${probe}`);
      expect(res.status, `${host}${probe}`).toBe(404);
      expect(res.headers.get("location")).toBeNull();
      expect(betterAuthHandler).not.toHaveBeenCalled();
    }
  });

  it("přihlášení do aplikace přes /api/auth dál prochází do Better Auth", async () => {
    betterAuthHandler.mockClear();
    expect((await appFetch(`${APP}/api/auth/get-session`)).status).toBe(200);
    const signIn = await appFetch(`${APP}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify({ email: "a@b.cz", password: "x" }),
    });
    expect(signIn.status).toBe(200);
    expect(betterAuthHandler).toHaveBeenCalledTimes(2);
    expect(matchAppEntry("/api/auth/callback/google")?.file).toMatch(/api\/auth\/\[\.\.\.all\]\/route\.ts$/);
  });
});

describe.each(["/mcp", "/api/mcp"])("HTTP — MCP na %s (jen API klíč)", (mcpPath) => {
  const url = `${APP}${mcpPath}`;

  it("GET vrátí popis serveru bez zmínky o OAuth", async () => {
    const res = await appFetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    const text = await res.text();
    expect(JSON.parse(text).name).toBe("manymi-mcp");
    expect(text).not.toMatch(/oauth|well-known/i);
  });

  it("GET se SSE vrátí 405 (Streamable HTTP bez GET streamu)", async () => {
    const res = await appFetch(url, { headers: { accept: "text/event-stream" } });
    expect(res.status).toBe(405);
  });

  it("POST bez klíče → 401 s prostou Bearer výzvou, žádné přesměrování na přihlášení", async () => {
    const res = await appFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: toolsList });
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expectPlainBearerChallenge(res);
  });

  it("POST s neplatným klíčem nebo OAuth tokenem → 401 invalid_token bez resource_metadata", async () => {
    for (const token of ["mnm_live_revoked", "eyJhbGciOiJFZERTQSJ9.eyJhdWQiOiJ4In0.sig"]) {
      const res = await appFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: toolsList,
      });
      expect(res.status).toBe(401);
      expectPlainBearerChallenge(res);
      expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    }
  });

  it("POST s platným API klíčem vrátí 11 nástrojů", async () => {
    const res = await appFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${VALID_KEY}` },
      body: toolsList,
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { tools: unknown[] } };
    expect(json.result.tools).toHaveLength(11);
  });
});
