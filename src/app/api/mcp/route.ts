import { NextResponse } from "next/server";
import { MCP_BEARER_CHALLENGE } from "@/lib/mcp/connect";
import { authenticateMcpBearer, handleMcpJsonRpc, MCP_PROTOCOL_VERSION, MCP_TOOLS } from "@/lib/mcp/server";

// MCP server Manymi (veřejně https://app.manymi.cz/mcp, middleware ho interně přepisuje sem).
// Jediný způsob přístupu je firemní API klíč `mnm_live_…` v hlavičce Authorization: Bearer.
// OAuth záměrně neinzerujeme: 401 nese jen prostou Bearer výzvu bez `resource_metadata`,
// aby klienti (Codex, mcp-remote) nespouštěli OAuth s callbackem na localhost.

function jsonRpcError(status: number, code: number, message: string, headers?: HeadersInit) {
  return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code, message } }, { status, headers });
}

export async function GET(req: Request) {
  // Streamable HTTP: server neposílá SSE stream přes GET.
  if (req.headers.get("accept")?.includes("text/event-stream")) {
    return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
  }
  return NextResponse.json({
    name: "manymi-mcp",
    version: "1.0.0",
    protocolVersion: MCP_PROTOCOL_VERSION,
    transport: "streamable-http",
    auth: "Authorization: Bearer <manymi_api_key> (API klíč z Manymi → Nastavení → MCP & API)",
    tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
  });
}

export async function POST(req: Request) {
  const header = req.headers.get("authorization");
  const hasBearer = Boolean(header?.startsWith("Bearer ") && header.slice("Bearer ".length).trim());

  if (!hasBearer) {
    return jsonRpcError(
      401,
      -32001,
      "Chybí API klíč. Pošlete hlavičku Authorization: Bearer <API klíč> (Manymi → Nastavení → MCP & API).",
      { "WWW-Authenticate": MCP_BEARER_CHALLENGE },
    );
  }

  const apiKey = await authenticateMcpBearer(header);
  if (!apiKey) {
    return jsonRpcError(
      401,
      -32001,
      "Neplatný nebo zrušený API klíč. Vygenerujte nový v Manymi → Nastavení → MCP & API.",
      { "WWW-Authenticate": `${MCP_BEARER_CHALLENGE}, error="invalid_token"` },
    );
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonRpcError(400, -32600, "Invalid JSON-RPC 2.0 request.");
  }
  const response = await handleMcpJsonRpc(apiKey.company, body);
  if (response === null) {
    return new NextResponse(null, { status: 202 });
  }
  return NextResponse.json(response);
}
