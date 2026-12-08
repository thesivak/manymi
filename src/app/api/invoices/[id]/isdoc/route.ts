import { NextResponse } from "next/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { invoiceAdvanceDeductions, invoiceItems, invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { recordDocumentAudit } from "@/lib/domain/documents";
import { buildIsdocXml } from "@/lib/domain/exports";
import { resolveTaxDocHistoricalRate, type VatMode } from "@/lib/domain/money";
import type { LineTaxCategory, VatRegime } from "@/lib/domain/tax";
import { requireWriteAccess } from "@/lib/permissions";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const { id } = await context.params;

  const [inv] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.companyId, ctx.activeCompany.id)));
  if (!inv) return NextResponse.json({ error: "Faktura nenalezena." }, { status: 404 });

  if (inv.status !== "issued") {
    return NextResponse.json(
      { error: "ISDOC XML lze exportovat pouze pro vystavené doklady (nikoli koncept nebo storno)." },
      { status: 409 },
    );
  }
  if (inv.docType === "quote") {
    return NextResponse.json(
      { error: "Cenovou nabídku nelze exportovat do ISDOC XML." },
      { status: 400 },
    );
  }
  const invCur = (inv.currency || "CZK").trim().toUpperCase();
  if (invCur !== "CZK" && !resolveTaxDocHistoricalRate(inv, invCur).historicalRate) {
    return NextResponse.json(
      {
        error: `Cizoměnový doklad ${inv.number} (${invCur}) nemá ověřený směnný kurz — před exportem do ISDOC XML jej nejprve doplňte.`,
      },
      { status: 409 },
    );
  }

  const [items, deductions, origDocRows] = await Promise.all([
    db
      .select()
      .from(invoiceItems)
      .where(eq(invoiceItems.invoiceId, inv.id))
      .orderBy(asc(invoiceItems.position)),
    db
      .select()
      .from(invoiceAdvanceDeductions)
      .where(
        and(
          eq(invoiceAdvanceDeductions.invoiceId, inv.id),
          eq(invoiceAdvanceDeductions.companyId, ctx.activeCompany.id),
        ),
      ),
    inv.relatedDocumentId
      ? db
          .select({ docType: invoices.docType, issueDate: invoices.issueDate })
          .from(invoices)
          .where(
            and(
              eq(invoices.id, inv.relatedDocumentId),
              eq(invoices.companyId, ctx.activeCompany.id),
            ),
          )
          .limit(1)
      : Promise.resolve([]),
  ]);

  const taxDocIds = [
    ...new Set(
      deductions
        .map((d) => d.sourceTaxDocumentId)
        .filter((v): v is string => Boolean(v)),
    ),
  ];
  const taxDocRows =
    taxDocIds.length > 0
      ? await db
          .select({
            id: invoices.id,
            variableSymbol: invoices.variableSymbol,
            exchangeRate: invoices.exchangeRate,
            exchangeRateAmount: invoices.exchangeRateAmount,
            exchangeRateMilli: invoices.exchangeRateMilli,
            exchangeRateSource: invoices.exchangeRateSource,
            vatBreakdownJson: invoices.vatBreakdownJson,
          })
          .from(invoices)
          .where(and(eq(invoices.companyId, ctx.activeCompany.id), inArray(invoices.id, taxDocIds)))
      : [];
  const taxDocById = new Map(taxDocRows.map((r) => [r.id, r]));

  const mappedDeductions = deductions.map((d) => {
    const td = d.sourceTaxDocumentId ? taxDocById.get(d.sourceTaxDocumentId) : undefined;
    const hist = resolveTaxDocHistoricalRate(td, inv.currency);
    return {
      ...d,
      targetTaxRate: d.targetTaxRate ?? undefined,
      hasHistoricalCzk: Boolean(d.hasHistoricalCzk),
      ...hist,
      sourceVariableSymbol: td?.variableSymbol || undefined,
    };
  });

  if (invCur !== "CZK") {
    const missingAdv = mappedDeductions.filter((d) => {
      if (!d.wasTaxed || d.totalMinor === 0) return false;
      const hasStoredCzk =
        d.hasHistoricalCzk &&
        ((d.baseCzkMinor ?? 0) !== 0 ||
          (d.vatCzkMinor ?? 0) !== 0 ||
          (d.baseMinor === 0 && d.vatMinor === 0));
      const hasRate = typeof d.historicalRate === "number" && d.historicalRate > 0;
      return !hasStoredCzk && !hasRate;
    });
    if (missingAdv.length > 0) {
      return NextResponse.json(
        {
          error: `Cizoměnová vyúčtovací faktura ${inv.number} obsahuje zdaněné zálohy bez ověřeného historického kurzu (${missingAdv.map((d) => d.sourceNumber || "bez čísla").join(", ")}) — před exportem do ISDOC jej doplňte.`,
        },
        { status: 409 },
      );
    }
  }

  const xml = buildIsdocXml({
    ...inv,
    originalDocType: origDocRows[0]?.docType,
    originalIssueDate: origDocRows[0]?.issueDate ?? null,
    vatMode: inv.vatMode as VatMode,
    vatRegime: (inv.vatRegime as VatRegime) || undefined,
    supplier: JSON.parse(inv.supplierSnapshotJson),
    customer: JSON.parse(inv.customerSnapshotJson),
    bank: JSON.parse(inv.bankSnapshotJson),
    advanceDeductions: mappedDeductions,
    items: items.map((it) => ({
      ...it,
      taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
    })),
  });

  // Běžné GET stažení ISDOC (např. kontrola nebo zaslání zákazníkovi) nesmí tiše a nevratně
  // zamknout storno. Účetní export s uzamčením probíhá přes /api/exports (POHODA/CSV) nebo
  // explicitně s ?markExported=1 (vyžaduje oprávnění zápisu a atomickou kontrolu stavu).
  const url = new URL(req.url);
  const markExported = url.searchParams.get("markExported") === "1";
  const site = req.headers.get("sec-fetch-site");
  if (markExported && (site === "same-origin" || !site) && !ctx.impersonating) {
    const forbidden = requireWriteAccess(ctx);
    if (forbidden) return forbidden;
    const now = new Date().toISOString();
    const lockedStatus = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: invoices.id, status: invoices.status, exportedAt: invoices.exportedAt })
        .from(invoices)
        .where(and(eq(invoices.id, inv.id), eq(invoices.companyId, ctx.activeCompany.id)))
        .for("update");
      if (!locked || locked.status !== "issued") {
        return locked?.status ?? "missing";
      }
      await tx
        .update(invoices)
        .set({ exportedAt: locked.exportedAt ?? now })
        .where(and(eq(invoices.id, inv.id), eq(invoices.companyId, ctx.activeCompany.id)));
      await recordDocumentAudit(tx, {
        companyId: ctx.activeCompany.id,
        documentId: inv.id,
        action: "exported",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "isdoc",
        detail: { format: "isdoc" },
        now,
      });
      return "issued";
    });
    if (lockedStatus !== "issued") {
      return NextResponse.json(
        { error: "ISDOC XML lze exportovat pouze pro vystavené doklady (nikoli koncept nebo storno)." },
        { status: 409 },
      );
    }
  }

  const safeName = inv.number.replace(/[^A-Za-z0-9_-]/g, "_");
  return new NextResponse(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Content-Disposition": `attachment; filename="faktura-${safeName}.isdoc"`,
    },
  });
}
