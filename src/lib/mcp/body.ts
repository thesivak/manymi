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

/** Nejdelší textové `id` požadavku (v UTF-16 znacích); delší route odmítne. */
export const MAX_JSONRPC_ID_CHARS = 128;

/** JSON-RPC id: číslo, null, chybí (notifikace), nebo text do MAX_JSONRPC_ID_CHARS znaků. */
export function isValidJsonRpcId(id: unknown): id is string | number | null | undefined {
  if (id === undefined || id === null) return true;
  if (typeof id === "number") return Number.isFinite(id);
  return typeof id === "string" && id.length <= MAX_JSONRPC_ID_CHARS;
}

/**
 * Horní odhad velikosti odpovědi nástroje ještě před odesláním (pro srozumitelnou chybu
 * nástroje): dosadí nejhorší povolené id — 128 řídicích znaků, které JSON zakóduje jako
 * `\u00XX` (6 bajtů za znak). Skutečnou odpověď měří serializeMcpResponse.
 */
export function mcpToolResponseBytes(content: unknown): number {
  return Buffer.byteLength(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "\u0001".repeat(MAX_JSONRPC_ID_CHARS),
      result: { content },
    }),
    "utf8",
  );
}

/**
 * Serializuje JSON-RPC odpověď. Pokud by skutečné UTF-8 bajty přesáhly rozpočet, vrátí místo
 * ní chybu nástroje se stejným id (malou), aby klient dostal srozumitelnou hlášku místo
 * odmítnuté odpovědi od Vercelu.
 */
export function serializeMcpResponse(
  response: Record<string, unknown>,
  budget = MAX_MCP_RESPONSE_BYTES,
): string {
  const json = JSON.stringify(response);
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes <= budget) return json;
  const mb = (n: number) => (n / 1_000_000).toLocaleString("cs-CZ", { maximumFractionDigits: 2 });
  return JSON.stringify({
    jsonrpc: "2.0",
    id: response.id ?? null,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: `Odpověď je pro MCP příliš velká (${mb(bytes)} MB, nejvýše ${mb(budget)} MB). Stáhněte dokument prosím z aplikace.`,
        },
      ],
    },
  });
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
