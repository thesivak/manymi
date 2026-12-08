import { NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { bankTransactions, invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { waitingMovementsForDocument } from "@/lib/domain/bank-matching";
import { todayIso } from "@/lib/domain/czech";
import {
  invoicePaymentEligibility,
  lockInvoice,
  recordInvoicePayment,
  SettlementError,
} from "@/lib/domain/settlement";
import { requireWriteAccess } from "@/lib/permissions";

const bulkSchema = z.object({
  action: z.enum(["mark_paid", "clear_export_flag"]),
  ids: z.array(z.string().min(1)).min(1),
});

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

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
    return NextResponse.json(
      {
        error:
          "Příznak exportu do účetnictví nelze hromadně smazat — slouží jako součást auditní stopy a ochrany proti zpětnému stornu.",
      },
      { status: 409 },
    );
  }

  // Doklady, ke kterým už čeká nespárovaná platba se stejným VS, ručně neoznačíme — mají se spárovat s bankou.
  const waitingMovements = await db
    .select()
    .from(bankTransactions)
    .where(and(
      eq(bankTransactions.companyId, ctx.activeCompany.id),
      eq(bankTransactions.direction, "credit"),
      eq(bankTransactions.matchStatus, "unmatched"),
    ));
  const skippedForBank: string[] = [];

  let updatedCount = 0;
  for (const candidate of rows) {
    if (candidate.status !== "issued" || candidate.totalMinor <= candidate.paidMinor) continue;
    if (candidate.totalMinor > 0 && waitingMovementsForDocument(candidate, waitingMovements).length > 0) {
      skippedForBank.push(candidate.number);
      continue;
    }
    // Každá faktura zvlášť: zámek, kontrola zbývající částky, úhrada + alokace + přepočet.
    let paid = false;
    try {
      paid = await db.transaction(async (tx) => {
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
    } catch (err) {
      if (err instanceof SettlementError) {
        paid = false;
      } else {
        throw err;
      }
    }
    if (paid) updatedCount += 1;
  }

  return NextResponse.json({ ok: true, count: updatedCount, skippedForBank });
}
