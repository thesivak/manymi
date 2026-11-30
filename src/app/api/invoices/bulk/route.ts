import { NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { todayIso } from "@/lib/domain/czech";
import {
  invoicePaymentEligibility,
  lockInvoice,
  recordInvoicePayment,
} from "@/lib/domain/settlement";

const bulkSchema = z.object({
  action: z.enum(["mark_paid", "clear_export_flag"]),
  ids: z.array(z.string().min(1)).min(1),
});

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const body = await req.json().catch(() => null);
  const parsed = bulkSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Neplatný hromadný požadavek." }, { status: 400 });
  }

  const rows = await db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, ctx.activeCompany.id),
        inArray(invoices.id, parsed.data.ids),
      ),
    );

  const now = new Date().toISOString();
  const today = todayIso();

  if (parsed.data.action === "clear_export_flag") {
    await db
      .update(invoices)
      .set({ exportedAt: null, updatedAt: now })
      .where(
        and(
          eq(invoices.companyId, ctx.activeCompany.id),
          inArray(invoices.id, parsed.data.ids),
        ),
      );
    return NextResponse.json({ ok: true, count: rows.length });
  }

  let updatedCount = 0;
  for (const candidate of rows) {
    if (candidate.status !== "issued" || candidate.totalMinor <= candidate.paidMinor) continue;
    // Každá faktura zvlášť: zámek, kontrola zbývající částky, úhrada + alokace + přepočet.
    const paid = await db.transaction(async (tx) => {
      const inv = await lockInvoice(tx, ctx.activeCompany.id, candidate.id);
      if (!inv || inv.totalMinor <= 0) return false;
      const eligibility = invoicePaymentEligibility(inv);
      if (!eligibility.ok) return false;
      await recordInvoicePayment(tx, {
        companyId: ctx.activeCompany.id,
        invoice: inv,
        allocMinor: eligibility.remainingMinor,
        currency: inv.currency,
        paidAt: today,
        method: "bank_transfer",
        variableSymbol: inv.variableSymbol,
        note: "Hromadné označení jako zaplacené",
        now,
      });
      return true;
    });
    if (paid) updatedCount += 1;
  }

  return NextResponse.json({ ok: true, count: updatedCount });
}
