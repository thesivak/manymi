import { requireMcpAuth } from "@better-auth/mcp";
import { NextResponse } from "next/server";
import { auth } from "@/lib/better-auth";
import { resolveMcpOAuthContext } from "@/lib/mcp/oauth-auth";
import {
  authenticateMcpBearer,
  handleMcpJsonRpc,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
  type McpRequestOptions,
} from "@/lib/mcp/server";
import type { Company } from "@/db/schema";
import { MCP_RESOURCE, MCP_SCOPE_READ } from "@/lib/oauth-mcp";

// MCP server Manymi. Přijímá dva druhy přístupu:
// 1) OAuth 2.1 token (AI asistent připojený tlačítkem „Připojit“: Claude, ChatGPT, Grok…),
// 2) firemní API klíč `mnm_live_…` (ruční konfigurace klienta).
// Bez přihlášení vrací 401 s WWW-Authenticate (RFC 9728), podle kterého klient spustí OAuth.

const API_KEY_PREFIX = "mnm_";

function jsonRpcError(status: number, code: number, message: string) {
  return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code, message } }, { status });
}

async function dispatch(req: Request, company: Company, options: McpRequestOptions = {}) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonRpcError(400, -32600, "Invalid JSON-RPC 2.0 request.");
  }
  const response = await handleMcpJsonRpc(company, body, options);
  if (response === null) {
    return new NextResponse(null, { status: 202 });
  }
  return NextResponse.json(response);
}

const handleOAuth = requireMcpAuth(
  auth,
  async (req, claims) => {
    const ctx = await resolveMcpOAuthContext(
      claims,
      MCP_TOOLS.map((t) => t.name),
    );
    if (!ctx) {
      return jsonRpcError(
        403,
        -32001,
        "Přístup byl odvolán nebo už k firmě nemáte oprávnění. Připojte Manymi v asistentovi znovu.",
      );
    }
    return dispatch(req, ctx.company, { allowedTools: ctx.allowedTools });
  },
  { resource: MCP_RESOURCE, requiredScopes: [MCP_SCOPE_READ] },
);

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
    auth: "OAuth 2.1 (discovery: /.well-known/oauth-protected-resource) nebo Authorization: Bearer <manymi_api_key>",
    tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
  });
}

export async function POST(req: Request) {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";

  if (token.startsWith(API_KEY_PREFIX)) {
    const apiKey = await authenticateMcpBearer(header);
    if (!apiKey) {
      return jsonRpcError(
        401,
        -32001,
        "Neplatný nebo zrušený API klíč. Vygenerujte nový v Manymi → Nastavení → MCP & API.",
      );
    }
    return dispatch(req, apiKey.company);
  }

  return handleOAuth(req);
}
