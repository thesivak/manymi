import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { cashRegisters, cashVouchers, payments } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { checkDailyCashLimit } from "@/lib/domain/cash-limit";
import { CnbRateError, resolveCnbQuoteForDate } from "@/lib/domain/cnb";
import { isRealIsoDate, todayIso } from "@/lib/domain/czech";
import { defaultVoucherSubjectToEet, resolveSubjectToEet } from "@/lib/domain/eet";
import { getClosedThroughDuzp, recordDocumentAudit } from "@/lib/domain/documents";
import { roundMinor } from "@/lib/domain/money";
import { allocateDocumentNumber, isUniqueViolation, NumberingError } from "@/lib/domain/numbering";
import { isOwnerRole, requireWriteAccess } from "@/lib/permissions";

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  let registers = await db
    .select()
    .from(cashRegisters)
    .where(eq(cashRegisters.companyId, ctx.activeCompany.id))
    .orderBy(asc(cashRegisters.createdAt));

  if (registers.length === 0 && (ctx.impersonating || !isOwnerRole(ctx.role))) {
    registers = [];
  } else if (registers.length === 0) {
    const id = crypto.randomUUID();
    await db.insert(cashRegisters).values({
      id,
      companyId: ctx.activeCompany.id,
      name: "Hlavní pokladna CZK",
      currency: "CZK",
      initialBalanceMinor: 0,
      isDefault: true,
      createdAt: new Date().toISOString(),
    });
    registers = await db
      .select()
      .from(cashRegisters)
      .where(eq(cashRegisters.companyId, ctx.activeCompany.id));
  }

  const [vouchers, allPayments] = await Promise.all([
    db
      .select()
      .from(cashVouchers)
      .where(eq(cashVouchers.companyId, ctx.activeCompany.id))
      .orderBy(desc(cashVouchers.issuedAt), desc(cashVouchers.createdAt)),
    db
      .select()
      .from(payments)
      .where(eq(payments.companyId, ctx.activeCompany.id))
      .orderBy(desc(payments.paidAt), desc(payments.createdAt)),
  ]);

  const balanceByReg = new Map<string, number>();
  for (const r of registers) balanceByReg.set(r.id, r.initialBalanceMinor);
  for (const v of vouchers) {
    if (v.status === "cancelled") continue;
    const cur = balanceByReg.get(v.cashRegisterId) ?? 0;
    balanceByReg.set(
      v.cashRegisterId,
      v.direction === "in" ? cur + v.amountMinor : cur - v.amountMinor,
    );
  }

  return NextResponse.json({
    registers: registers.map((r) => ({
      ...r,
      currentBalanceMinor: balanceByReg.get(r.id) ?? r.initialBalanceMinor,
    })),
    vouchers,
    payments: allPayments,
  });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Neplatný požadavek." }, { status: 400 });

  const now = new Date().toISOString();
  const today = todayIso();

  if (body.kind === "add_register") {
    const name = String(body.name ?? "").trim();
    if (!name) return NextResponse.json({ error: "Zadejte název pokladny." }, { status: 400 });
    const id = crypto.randomUUID();
    await db.insert(cashRegisters).values({
      id,
      companyId: ctx.activeCompany.id,
      name,
      currency: String(body.currency ?? "CZK").trim().toUpperCase(),
      initialBalanceMinor: Number(body.initialBalanceMinor) || 0,
      isDefault: false,
      createdAt: now,
    });
    return NextResponse.json({ id }, { status: 201 });
  }

  const registerId = String(body.cashRegisterId ?? "");
  const direction = body.direction === "out" ? "out" : "in";
  const amountMinor = Number(body.amountMinor);
  if (!registerId || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return NextResponse.json({ error: "Vyberte pokladnu a zadejte kladnou částku." }, { status: 400 });
  }

  const issuedAt =
    typeof body.issuedAt === "string" && isRealIsoDate(body.issuedAt) ? body.issuedAt : today;
  const requestedCurrency =
    typeof body.currency === "string" && body.currency.trim()
      ? body.currency.trim().toUpperCase()
      : null;

  const vatRate =
    Number(body.vatRate) === 21 || Number(body.vatRate) === 12 ? Number(body.vatRate) : 0;
  const subtotalMinor =
    vatRate > 0 ? roundMinor((amountMinor * 100) / (100 + vatRate)) : amountMinor;
  const vatMinor = amountMinor - subtotalMinor;

  const id = crypto.randomUUID();
  const docType = direction === "in" ? "cash_in" : "cash_out";

  try {
    const number = await db.transaction(async (tx) => {
      const [register] = await tx
        .select()
        .from(cashRegisters)
        .where(
          and(
            eq(cashRegisters.id, registerId),
            eq(cashRegisters.companyId, ctx.activeCompany.id),
          ),
        )
        .for("update");
      if (!register) {
        throw new NumberingError("Pokladna nenalezena.", 404);
      }

      const regCurrency = register.currency.trim().toUpperCase();
      if (requestedCurrency && requestedCurrency !== regCurrency) {
        throw new NumberingError(
          `Měna pokladního dokladu (${requestedCurrency}) musí odpovídat měně pokladny (${regCurrency}).`,
          400,
        );
      }

      const closedThrough = await getClosedThroughDuzp(tx, ctx.activeCompany.id);
      if (closedThrough && issuedAt <= closedThrough) {
        throw new NumberingError(
          `Období do ${closedThrough} je účetně uzavřeno (uzávěrka). Pokladní doklad k datu ${issuedAt} nelze vystavit.`,
          409,
        );
      }

      const counterpartyName = String(body.counterpartyName ?? "").trim();
      // Interní převod banka ↔ pokladna smí označit pouze vlastník bez uvedené třetí protistrany
      // (brání obejití zákonného limitu 270 000 Kč dle § 4 zákona č. 254/2004 Sb.).
      if (body.isInternalTransfer !== undefined && typeof body.isInternalTransfer !== "boolean") {
        throw new NumberingError("Pole isInternalTransfer musí být logická hodnota (boolean).", 400);
      }
      const requestedInternal = body.isInternalTransfer === true;
      if (requestedInternal && (!isOwnerRole(ctx.role) || counterpartyName.length > 0)) {
        throw new NumberingError(
          "Interní převod (banka ↔ pokladna) může zaevidovat pouze vlastník a nesmí obsahovat protistranu.",
          400,
        );
      }
      const isInternalTransfer = requestedInternal;
      if (body.subjectToEet != null && typeof body.subjectToEet !== "boolean") {
        throw new NumberingError("Pole subjectToEet musí být logická hodnota (boolean).", 400);
      }
      if (isInternalTransfer && body.subjectToEet === true) {
        throw new NumberingError("Interní převod (banka ↔ pokladna) nepodléhá EET.", 400);
      }
      const eet = resolveSubjectToEet(
        body.subjectToEet as boolean | null | undefined,
        defaultVoucherSubjectToEet({ direction, isInternalTransfer, date: issuedAt }),
        issuedAt,
      );
      if (!eet.ok) throw new NumberingError(eet.error, 400);
      // § 4 zákona č. 254/2004 Sb.: denní agregovaný limit 270 000 Kč (i pro cizí měny, bez interních převodů)
      const cashCheck = await checkDailyCashLimit(tx, {
        companyId: ctx.activeCompany.id,
        date: issuedAt,
        amountMinor,
        currency: regCurrency,
        direction,
        counterpartyName,
        isInternalTransfer,
      });
      if (!cashCheck.ok) {
        throw new NumberingError(cashCheck.error, 400);
      }

      // Kontrola záporného zůstatku pokladny u výdajového dokladu (VPD)
      if (direction === "out") {
        const existingVouchers = await tx
          .select({
            direction: cashVouchers.direction,
            amountMinor: cashVouchers.amountMinor,
            status: cashVouchers.status,
          })
          .from(cashVouchers)
          .where(
            and(
              eq(cashVouchers.companyId, ctx.activeCompany.id),
              eq(cashVouchers.cashRegisterId, register.id),
            ),
          );
        let balance = register.initialBalanceMinor;
        for (const v of existingVouchers) {
          if (v.status === "cancelled") continue;
          balance += v.direction === "in" ? v.amountMinor : -v.amountMinor;
        }
        if (balance - amountMinor < 0) {
          throw new NumberingError(
            "Výdajový pokladní doklad nelze vystavit — pokladna nesmí klesnout do záporného zůstatku.",
            409,
          );
        }
      }

      // Pro cizí měnu pokladny uložíme datovaný kurz ČNB (nebo ruční kurz) ke dni dokladu
      let voucherExchangeRate = "1";
      let voucherExchangeRateAmount = 1;
      let voucherExchangeRateSource = regCurrency === "CZK" ? "czk" : "cnb";
      if (regCurrency !== "CZK") {
        const rawRate = body.exchangeRate !== undefined ? Number(String(body.exchangeRate).replace(",", ".")) : NaN;
        const rawAmt = body.exchangeRateAmount !== undefined ? Math.floor(Number(body.exchangeRateAmount)) : 1;
        if (Number.isFinite(rawRate) && rawRate > 0) {
          voucherExchangeRate = String(rawRate);
          voucherExchangeRateAmount = Number.isInteger(rawAmt) && rawAmt > 0 ? rawAmt : 1;
          voucherExchangeRateSource = "manual";
        } else {
          const quote = await resolveCnbQuoteForDate(regCurrency, issuedAt);
          voucherExchangeRate = quote.rate;
          voucherExchangeRateAmount = quote.amount;
          voucherExchangeRateSource = "cnb";
        }
      }

      const allocated = await allocateDocumentNumber(tx, {
        companyId: ctx.activeCompany.id,
        docType,
        issueDate: issuedAt,
      });

      await tx.insert(cashVouchers).values({
        id,
        companyId: ctx.activeCompany.id,
        cashRegisterId: registerId,
        number: allocated.number,
        direction,
        status: "active",
        amountMinor,
        vatRate,
        subtotalMinor,
        vatMinor,
        currency: regCurrency,
        exchangeRate: voucherExchangeRate,
        exchangeRateAmount: voucherExchangeRateAmount,
        exchangeRateSource: voucherExchangeRateSource,
        issuedAt,
        counterpartyName,
        description:
          String(body.description ?? "").trim() ||
          (isInternalTransfer
            ? direction === "in"
              ? "Dotace pokladny z banky (interní převod)"
              : "Odvod hotovosti do banky (interní převod)"
            : direction === "in"
              ? "Příjmový pokladní doklad"
              : "Výdajový pokladní doklad"),
        isInternalTransfer,
        subjectToEet: eet.value,
        createdAt: now,
      });

      await recordDocumentAudit(tx, {
        companyId: ctx.activeCompany.id,
        docKind: "cash_voucher",
        documentId: id,
        action: "issued",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "web",
        detail: { number: allocated.number, direction, amountMinor, currency: regCurrency },
        now,
      });

      return allocated.number;
    });

    return NextResponse.json({ id, number }, { status: 201 });
  } catch (err) {
    if (err instanceof NumberingError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof CnbRateError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (isUniqueViolation(err)) {
      return NextResponse.json(
        { error: "Pokladní doklad s tímto číslem už existuje." },
        { status: 409 },
      );
    }
    throw err;
  }
}

