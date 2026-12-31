import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth";
import { DocumentDomainError } from "@/lib/domain/documents";
import { updateVatClassification } from "@/lib/domain/vat-classification-update";
import { requireWriteAccess } from "@/lib/permissions";

const codeList = z.array(z.string().trim().nullable().transform((v) => v || null)).max(1000);
const schema = z.object({
  direction: z.enum(["sale", "purchase"]),
  id: z.string().min(1),
  codes: codeList,
  previousCodes: codeList,
});

/** Oprava členění DPH vystaveného dokladu nebo nákupu. Částky ani daň se nemění. */
export async function PATCH(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Neplatný požadavek." }, { status: 400 });
  try {
    const result = await updateVatClassification({
      company: ctx.activeCompany,
      direction: parsed.data.direction,
      documentId: parsed.data.id,
      codes: parsed.data.codes,
      previousCodes: parsed.data.previousCodes,
      actorUserId: ctx.userId,
      actorLabel: ctx.userEmail || "web",
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof DocumentDomainError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
