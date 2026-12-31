import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { bankTransactions, invoices, paymentAllocations } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { waitingMovementsForDocument } from "@/lib/domain/bank-matching";
import { checkDailyCashLimit } from "@/lib/domain/cash-limit";
import { todayIso } from "@/lib/domain/czech";
import { PAYMENT_CHANNELS, PAYMENT_METHODS } from "@/lib/domain/eet";
import {
  SettlementError,
  invoicePaymentEligibility,
  isValidIsoDate,
  lockInvoice,
  recordInvoicePayment,
  reverseInvoicePayment,
  validatePaymentAmount,
} from "@/lib/domain/settlement";
import { requireWriteAccess } from "@/lib/permissions";

const createPaymentSchema = z.object({
  amountMinor: z.number().int().positive("Částka úhrady musí být kladná."),
  paidAt: z
    .string()
    .refine(isValidIsoDate, "Neplatné datum úhrady.")
    .optional(),
  method: z.enum(PAYMENT_METHODS).default("bank_transfer"),
  channel: z.enum(PAYMENT_CHANNELS).nullable().optional(),
  /** Podléhá úhrada EET? Bez uvedení výchozí hodnota podle způsobu úhrady. */
  subjectToEet: z.boolean().nullable().optional(),
  note: z.string().trim().optional().default(""),
  /** Uživatel potvrdil, že úhradu chce zapsat ručně i přes čekající bankovní pohyb se stejným VS. */
  ignoreBankMovements: z.boolean().optional().default(false),
});

function settlementErrorResponse(err: unknown) {
  if (err instanceof SettlementError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  throw err;
}

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const { id } = await context.params;
  const body = await req.json().catch(() => null);
  const parsed = createPaymentSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná data úhrady." },
      { status: 400 },
    );
  }

  const companyId = ctx.activeCompany.id;
  const paidAt = parsed.data.paidAt ?? todayIso();

  // Ruční úhrada převodem, ke které už na účtu čeká nespárovaná platba: nabídneme spárování,
  // jinak by doklad měl úhradu bez pohybu a pohyb by zůstal viset.
  if (parsed.data.method === "bank_transfer" && !parsed.data.ignoreBankMovements) {
    const [doc] = await db
      .select({ currency: invoices.currency, variableSymbol: invoices.variableSymbol, totalMinor: invoices.totalMinor })
      .from(invoices)
      .where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
    if (doc && doc.totalMinor > 0) {
      const open = await db
        .select()
        .from(bankTransactions)
        .where(and(
          eq(bankTransactions.companyId, companyId),
          eq(bankTransactions.direction, "credit"),
          eq(bankTransactions.matchStatus, "unmatched"),
        ));
      const waiting = waitingMovementsForDocument(doc, open);
      if (waiting.length > 0) {
        return NextResponse.json(
          {
            error: "Na účtu čeká nespárovaná platba se stejným variabilním symbolem.",
            code: "unmatched_bank_movement",
            movements: waiting.map((m) => ({
              id: m.id, bookedAt: m.bookedAt, amountMinor: m.amountMinor, currency: m.currency,
              counterpartyName: m.counterpartyName, variableSymbol: m.variableSymbol,
            })),
          },
          { status: 409 },
        );
      }
    }
  }

  try {
    const result = await db.transaction(async (tx) => {
      const inv = await lockInvoice(tx, companyId, id);
      if (!inv) throw new SettlementError("Faktura nenalezena.", 404);

      const eligibility = invoicePaymentEligibility(inv);
      if (!eligibility.ok) throw new SettlementError(eligibility.error);
      const amountError = validatePaymentAmount(
        parsed.data.amountMinor,
        eligibility.remainingMinor,
        inv.currency,
      );
      if (amountError) throw new SettlementError(amountError);

      // § 4 zákona č. 254/2004 Sb.: denní součet hotovostních plateb vůči protistraně max. 270 000 Kč
      if (parsed.data.method === "cash") {
        let custName = "";
        let custIco = "";
        try {
          const parsedCust = JSON.parse(inv.customerSnapshotJson) as { name?: string; ico?: string };
          custName = parsedCust.name ?? "";
          custIco = parsedCust.ico ?? "";
        } catch {
          custName = "";
        }
        const cashCheck = await checkDailyCashLimit(tx, {
          companyId,
          date: paidAt,
          amountMinor: parsed.data.amountMinor,
          currency: inv.currency,
          direction: inv.totalMinor < 0 ? "out" : "in",
          counterpartyName: custName,
          counterpartyIco: custIco,
        });
        if (!cashCheck.ok) {
          throw new SettlementError(cashCheck.error, 400);
        }
      }

      return recordInvoicePayment(tx, {
        companyId,
        invoice: inv,
        allocMinor: parsed.data.amountMinor,
        currency: inv.currency,
        paidAt,
        method: parsed.data.method,
        channel: parsed.data.channel,
        subjectToEet: parsed.data.subjectToEet,
        variableSymbol: inv.variableSymbol,
        note: parsed.data.note,
      });
    });
    return NextResponse.json({ ok: true, ...result }, { status: 201 });
  } catch (err) {
    return settlementErrorResponse(err);
  }
}

export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;
  const { id } = await context.params;
  const url = new URL(req.url);
  const paymentId = url.searchParams.get("paymentId");
  if (!paymentId) {
    return NextResponse.json({ error: "Chybí paymentId." }, { status: 400 });
  }

  const companyId = ctx.activeCompany.id;

  try {
    const summary = await db.transaction(async (tx) => {
      const [inv] = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
      if (!inv) throw new SettlementError("Faktura nenalezena.", 404);

      // Úhrada musí být skutečně alokována k faktuře z URL.
      const [alloc] = await tx
        .select({ id: paymentAllocations.id })
        .from(paymentAllocations)
        .where(
          and(eq(paymentAllocations.paymentId, paymentId), eq(paymentAllocations.invoiceId, inv.id)),
        )
        .limit(1);
      if (!alloc) throw new SettlementError("Úhrada k této faktuře nenalezena.", 404);

      const { summaries } = await reverseInvoicePayment(tx, companyId, paymentId, undefined, {
        userId: ctx.userId,
        label: ctx.userEmail || "web",
      });
      return summaries.get(inv.id) ?? { paidMinor: 0, paidAt: null };
    });
    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    return settlementErrorResponse(err);
  }
}
