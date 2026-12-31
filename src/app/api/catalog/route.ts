import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { catalogItems, invoiceItems, invoices, stockMovements } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { aggregateSalesOverview } from "@/lib/domain/sales-overview";
import { todayIso } from "@/lib/domain/czech";
import { normalizeCompanyVatStatus } from "@/lib/domain/tax";
import { usesVatClassification, validateVatClassification } from "@/lib/domain/vat-classification";
import { requireWriteAccess } from "@/lib/permissions";

/** Výchozí členění DPH položky; `undefined` = klient ho neposlal, neplátce ho nemá. */
function parseVatClassification(
  company: { vatStatus: string; vatPayer: boolean },
  raw: unknown,
): { value: string | null | undefined } | { error: string } {
  if (raw === undefined) return { value: undefined };
  const code = typeof raw === "string" ? raw.trim() || null : null;
  if (!usesVatClassification(normalizeCompanyVatStatus(company.vatStatus, company.vatPayer))) return { value: null };
  const error = validateVatClassification("sale", code);
  return error ? { error } : { value: code };
}

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const [items, movements, soldRows] = await Promise.all([
    db
      .select()
      .from(catalogItems)
      .where(eq(catalogItems.companyId, ctx.activeCompany.id))
      .orderBy(asc(catalogItems.name)),
    db
      .select({
        id: stockMovements.id,
        catalogItemId: stockMovements.catalogItemId,
        itemName: catalogItems.name,
        unit: catalogItems.unit,
        direction: stockMovements.direction,
        quantityMilli: stockMovements.quantityMilli,
        unitPriceMinor: stockMovements.unitPriceMinor,
        sourceDocType: stockMovements.sourceDocType,
        note: stockMovements.note,
        movedAt: stockMovements.movedAt,
      })
      .from(stockMovements)
      .innerJoin(catalogItems, eq(stockMovements.catalogItemId, catalogItems.id))
      .where(eq(stockMovements.companyId, ctx.activeCompany.id))
      .orderBy(desc(stockMovements.movedAt), desc(stockMovements.createdAt)),
    db
      .select({
        description: invoiceItems.description,
        unit: invoiceItems.unit,
        quantityMilli: invoiceItems.quantityMilli,
        subtotalMinor: invoiceItems.subtotalMinor,
        totalMinor: invoiceItems.totalMinor,
        currency: invoices.currency,
        exchangeRate: invoices.exchangeRate,
        exchangeRateAmount: invoices.exchangeRateAmount,
        exchangeRateMilli: invoices.exchangeRateMilli,
        exchangeRateSource: invoices.exchangeRateSource,
      })
      .from(invoiceItems)
      .innerJoin(invoices, eq(invoiceItems.invoiceId, invoices.id))
      .where(
        and(
          eq(invoices.companyId, ctx.activeCompany.id),
          eq(invoices.status, "issued"),
        ),
      ),
  ]);


  return NextResponse.json({
    items,
    movements,
    salesOverview: aggregateSalesOverview(soldRows),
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

  // Manual stock movement
  if (body.kind === "stock_movement") {
    const itemId = String(body.catalogItemId ?? "");
    const direction = body.direction === "out" ? "out" : "in";
    const quantityMilli = Math.max(1, Number(body.quantityMilli) || 1000);
    const [item] = await db
      .select()
      .from(catalogItems)
      .where(and(eq(catalogItems.id, itemId), eq(catalogItems.companyId, ctx.activeCompany.id)));
    if (!item) return NextResponse.json({ error: "Položka ceníku nenalezena." }, { status: 404 });

    const delta = direction === "in" ? quantityMilli : -quantityMilli;
    // Pohyb a zůstatek v jedné transakci; zůstatek se mění v SQL, ne ze starého stavu.
    await db.transaction(async (tx) => {
      await tx.insert(stockMovements).values({
        id: crypto.randomUUID(),
        companyId: ctx.activeCompany.id,
        catalogItemId: item.id,
        direction,
        quantityMilli,
        unitPriceMinor: item.unitPriceMinor,
        sourceDocType: "manual",
        note: String(body.note ?? (direction === "in" ? "Ruční příjem na sklad" : "Ruční výdej ze skladu")),
        movedAt: typeof body.movedAt === "string" && body.movedAt ? body.movedAt : todayIso(),
        createdAt: now,
      });
      await tx
        .update(catalogItems)
        .set({
          trackStock: true,
          stockQuantityMilli: sql`${catalogItems.stockQuantityMilli} + ${delta}`,
          updatedAt: now,
        })
        .where(eq(catalogItems.id, item.id));
    });
    return NextResponse.json({ ok: true }, { status: 201 });
  }

  // Create catalog item
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) return NextResponse.json({ error: "Zadejte název položky ceníku." }, { status: 400 });

  const rawPriceMinor = Number(body.unitPriceMinor);
  if (!Number.isFinite(rawPriceMinor) || rawPriceMinor < 0) {
    return NextResponse.json(
      { error: "Jednotková cena položky musí být nezáporné číslo." },
      { status: 400 },
    );
  }
  const unitPriceMinor = Math.round(rawPriceMinor);
  const classification = parseVatClassification(ctx.activeCompany, body.vatClassification);
  if ("error" in classification) return NextResponse.json({ error: classification.error }, { status: 400 });

  const id = crypto.randomUUID();
  const initialStock = Number(body.stockQuantityMilli) || 0;
  await db.insert(catalogItems).values({
    id,
    companyId: ctx.activeCompany.id,
    name,
    sku: typeof body.sku === "string" ? body.sku.trim() : "",
    ean: typeof body.ean === "string" ? body.ean.trim() : "",
    unit: typeof body.unit === "string" && body.unit.trim() ? body.unit.trim() : "ks",
    unitPriceMinor,
    priceType: body.priceType === "with_vat" ? "with_vat" : "without_vat",
    vatRate: Number(body.vatRate) === 0 || Number(body.vatRate) === 12 ? Number(body.vatRate) : 21,
    vatClassification: classification.value ?? null,
    currency: typeof body.currency === "string" ? body.currency : "CZK",
    trackStock: Boolean(body.trackStock),
    stockQuantityMilli: initialStock,
    note: typeof body.note === "string" ? body.note : "",
    createdAt: now,
    updatedAt: now,
  });

  if (Boolean(body.trackStock) && initialStock > 0) {
    await db.insert(stockMovements).values({
      id: crypto.randomUUID(),
      companyId: ctx.activeCompany.id,
      catalogItemId: id,
      direction: "in",
      quantityMilli: initialStock,
      unitPriceMinor,
      sourceDocType: "initial",
      note: "Počáteční stav skladu",
      movedAt: todayIso(),
      createdAt: now,
    });
  }

  return NextResponse.json({ id }, { status: 201 });
}

