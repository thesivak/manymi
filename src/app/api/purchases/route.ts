import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { payments, purchases } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { checkDailyCashLimit } from "@/lib/domain/cash-limit";
import { isRealIsoDate, todayIso } from "@/lib/domain/czech";
import {
  DocumentDomainError,
  getClosedThroughDuzp,
  recordDocumentAudit,
  resolveDocumentFx,
} from "@/lib/domain/documents";
import { calculateInvoiceTotals, type VatMode } from "@/lib/domain/money";
import {
  allocateDocumentNumber,
  isUniqueViolation,
  NumberingError,
} from "@/lib/domain/numbering";
import {
  SettlementError,
  materializeLegacyPurchasePaymentIfNeeded,
  nextPaidState,
  purchasePaymentEligibility,
  validatePaymentAmount,
} from "@/lib/domain/settlement";
import { type VatRegime } from "@/lib/domain/tax";
import { assertCompanyRefs, normalizeRefId, requireWriteAccess } from "@/lib/permissions";

export async function GET(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const docType = new URL(req.url).searchParams.get("docType");

  const list = await db
    .select()
    .from(purchases)
    .where(
      docType
        ? and(eq(purchases.companyId, ctx.activeCompany.id), eq(purchases.docType, docType))
        : eq(purchases.companyId, ctx.activeCompany.id),
    )
    .orderBy(desc(purchases.issueDate), desc(purchases.createdAt));

  return NextResponse.json({
    data: list.map((p) => ({
      ...p,
      supplier: JSON.parse(p.supplierSnapshotJson),
      items: JSON.parse(p.itemsJson),
    })),
  });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Neplatná data dokladu." }, { status: 400 });

  const today = todayIso();
  const now = new Date().toISOString();
  const docType = body.docType === "receipt" ? "receipt" : "received_invoice";
  const supplier = (body.supplier ?? {}) as Record<string, string>;
  const supplierName = (supplier.name ?? "").trim();
  if (!supplierName) {
    return NextResponse.json({ error: "Vyplňte dodavatele." }, { status: 400 });
  }
  const supplierId = normalizeRefId(body.supplierId);
  const invalidRef = await assertCompanyRefs(ctx.activeCompany.id, { contact: supplierId });
  if (invalidRef) return invalidRef;

  const rawItems = Array.isArray(body.items) ? body.items : [];
  const items =
    rawItems.length > 0
      ? rawItems.map((raw) => {
          const it = raw as Record<string, unknown>;
          return {
            description: String(it.description ?? body.description ?? "Nákup").trim(),
            quantityMilli: Math.max(1, Number(it.quantityMilli) || 1000),
            unit: String(it.unit ?? "ks"),
            unitPriceMinor: Number(it.unitPriceMinor) || 0,
            vatRate: Number(it.vatRate) === 0 || Number(it.vatRate) === 12 ? Number(it.vatRate) : 21,
          };
        })
      : [
          {
            description: String(body.description ?? "Nákup"),
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: Number(body.unitPriceMinor) || 0,
            vatRate: Number(body.vatRate) === 0 || Number(body.vatRate) === 12 ? Number(body.vatRate) : 21,
          },
        ];

  const validVatModes: VatMode[] = ["standard", "reverse_charge", "non_vat"];
  const validVatRegimes: VatRegime[] = [
    "domestic",
    "domestic_rc_92a",
    "eu_service_rc",
    "eu_goods_exempt",
    "export_goods_exempt",
    "third_country_service",
    "exempt_without_credit",
    "non_vat",
  ];
  const vatMode: VatMode = validVatModes.includes(body.vatMode as VatMode)
    ? (body.vatMode as VatMode)
    : "standard";
  if (
    body.vatRegime !== undefined &&
    body.vatRegime !== "" &&
    (typeof body.vatRegime !== "string" || !validVatRegimes.includes(body.vatRegime as VatRegime))
  ) {
    return NextResponse.json({ error: "Neplatný daňový režim nákupu." }, { status: 400 });
  }
  const vatRegime: VatRegime =
    typeof body.vatRegime === "string" && body.vatRegime
      ? (body.vatRegime as VatRegime)
      : vatMode === "reverse_charge"
        ? "domestic_rc_92a"
        : vatMode === "non_vat"
          ? "non_vat"
          : "domestic";

  const currency = typeof body.currency === "string" && body.currency.trim() ? body.currency.trim().toUpperCase() : "CZK";
  const issueDate =
    typeof body.issueDate === "string" && isRealIsoDate(body.issueDate)
      ? body.issueDate
      : today;
  const receivedDate =
    typeof body.receivedDate === "string" && isRealIsoDate(body.receivedDate)
      ? body.receivedDate
      : today;
  const duzp =
    typeof body.duzp === "string" && isRealIsoDate(body.duzp) ? body.duzp : issueDate;
  const dueDate =
    typeof body.dueDate === "string" && isRealIsoDate(body.dueDate)
      ? body.dueDate
      : issueDate;

  let fx;
  try {
    fx = await resolveDocumentFx({
      currency,
      duzp,
      exchangeRate: typeof body.exchangeRate === "string" || typeof body.exchangeRate === "number" ? body.exchangeRate : null,
      exchangeRateAmount: typeof body.exchangeRateAmount === "number" ? body.exchangeRateAmount : null,
      exchangeRateDate: typeof body.exchangeRateDate === "string" ? body.exchangeRateDate : null,
      exchangeRateSource: typeof body.exchangeRateSource === "string" ? body.exchangeRateSource : "cnb",
      strict: currency !== "CZK",
    });
  } catch (err) {
    if (err instanceof DocumentDomainError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  const totals = calculateInvoiceTotals({
    items,
    vatMode,
    vatRegime,
    roundToWhole: false,
    currency,
    exchangeRate: fx.rateNumeric,
    exchangeRateAmount: fx.amount,
  });

  const paymentMethod =
    typeof body.paymentMethod === "string" &&
    ["bank_transfer", "cash", "card"].includes(body.paymentMethod)
      ? body.paymentMethod
      : docType === "receipt"
        ? "card"
        : "bank_transfer";
  const paid = docType === "receipt" || Boolean(body.paid);
  const id = crypto.randomUUID();
  const requestedNumber = typeof body.number === "string" ? body.number.trim() : "";

  try {
    const number = await db.transaction(async (tx) => {
      const closedThrough = await getClosedThroughDuzp(tx, ctx.activeCompany.id);
      if (closedThrough && duzp <= closedThrough) {
        throw new NumberingError(
          `Období do ${closedThrough} je účetně uzavřeno (uzávěrka). Přijatý doklad k DUZP ${duzp} nelze zaevidovat.`,
          409,
        );
      }

      if (paid && paymentMethod === "cash") {
        const cashCheck = await checkDailyCashLimit(tx, {
          companyId: ctx.activeCompany.id,
          date: issueDate,
          amountMinor: totals.totalMinor,
          currency,
          direction: "out",
          counterpartyName: supplierName,
          counterpartyIco: supplier.ico,
        });
        if (!cashCheck.ok) {
          throw new NumberingError(cashCheck.error, 400);
        }
      }

      const allocated = await allocateDocumentNumber(tx, {
        companyId: ctx.activeCompany.id,
        docType,
        issueDate,
        requestedNumber,
      });

      await tx.insert(purchases).values({
        id,
        companyId: ctx.activeCompany.id,
        docType,
        number: allocated.number,
        externalNumber: typeof body.externalNumber === "string" ? body.externalNumber.trim() : "",
        supplierId,
        supplierSnapshotJson: JSON.stringify({
          name: supplierName,
          ico: supplier.ico ?? "",
          dic: supplier.dic ?? "",
          street: supplier.street ?? "",
          city: supplier.city ?? "",
          zip: supplier.zip ?? "",
        }),
        description: typeof body.description === "string" ? body.description.trim() : items[0].description,
        receivedDate,
        issueDate,
        duzp,
        dueDate,
        variableSymbol: typeof body.variableSymbol === "string" ? body.variableSymbol.trim() : "",
        paymentMethod,
        currency,
        exchangeRate: fx.rate,
        exchangeRateAmount: fx.amount,
        exchangeRateDate: fx.date || null,
        exchangeRateSource: fx.source,
        vatMode,
        vatRegime,
        status: "active",
        subtotalMinor: totals.subtotalMinor,
        vatTotalMinor: totals.vatTotalMinor,
        totalMinor: totals.totalMinor,
        subtotalCzkMinor: totals.subtotalCzkMinor,
        vatTotalCzkMinor: totals.vatTotalCzkMinor,
        totalCzkMinor: totals.totalCzkMinor,
        paidMinor: paid ? totals.totalMinor : 0,
        paidAt: paid ? issueDate : null,
        itemsJson: JSON.stringify(items),
        note: typeof body.note === "string" ? body.note : "",
        createdAt: now,
        updatedAt: now,
      });

      if (paid && totals.totalMinor > 0) {
        await tx.insert(payments).values({
          id: crypto.randomUUID(),
          companyId: ctx.activeCompany.id,
          direction: "out",
          amountMinor: totals.totalMinor,
          currency,
          paidAt: issueDate,
          method: paymentMethod,
          variableSymbol: typeof body.variableSymbol === "string" ? body.variableSymbol.trim() : "",
          purchaseId: id,
          note: `Úhrada nákupu ${allocated.number} (${supplierName})`,
          createdAt: now,
        });
      }

      await recordDocumentAudit(tx, {
        companyId: ctx.activeCompany.id,
        docKind: "purchase",
        documentId: id,
        action: "issued",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "web",
        detail: { number: allocated.number, docType, currency, totalMinor: totals.totalMinor },
        now,
      });

      return allocated.number;
    });

    return NextResponse.json({ id, number }, { status: 201 });
  } catch (err) {
    if (err instanceof NumberingError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (isUniqueViolation(err)) {
      return NextResponse.json(
        { error: "Přijatý doklad s tímto číslem už existuje." },
        { status: 409 },
      );
    }
    throw err;
  }
}

export async function PATCH(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const body = (await req.json().catch(() => null)) as {
    id?: string;
    action?: string;
    amountMinor?: number;
    reason?: string;
  } | null;
  if (!body?.id) return NextResponse.json({ error: "Chybí id dokladu." }, { status: 400 });
  const purchaseId = body.id;
  const companyId = ctx.activeCompany.id;

  if (body.action === "cancel") {
    const reason = (body.reason ?? "").trim() || "Storno přijatého dokladu";
    const now = new Date().toISOString();
    try {
      await db.transaction(async (tx) => {
        const [p] = await tx
          .select()
          .from(purchases)
          .where(and(eq(purchases.id, purchaseId), eq(purchases.companyId, companyId)))
          .for("update");
        if (!p) throw new SettlementError("Doklad nenalezen.", 404);
        if (p.status === "cancelled") {
          throw new SettlementError("Přijatý doklad je již stornován.", 409);
        }
        if (p.paidMinor !== 0) {
          throw new SettlementError(
            "Uhrazený přijatý doklad nelze stornovat. Nejdřív zrušte úhradu.",
            409,
          );
        }
        const closedThrough = await getClosedThroughDuzp(tx, companyId);
        if (closedThrough && p.duzp <= closedThrough) {
          throw new SettlementError(
            `Období do ${closedThrough} je účetně uzavřeno (uzávěrka) — přijatý doklad k DUZP ${p.duzp} nelze stornovat.`,
            409,
          );
        }
        await tx
          .update(purchases)
          .set({ status: "cancelled", cancelledAt: now, cancelReason: reason, updatedAt: now })
          .where(and(eq(purchases.id, p.id), eq(purchases.companyId, companyId)));
        await recordDocumentAudit(tx, {
          companyId,
          docKind: "purchase",
          documentId: p.id,
          action: "cancelled",
          actorUserId: ctx.userId,
          actorLabel: ctx.userEmail || "web",
          reason,
          now,
        });
      });
      return NextResponse.json({ ok: true, status: "cancelled" });
    } catch (err) {
      if (err instanceof SettlementError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }

  if (body.action === "mark_paid") {
    try {
      const result = await db.transaction(async (tx) => {
        const [p] = await tx
          .select()
          .from(purchases)
          .where(and(eq(purchases.id, purchaseId), eq(purchases.companyId, companyId)))
          .for("update");
        if (!p) throw new SettlementError("Doklad nenalezen.", 404);
        if (p.status === "cancelled") {
          throw new SettlementError("Stornovaný přijatý doklad nelze uhradit.", 409);
        }

        const eligibility = purchasePaymentEligibility(p);
        if (!eligibility.ok) throw new SettlementError(eligibility.error);
        const amount =
          body.amountMinor === undefined || body.amountMinor === null
            ? eligibility.remainingMinor
            : body.amountMinor;
        const amountError = validatePaymentAmount(amount, eligibility.remainingMinor, p.currency);
        if (amountError) throw new SettlementError(amountError);

        const now = new Date().toISOString();
        // Případný historický zůstatek zhmotníme k původnímu datu (paidAt || issueDate) ještě PŘED
        // kontrolou hotovostního limitu, aby oba kroky pracovaly se stejným datem a při zamítnutí se vše odvolalo.
        await materializeLegacyPurchasePaymentIfNeeded(tx, companyId, p, now);

        const today = todayIso();
        if (p.paymentMethod === "cash") {
          let suppName = "";
          let suppIco = "";
          try {
            const parsedSupp = JSON.parse(p.supplierSnapshotJson) as { name?: string; ico?: string };
            suppName = parsedSupp.name ?? "";
            suppIco = parsedSupp.ico ?? "";
          } catch {
            suppName = "";
          }
          const cashCheck = await checkDailyCashLimit(tx, {
            companyId,
            date: today,
            amountMinor: amount,
            currency: p.currency,
            direction: "out",
            counterpartyName: suppName,
            counterpartyIco: suppIco,
          });
          if (!cashCheck.ok) {
            throw new SettlementError(cashCheck.error, 400);
          }
        }

        await tx.insert(payments).values({
          id: crypto.randomUUID(),
          companyId,
          direction: "out",
          amountMinor: amount,
          currency: p.currency,
          paidAt: today,
          method: p.paymentMethod,
          variableSymbol: p.variableSymbol,
          purchaseId: p.id,
          note: `Úhrada přijatého dokladu ${p.number}`,
          createdAt: now,
        });
        const next = nextPaidState({ paidMinor: p.paidMinor, paidAt: p.paidAt }, amount, [
          p.paidAt ?? "",
          today,
        ]);
        await tx
          .update(purchases)
          .set({ paidMinor: next.paidMinor, paidAt: next.paidAt, updatedAt: now })
          .where(and(eq(purchases.id, p.id), eq(purchases.companyId, companyId)));
        return next;
      });
      return NextResponse.json({ ok: true, paidMinor: result.paidMinor });
    } catch (err) {
      if (err instanceof SettlementError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }

  return NextResponse.json({ error: "Neznámá akce." }, { status: 400 });
}

/**
 * Tvrdé smazání zaevidovaného účetního dokladu je v rozporu s § 35 ZoÚ.
 * DELETE provede auditované storno, pouze pokud doklad nemá evidovanou úhradu.
 */
export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chybí id." }, { status: 400 });

  const now = new Date().toISOString();
  try {
    await db.transaction(async (tx) => {
      const [p] = await tx
        .select()
        .from(purchases)
        .where(and(eq(purchases.id, id), eq(purchases.companyId, ctx.activeCompany.id)))
        .for("update");
      if (!p) throw new SettlementError("Doklad nenalezen.", 404);
      if (p.status === "cancelled") {
        throw new SettlementError("Přijatý doklad je již stornován.", 409);
      }
      if (p.paidMinor !== 0) {
        throw new SettlementError(
          "Uhrazený přijatý doklad nelze smazat ani stornovat. Nejdřív zrušte úhradu.",
          409,
        );
      }
      const closedThrough = await getClosedThroughDuzp(tx, ctx.activeCompany.id);
      if (closedThrough && p.duzp <= closedThrough) {
        throw new SettlementError(
          `Období do ${closedThrough} je účetně uzavřeno (uzávěrka) — přijatý doklad nelze stornovat.`,
          409,
        );
      }
      await tx
        .update(purchases)
        .set({
          status: "cancelled",
          cancelledAt: now,
          cancelReason: "Stornováno uživatelem",
          updatedAt: now,
        })
        .where(and(eq(purchases.id, p.id), eq(purchases.companyId, ctx.activeCompany.id)));
      await recordDocumentAudit(tx, {
        companyId: ctx.activeCompany.id,
        docKind: "purchase",
        documentId: p.id,
        action: "cancelled",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "web",
        reason: "Stornováno uživatelem",
        now,
      });
    });
    return NextResponse.json({ ok: true, status: "cancelled" });
  } catch (err) {
    if (err instanceof SettlementError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
