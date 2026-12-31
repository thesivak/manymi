import { and, asc, desc, eq } from "drizzle-orm";
import { normalizeCompanyVatStatus } from "@/lib/domain/tax";
import { db } from "@/db";
import { catalogItems, invoiceItems, invoices, stockMovements } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { aggregateSalesOverview } from "@/lib/domain/sales-overview";
import { CatalogClient } from "@/components/CatalogClient";

export const dynamic = "force-dynamic";

export default async function CatalogPage() {
  const ctx = await getAuthContext();
  if (!ctx) return null;

  const [items, movements, soldRows] = await Promise.all([
    db
      .select()
      .from(catalogItems)
      .where(eq(catalogItems.companyId, ctx.activeCompany.id))
      .orderBy(asc(catalogItems.name)),
    db
      .select({
        id: stockMovements.id,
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
        and(eq(invoices.companyId, ctx.activeCompany.id), eq(invoices.status, "issued")),
      ),
  ]);


  return (
    <CatalogClient
      vatStatus={normalizeCompanyVatStatus(ctx.activeCompany.vatStatus, ctx.activeCompany.vatPayer)}
      items={items}
      movements={movements}
      salesOverview={aggregateSalesOverview(soldRows)}
    />
  );
}