/**
 * Pokladní doklady se nemažou natvrdo (zachování souvislé číselné řady dle ZoÚ § 35),
 * ale stornují se s auditním záznamem.
 */
export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  const reason = (url.searchParams.get("reason") ?? "").trim() || "Stornováno uživatelem";
  if (!id) return NextResponse.json({ error: "Chybí id." }, { status: 400 });

  const now = new Date().toISOString();
  try {
    await db.transaction(async (tx) => {
      const [voucher] = await tx
        .select()
        .from(cashVouchers)
        .where(and(eq(cashVouchers.id, id), eq(cashVouchers.companyId, ctx.activeCompany.id)))
        .for("update");
      if (!voucher) throw new NumberingError("Pokladní doklad nenalezen.", 404);
      if (voucher.status === "cancelled") {
        throw new NumberingError("Pokladní doklad je již stornován.", 409);
      }

      const closedThrough = await getClosedThroughDuzp(tx, ctx.activeCompany.id);
      if (closedThrough && voucher.issuedAt <= closedThrough) {
        throw new NumberingError(
          `Období do ${closedThrough} je účetně uzavřeno (uzávěrka) — pokladní doklad nelze stornovat.`,
          409,
        );
      }

      // Storno příjmového dokladu nesmí dostat pokladnu do záporného zůstatku
      if (voucher.direction === "in") {
        const [register] = await tx
          .select()
          .from(cashRegisters)
          .where(
            and(
              eq(cashRegisters.id, voucher.cashRegisterId),
              eq(cashRegisters.companyId, ctx.activeCompany.id),
            ),
          )
          .for("update");
        if (register) {
          const allV = await tx
            .select({
              id: cashVouchers.id,
              direction: cashVouchers.direction,
              amountMinor: cashVouchers.amountMinor,
              status: cashVouchers.status,
            })
            .from(cashVouchers)
            .where(
              and(
                eq(cashVouchers.companyId, ctx.activeCompany.id),
                eq(cashVouchers.cashRegisterId, register.id),
              ),
            );
          let balance = register.initialBalanceMinor;
          for (const v of allV) {
            if (v.status === "cancelled" || v.id === voucher.id) continue;
            balance += v.direction === "in" ? v.amountMinor : -v.amountMinor;
          }
          if (balance < 0) {
            throw new NumberingError(
              "Příjmový pokladní doklad nelze stornovat — zůstatek pokladny by klesl pod nulu.",
              409,
            );
          }
        }
      }

      await tx
        .update(cashVouchers)
        .set({
          status: "cancelled",
          cancelledAt: now,
          cancelReason: reason,
        })
        .where(and(eq(cashVouchers.id, voucher.id), eq(cashVouchers.companyId, ctx.activeCompany.id)));
      await recordDocumentAudit(tx, {
        companyId: ctx.activeCompany.id,
        docKind: "cash_voucher",
        documentId: voucher.id,
        action: "cancelled",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "web",
        reason,
        now,
      });
    });

    return NextResponse.json({ ok: true, status: "cancelled" });
  } catch (err) {
    if (err instanceof NumberingError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof CnbRateError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
