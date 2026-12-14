/**
 * Nejvyšší velikost těla MCP požadavku. Příloha 2 MB má v base64 asi 2,8 MB, zbytek je rezerva
 * na ostatní argumenty; Vercel sám odmítá těla nad 4,5 MB.
 */
export const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Rozpočet celé serializované JSON-RPC odpovědi (např. `get_invoice_pdf` s PDF v base64).
 * Vercel odmítá odpovědi nad 4,5 MB; 4 000 000 bajtů nechává rezervu na hlavičky a kódování.
 * PDF tak smí mít zhruba 2,9 MB (base64 přidá třetinu).
 */
export const MAX_MCP_RESPONSE_BYTES = 4_000_000;

/** Nejdelší `id` požadavku, se kterým rozpočet počítá (delší id route stejně nevrací). */
const MAX_JSONRPC_ID_CHARS = 128;

/**
 * Velikost odpovědi `{"jsonrpc":"2.0","id":…,"result":{"content":…}}` v bajtech UTF-8,
 * jak ji pošle `/api/mcp` (NextResponse.json), s nejdelším povoleným textovým id.
 */
export function mcpToolResponseBytes(content: unknown): number {
  return Buffer.byteLength(
    JSON.stringify({ jsonrpc: "2.0", id: "x".repeat(MAX_JSONRPC_ID_CHARS), result: { content } }),
    "utf8",
  );
}

/**
 * Načte tělo požadavku nejvýše do `maxBytes`, jinak vrátí null. Počítá skutečně přijaté bajty,
 * takže platí i bez hlavičky Content-Length nebo s nepravdivou hodnotou.
 */
export async function readBodyWithLimit(req: Request, maxBytes: number): Promise<string | null> {
  if (Number(req.headers.get("content-length")) > maxBytes) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}
