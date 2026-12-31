/** Velikost jednoho bloku streamovaného PDF. */
export const PDF_STREAM_CHUNK_BYTES = 256 * 1024;

/**
 * Tělo odpovědi jako stream po blocích. Nestreamované odpovědi Vercel Functions mají strop
 * 4,5 MB (FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE); streamovaná odpověď se do něj nepočítá,
 * takže velké PDF (které už nejde vložit do odpovědi MCP) se stáhne i přes odkaz.
 */
export function streamBuffer(
  data: Uint8Array,
  chunkBytes = PDF_STREAM_CHUNK_BYTES,
): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkBytes, data.byteLength);
      controller.enqueue(data.slice(offset, end));
      offset = end;
    },
  });
}
