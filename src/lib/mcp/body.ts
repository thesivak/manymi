/**
 * Nejvyšší velikost těla MCP požadavku. Příloha 2 MB má v base64 asi 2,8 MB, zbytek je rezerva
 * na ostatní argumenty; Vercel sám odmítá těla nad 4,5 MB.
 */
export const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Nejvyšší velikost PDF, které vrací `get_invoice_pdf`. Odpověď nese PDF v base64 (3 MB → 4 MB)
 * uvnitř JSON-RPC; Vercel odmítá i odpovědi nad 4,5 MB, takže větší PDF raději odmítneme
 * srozumitelnou chybou.
 */
export const MAX_MCP_PDF_BYTES = 3 * 1024 * 1024;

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