export async function PATCH(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.id !== "string" || !body.id.trim()) {
    return NextResponse.json({ error: "Chybí ID položky ceníku." }, { status: 400 });
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) return NextResponse.json({ error: "Zadejte název položky ceníku." }, { status: 400 });

  const rawPriceMinor = Number(body.unitPriceMinor);
  if (!Number.isFinite(rawPriceMinor) || rawPriceMinor < 0) {
    return NextResponse.json(
      { error: "Jednotková cena položky musí být nezáporné číslo." },
      { status: 400 },
    );
  }
  const unitPriceMinor = Math.round(rawPriceMinor);
  const classification = parseVatClassification(ctx.activeCompany, body.vatClassification);
  if ("error" in classification) return NextResponse.json({ error: classification.error }, { status: 400 });
  const now = new Date().toISOString();

  const [existing] = await db
    .select()
    .from(catalogItems)
    .where(and(eq(catalogItems.id, body.id), eq(catalogItems.companyId, ctx.activeCompany.id)))
    .limit(1);
  if (!existing) {
    return NextResponse.json({ error: "Položka ceníku nenalezena." }, { status: 404 });
  }

  await db
    .update(catalogItems)
    .set({
      name,
      sku: typeof body.sku === "string" ? body.sku.trim() : existing.sku,
      ean: typeof body.ean === "string" ? body.ean.trim() : existing.ean,
      unit: typeof body.unit === "string" && body.unit.trim() ? body.unit.trim() : existing.unit,
      unitPriceMinor,
      priceType: body.priceType === "with_vat" ? "with_vat" : "without_vat",
      vatRate: Number(body.vatRate) === 0 || Number(body.vatRate) === 12 ? Number(body.vatRate) : 21,
      ...(classification.value !== undefined ? { vatClassification: classification.value } : {}),
      currency: typeof body.currency === "string" && body.currency.trim() ? body.currency.trim() : existing.currency,
      trackStock: Boolean(body.trackStock),
      note: typeof body.note === "string" ? body.note : existing.note,
      updatedAt: now,
    })
    .where(and(eq(catalogItems.id, body.id), eq(catalogItems.companyId, ctx.activeCompany.id)));

  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chybí id." }, { status: 400 });

  await db
    .delete(catalogItems)
    .where(and(eq(catalogItems.id, id), eq(catalogItems.companyId, ctx.activeCompany.id)));
  return NextResponse.json({ ok: true });
}
