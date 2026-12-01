import { NextResponse } from "next/server";
import { z } from "zod";
import { authenticateMcpBearer } from "@/lib/mcp/server";
import { parseCsasEmail } from "@/lib/domain/csas-email";
import { ingestBankRows } from "@/lib/bank-service";
import { SettlementError } from "@/lib/domain/settlement";

const payload = z.object({
  from: z.string().max(320), subject: z.string().max(500),
  text: z.string().min(1).max(100_000), messageId: z.string().min(1).max(500),
});

/** Trusted mailbox bridge only: the existing company API key is mandatory. */
export async function POST(req: Request, context: { params: Promise<{ companyId: string }> }) {
  const auth = await authenticateMcpBearer(req.headers.get("authorization"));
  if (!auth) return NextResponse.json({ error: "Neplatný API klíč." }, { status: 401 });
  const { companyId } = await context.params;
  if (companyId !== auth.company.id) return NextResponse.json({ error: "API klíč patří jiné firmě." }, { status: 403 });
  // Read with a hard byte limit, including requests without Content-Length.
  const reader = req.body?.getReader();
  if (!reader) return NextResponse.json({ error: "Chybí obsah." }, { status: 400 });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 150_000) {
      await reader.cancel();
      return NextResponse.json({ error: "Oznámení je příliš velké." }, { status: 413 });
    }
    chunks.push(value);
  }
  let raw: unknown;
  try { raw = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return NextResponse.json({ error: "Neplatný JSON." }, { status: 400 }); }
  const parsed = payload.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "Neplatné oznámení." }, { status: 400 });
  let row;
  try { row = parseCsasEmail(parsed.data); }
  catch (err) { return NextResponse.json({ error: err instanceof Error ? err.message : "Neplatné oznámení." }, { status: 422 }); }
  try {
    const result = await ingestBankRows({
      companyId, creditedAccount: row.creditedAccount, rows: [row], source: "csas_email",
      sourceId: parsed.data.messageId, actor: `api_key:${auth.apiKeyId}`,
    });
    return NextResponse.json({ ok: true, ...result }, { status: result.imported ? 201 : 200 });
  } catch (err) {
    if (err instanceof SettlementError) return NextResponse.json({ error: err.message, ...(err.status === 404 ? { code: "bank_account_not_owned" } : {}) }, { status: err.status });
    throw err;
  }
}
