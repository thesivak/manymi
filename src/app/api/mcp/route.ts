import { NextResponse } from "next/server";
import {
  isValidJsonRpcId,
  MAX_MCP_BODY_BYTES,
  readBodyWithLimit,
  serializeMcpResponse,
} from "@/lib/mcp/body";
import { MCP_BEARER_CHALLENGE } from "@/lib/mcp/connect";
import { reportInternalError } from "@/lib/mcp/db-error";
import { authenticateMcpBearer, handleMcpJsonRpc, MCP_PROTOCOL_VERSION, MCP_TOOLS } from "@/lib/mcp/server";

// MCP server Manymi (veřejně https://app.manymi.cz/mcp, middleware ho interně přepisuje sem).
// Jediný způsob přístupu je firemní API klíč `mnm_live_…` v hlavičce Authorization: Bearer.
// OAuth záměrně neinzerujeme: 401 nese jen prostou Bearer výzvu bez `resource_metadata`,
// aby klienti (Codex, mcp-remote) nespouštěli OAuth s callbackem na localhost.

type JsonRpcId = string | number | null;

function jsonRpcError(
  status: number,
  code: number,
  message: string,
  { headers, id = null }: { headers?: HeadersInit; id?: JsonRpcId } = {},
) {
  return NextResponse.json({ jsonrpc: "2.0", id, error: { code, message } }, { status, headers });
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** `id` požadavku, pokud ho jde z těla (s limitem velikosti) bezpečně vrátit; jinak null. */
async function readRequestId(req: Request): Promise<JsonRpcId> {
  const raw = await readBodyWithLimit(req, MAX_MCP_BODY_BYTES).catch(() => null);
  const id = raw ? (parseJson(raw) as { id?: unknown } | null)?.id : null;
  return isValidJsonRpcId(id) && id !== undefined ? id : null;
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
      { headers: { "WWW-Authenticate": MCP_BEARER_CHALLENGE } },
    );
  }

  let apiKey: Awaited<ReturnType<typeof authenticateMcpBearer>>;
  try {
    apiKey = await authenticateMcpBearer(header);
  } catch (err) {
    // Ověření klíče sahá do DB (a spouští migraci schématu). Výpadek není neplatný klíč.
    const message = reportInternalError("authenticate", err);
    return jsonRpcError(503, -32603, message, { id: await readRequestId(req) });
  }
  if (!apiKey) {
    return jsonRpcError(
      401,
      -32001,
      "Neplatný nebo zrušený API klíč. Vygenerujte nový v Manymi → Nastavení → MCP & API.",
      { headers: { "WWW-Authenticate": `${MCP_BEARER_CHALLENGE}, error="invalid_token"` } },
    );
  }

  const raw = await readBodyWithLimit(req, MAX_MCP_BODY_BYTES).catch(() => "");
  if (raw === null) {
    return jsonRpcError(413, -32600, "Požadavek je příliš velký (nejvýše 4 MB včetně přílohy v base64).");
  }
  const body = parseJson(raw) as Record<string, unknown> | null;
  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonRpcError(400, -32600, "Invalid JSON-RPC 2.0 request.");
  }
  if (!isValidJsonRpcId(body.id)) {
    return jsonRpcError(400, -32600, "Neplatné id požadavku (číslo, null, nebo text nejvýše 128 znaků).");
  }
  const response = await handleMcpJsonRpc(apiKey.company, body, { context: { apiKeyId: apiKey.apiKeyId } });
  if (response === null) {
    return new NextResponse(null, { status: 202 });
  }
  // Velikost se měří na skutečně odesílaných bajtech (limit odpovědi Vercelu 4,5 MB).
  return new NextResponse(serializeMcpResponse(response), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
