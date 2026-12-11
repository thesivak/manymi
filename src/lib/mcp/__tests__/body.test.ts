import { describe, expect, it, vi } from "vitest";
import type { Company } from "@/db/schema";
import { POST } from "@/app/api/mcp/route";
import { MAX_MCP_BODY_BYTES, readBodyWithLimit } from "../body";

vi.mock("@/lib/mcp/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mcp/server")>()),
  authenticateMcpBearer: async () => ({ company: { id: "c1" } as Company, apiKeyId: "k1" }),
}));

const CHUNK = 64 * 1024;

/** Požadavek posílaný po částech bez Content-Length; počítá, kolik bajtů si server vyžádal. */
function streamed(bytes: Uint8Array, headers: Record<string, string> = {}) {
  const seen = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (seen.pulled >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(seen.pulled, seen.pulled + CHUNK));
      seen.pulled = Math.min(bytes.length, seen.pulled + CHUNK);
    },
  });
  const req = new Request("https://app.manymi.cz/api/mcp", {
    method: "POST", body, headers: { authorization: "Bearer k", ...headers }, duplex: "half",
  } as RequestInit);
  return { req, seen };
}
/** Platný `ping` doplněný mezerami na přesnou velikost. */
const ping = (size: number) => Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }).padEnd(size));

describe("MCP — limit velikosti požadavku", () => {
  it("tělo přesně na hranici projde, o bajt větší vrátí 413", async () => {
    const atLimit = await POST(streamed(ping(MAX_MCP_BODY_BYTES)).req);
    expect(atLimit.status).toBe(200);
    expect(await atLimit.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

    const over = streamed(ping(MAX_MCP_BODY_BYTES + 1));
    expect(over.req.headers.get("content-length")).toBeNull();
    const res = await POST(over.req);
    expect(res.status).toBe(413);
    expect((await res.json()).error.message).toMatch(/příliš velký/);
  });

  it("velké tělo přestane číst hned po překročení limitu, i s nepravdivým Content-Length", async () => {
    const { req, seen } = streamed(Buffer.alloc(3 * MAX_MCP_BODY_BYTES), { "content-length": "10" });
    expect((await POST(req)).status).toBe(413);
    expect(seen.pulled).toBeLessThanOrEqual(MAX_MCP_BODY_BYTES + 2 * CHUNK);
  });

  it("počítá bajty, ne znaky, a diakritiku rozdělenou mezi části složí správně", async () => {
    const text = `x${"ž".repeat(CHUNK)}`;
    const bytes = Buffer.from(text);
    expect(await readBodyWithLimit(streamed(bytes).req, bytes.length)).toBe(text);
    expect(await readBodyWithLimit(streamed(bytes).req, bytes.length - 1)).toBeNull();
  });

  it("neplatný JSON a prázdné tělo zůstávají chybou 400", async () => {
    expect((await POST(streamed(Buffer.from("{")).req)).status).toBe(400);
    expect((await POST(new Request("https://app.manymi.cz/api/mcp", { method: "POST", headers: { authorization: "Bearer k" } }))).status).toBe(400);
  });
});
