import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { purchases } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { isRealIsoDate, todayIso } from "@/lib/domain/czech";
import { DocumentDomainError, getClosedThroughDuzp, recordDocumentAudit } from "@/lib/domain/documents";
import { type VatMode } from "@/lib/domain/money";
import { NumberingError } from "@/lib/domain/numbering";
import { createPurchase, recordPurchasePayment } from "@/lib/domain/purchases";
import { SettlementError } from "@/lib/domain/settlement";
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
            vatClassification: typeof it.vatClassification === "string" ? it.vatClassification : null,
          };
        })
      : [
          {
            description: String(body.description ?? "Nákup"),
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: Number(body.unitPriceMinor) || 0,
            vatRate: Number(body.vatRate) === 0 || Number(body.vatRate) === 12 ? Number(body.vatRate) : 21,
            vatClassification: typeof body.vatClassification === "string" ? body.vatClassification : null,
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

  const paymentMethod =
    typeof body.paymentMethod === "string" &&
    ["bank_transfer", "cash", "card"].includes(body.paymentMethod)
      ? body.paymentMethod
      : docType === "receipt"
        ? "card"
        : "bank_transfer";
  const paid = docType === "receipt" || Boolean(body.paid);

  try {
    const created = await createPurchase({
      companyId: ctx.activeCompany.id,
      actorUserId: ctx.userId,
      actorLabel: ctx.userEmail || "web",
      docType,
      requestedNumber: typeof body.number === "string" ? body.number.trim() : "",
      externalNumber: typeof body.externalNumber === "string" ? body.externalNumber.trim() : "",
      supplierId,
      supplier: {
        name: supplierName,
        ico: supplier.ico ?? "",
        dic: supplier.dic ?? "",
        street: supplier.street ?? "",
        city: supplier.city ?? "",
        zip: supplier.zip ?? "",
      },
      description: typeof body.description === "string" ? body.description.trim() : items[0].description,
      receivedDate,
      issueDate,
      duzp,
      dueDate,
      variableSymbol: typeof body.variableSymbol === "string" ? body.variableSymbol.trim() : "",
      paymentMethod,
      currency,
      exchangeRate: typeof body.exchangeRate === "string" || typeof body.exchangeRate === "number" ? body.exchangeRate : null,
      exchangeRateAmount: typeof body.exchangeRateAmount === "number" ? body.exchangeRateAmount : null,
      exchangeRateDate: typeof body.exchangeRateDate === "string" ? body.exchangeRateDate : null,
      exchangeRateSource: typeof body.exchangeRateSource === "string" ? body.exchangeRateSource : "cnb",
      vatMode,
      vatRegime,
      items,
      paid,
      note: typeof body.note === "string" ? body.note : "",
    });
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    if (err instanceof NumberingError || err instanceof DocumentDomainError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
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

        return recordPurchasePayment(tx, {
          companyId,
          purchase: p,
          amountMinor: body.amountMinor,
          paidAt: todayIso(),
        });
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
