import { NextResponse } from "next/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { invoiceAdvanceDeductions, invoiceItems, invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import {
  parseVatBreakdownSnapshot,
  resolveTaxDocHistoricalRate,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "@/lib/domain/money";
import { findIssuedSettlementForProforma } from "@/lib/domain/settlement";
import type { LineTaxCategory, VatRegime } from "@/lib/domain/tax";
import { generateInvoicePdfBuffer } from "@/lib/pdf/invoice-pdf";
import { loadCompanyLogo } from "@/lib/company-logo-db";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  const { id } = await context.params;
  const [inv] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.companyId, ctx.activeCompany.id)));
  if (!inv) {
    return NextResponse.json({ error: "Faktura nenalezena." }, { status: 404 });
  }

  const [items, deductions, issuedSettlement, logo] = await Promise.all([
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
    inv.docType === "proforma" && inv.quoteStatus !== "converted"
      ? findIssuedSettlementForProforma(db, ctx.activeCompany.id, inv.id)
      : Promise.resolve(null),
    loadCompanyLogo(ctx.activeCompany.id),
  ]);
  const effectiveQuoteStatus = issuedSettlement ? "converted" : inv.quoteStatus;

  const taxDocIds = [
    ...new Set(
      deductions.map((d) => d.sourceTaxDocumentId).filter((v): v is string => Boolean(v)),
    ),
  ];
  const taxDocRows =
    taxDocIds.length > 0
      ? await db
          .select({
            id: invoices.id,
            exchangeRate: invoices.exchangeRate,
            exchangeRateAmount: invoices.exchangeRateAmount,
            exchangeRateMilli: invoices.exchangeRateMilli,
            exchangeRateSource: invoices.exchangeRateSource,
          })
          .from(invoices)
          .where(and(eq(invoices.companyId, ctx.activeCompany.id), inArray(invoices.id, taxDocIds)))
      : [];
  const taxDocById = new Map(taxDocRows.map((r) => [r.id, r]));

  const pdfBuffer = await generateInvoicePdfBuffer({
    number: inv.number,
    status: inv.status,
    quoteStatus: effectiveQuoteStatus,
    paidMinor: inv.paidMinor,
    docType: (inv.docType as SalesDocType) || "invoice",
    printLanguage: inv.printLanguage === "en" ? "en" : "cs",
    priceType: inv.priceType === "with_vat" ? "with_vat" : "without_vat",
    proformaDeductionMinor: inv.proformaDeductionMinor,
    advanceDeductions: deductions.map((d) => {
      const td = d.sourceTaxDocumentId ? taxDocById.get(d.sourceTaxDocumentId) : undefined;
      const hist = resolveTaxDocHistoricalRate(td, inv.currency);
      return {
        ...d,
        targetTaxRate: d.targetTaxRate ?? undefined,
        hasHistoricalCzk: Boolean(d.hasHistoricalCzk),
        ...hist,
      };
    }),
    storedBreakdown: parseVatBreakdownSnapshot(inv.vatBreakdownJson),
    issueDate: inv.issueDate,
    duzp: inv.duzp,
    dueDate: inv.dueDate,
    paymentMethod: inv.paymentMethod,
    variableSymbol: inv.variableSymbol,
    constantSymbol: inv.constantSymbol,
    specificSymbol: inv.specificSymbol,
    orderNumber: inv.orderNumber,
    discountPercent: inv.discountPercent,
    currency: inv.currency,
    exchangeRate: inv.exchangeRate,
    exchangeRateAmount: inv.exchangeRateAmount,
    exchangeRateDate: inv.exchangeRateDate,
    exchangeRateSource: inv.exchangeRateSource,
    exchangeRateMilli: inv.exchangeRateMilli,
    vatMode: inv.vatMode as VatMode,
    vatRegime: (inv.vatRegime as VatRegime) || undefined,
    pdpCode: inv.pdpCode,
    vatClause: inv.vatClause,
    originalDocumentNumber: inv.originalDocumentNumber,
    originalDuzp: inv.originalDuzp,
    correctionReason: inv.correctionReason,
    roundToWhole: inv.roundToWhole,
    showQr: inv.showQr,
    spaydString: inv.spaydString,
    noteBefore: inv.noteBefore,
    noteAfter: inv.noteAfter,
    supplier: JSON.parse(inv.supplierSnapshotJson),
    customer: JSON.parse(inv.customerSnapshotJson),
    bank: JSON.parse(inv.bankSnapshotJson),
    logo,
    items: items.map((it) => ({
      description: it.description,
      quantityMilli: it.quantityMilli,
      unit: it.unit,
      unitPriceMinor: it.unitPriceMinor,
      priceType: (it.priceType as PriceType) || "without_vat",
      vatRate: it.vatRate,
      taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
      subtotalMinor: it.subtotalMinor,
      vatMinor: it.vatMinor,
      totalMinor: it.totalMinor,
    })),
  });

  const url = new URL(req.url);
  const download = url.searchParams.get("download") === "1";
  const safeName = inv.number.replace(/[^A-Za-z0-9_-]/g, "_");

  return new NextResponse(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="faktura-${safeName}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
}
