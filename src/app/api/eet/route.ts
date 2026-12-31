import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth";
import { isRealIsoDate, todayIso } from "@/lib/domain/czech";
import { SettlementError } from "@/lib/domain/settlement";
import { buildEetCsv, loadEetRecords, setSubjectToEet } from "@/lib/eet-records";
import { requireWriteAccess } from "@/lib/permissions";

/** Přehled úhrad podléhajících EET; `format=csv` stáhne tabulku. Volitelně `from` / `to` (YYYY-MM-DD včetně). */
export async function GET(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const params = new URL(req.url).searchParams;
  const from = params.get("from") || undefined;
  const to = params.get("to") || undefined;
  if ((from && !isRealIsoDate(from)) || (to && !isRealIsoDate(to))) {
    return NextResponse.json({ error: "Neplatné datum, použijte YYYY-MM-DD." }, { status: 400 });
  }
  const records = await loadEetRecords(ctx.activeCompany.id, { from, to });
  if (params.get("format") !== "csv") return NextResponse.json({ data: records });

  return new NextResponse(buildEetCsv(records), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="manymi-eet-${todayIso()}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}

const patchSchema = z.object({
  kind: z.enum(["payment", "sales_receipt", "cash_voucher"]),
  id: z.string().min(1),
  subjectToEet: z.boolean(),
});

export async function PATCH(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Neplatný požadavek." }, { status: 400 });
  try {
    await setSubjectToEet({
      companyId: ctx.activeCompany.id,
      ...parsed.data,
      actorUserId: ctx.userId,
      actorLabel: ctx.userEmail || "web",
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof SettlementError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
