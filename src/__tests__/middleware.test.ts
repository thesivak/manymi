import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import middleware from "@/middleware";

function call(url: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  const host = new URL(url).host;
  return middleware(new NextRequest(url, { method: init.method ?? "GET", headers: { host, ...init.headers } }));
}

describe("middleware — MCP na /mcp", () => {
  it.each(["GET", "POST"])("%s app.manymi.cz/mcp interně přepíše na /api/mcp, bez přesměrování a bez přihlášení", (method) => {
    const res = call("https://app.manymi.cz/mcp", {
      method,
      headers: { authorization: "Bearer mnm_live_test", "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(new URL(res.headers.get("x-middleware-rewrite")!).pathname).toBe("/api/mcp");
  });

  it("zachová query string při rewrite", () => {
    const res = call("https://app.manymi.cz/mcp?x=1");
    const target = new URL(res.headers.get("x-middleware-rewrite")!);
    expect(target.pathname).toBe("/api/mcp");
    expect(target.search).toBe("?x=1");
  });

  it("bez API klíče i bez session cookie nikdy nepošle /mcp na /sign-in", () => {
    const res = call("https://app.manymi.cz/mcp", { method: "POST" });
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-rewrite")).toContain("/api/mcp");
  });

  it("přepíše /mcp i na manymi.cz a localhostu (žádný redirect)", () => {
    for (const url of ["https://manymi.cz/mcp", "http://localhost:3000/mcp"]) {
      const res = call(url, { method: "POST" });
      expect(res.headers.get("location")).toBeNull();
      expect(new URL(res.headers.get("x-middleware-rewrite")!).pathname).toBe("/api/mcp");
    }
  });

  it("/api/mcp zůstává veřejné a bez CSRF kontroly (Bearer klíč, bez cookies)", () => {
    const res = call("https://app.manymi.cz/api/mcp", { method: "POST", headers: { origin: "https://example.com" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("/.well-known neposílá na přihlášení (klient dostane čistou 404 z Next, ne HTML přihlášení)", () => {
    const res = call("https://app.manymi.cz/.well-known/oauth-protected-resource/mcp");
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("ostatní stránky aplikace bez přihlášení dál posílá na /sign-in", () => {
    const res = call("https://app.manymi.cz/faktury");
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://app.manymi.cz/sign-in?next=%2Ffaktury");
  });

  it("podcesty /mcp/… nejsou MCP a chrání je přihlášení", () => {
    const res = call("https://app.manymi.cz/mcp/neco");
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("location")).toContain("/sign-in");
  });
});
