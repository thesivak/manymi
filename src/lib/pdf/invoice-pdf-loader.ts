import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { companies, invoiceAdvanceDeductions, invoiceItems, invoices } from "@/db/schema";
import {
  parseVatBreakdownSnapshot,
  resolveTaxDocHistoricalRate,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "@/lib/domain/money";
import { documentNoteBefore, withRegistryNoteEn } from "@/lib/domain/document-language";
import { findIssuedSettlementForProforma } from "@/lib/domain/settlement";
import type { LineTaxCategory, VatRegime } from "@/lib/domain/tax";
import { loadCompanyLogo } from "@/lib/company-logo-db";
import { generateInvoicePdfBuffer } from "./invoice-pdf";

export type StoredInvoiceRow = typeof invoices.$inferSelect;
type StoredInvoiceItemRow = typeof invoiceItems.$inferSelect;

/**
 * Stav nabídky/zálohy pro tisk. Záloha je „vyúčtovaná“ právě tehdy, když k ní existuje
 * vystavená vyúčtovací faktura — uložený příznak `quoteStatus` se u zálohy nebere v úvahu
 * (stejné pravidlo jako detail dokladu). U ostatních typů platí uložený stav.
 */
export function effectiveQuoteStatus(
  inv: Pick<StoredInvoiceRow, "docType" | "quoteStatus">,
  issuedSettlement: unknown,
): string {
  if (inv.docType === "proforma") return issuedSettlement ? "converted" : "open";
  return inv.quoteStatus || "open";
}

/** Data, která volající už načetl; chybějící loader dočte sám. */
export interface StoredInvoicePdfPreloaded {
  items?: StoredInvoiceItemRow[];
  /** Výsledek `findIssuedSettlementForProforma` (jen u zálohy). */
  proformaSettlement?: Awaited<ReturnType<typeof findIssuedSettlementForProforma>>;
}

/**
 * Vygeneruje PDF uloženého vydaného dokladu (faktura, záloha, dobropis, daňový doklad k přijaté
 * platbě, …) přesně tak, jak ho ukazuje aplikace: načte položky, odpočty záloh (s historickým
 * kurzem daňových dokladů), stav vyúčtování zálohy a logo firmy.
 *
 * Jediná cesta pro PDF z uložených dat: používá ji stahování z UI (`/api/invoices/[id]/pdf`),
 * příloha e-mailu i MCP nástroj `get_invoice_pdf`, aby byl výstup všude shodný.
 * `inv` musí být řádek už načtený s podmínkou na `companyId`.
 */
export async function buildStoredInvoicePdf(
  companyId: string,
  inv: StoredInvoiceRow,
  preloaded: StoredInvoicePdfPreloaded = {},
): Promise<Buffer> {
  const [items, deductions, issuedSettlement, logo, [company]] = await Promise.all([
    preloaded.items ??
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
          eq(invoiceAdvanceDeductions.companyId, companyId),
        ),
      ),
    inv.docType !== "proforma"
      ? null
      : preloaded.proformaSettlement !== undefined
        ? preloaded.proformaSettlement
        : findIssuedSettlementForProforma(db, companyId, inv.id),
    loadCompanyLogo(companyId),
    db
      .select({ registryNote: companies.registryNote, registryNoteEn: companies.registryNoteEn })
      .from(companies)
      .where(eq(companies.id, companyId)),
  ]);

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
          .where(and(eq(invoices.companyId, companyId), inArray(invoices.id, taxDocIds)))
      : [];
  const taxDocById = new Map(taxDocRows.map((r) => [r.id, r]));

  return generateInvoicePdfBuffer({
    number: inv.number,
    status: inv.status,
    quoteStatus: effectiveQuoteStatus(inv, issuedSettlement),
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
    storedAmounts: {
      subtotalMinor: inv.subtotalMinor,
      vatTotalMinor: inv.vatTotalMinor,
      roundingMinor: inv.roundingMinor,
      totalMinor: inv.totalMinor,
    },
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
    // Koncept uložený dřív, než se změnil jazyk nebo odpočet; vystavený doklad se netiskne jinak, než vznikl.
    noteBefore:
      inv.status === "draft"
        ? documentNoteBefore(inv.noteBefore, {
            docType: inv.docType,
            lang: inv.printLanguage === "en" ? "en" : "cs",
            currency: inv.currency,
            deductedMinor: inv.proformaDeductionMinor,
            deductions,
          })
        : inv.noteBefore,
    noteAfter: inv.noteAfter,
    supplier: withRegistryNoteEn(JSON.parse(inv.supplierSnapshotJson), company),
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
}

/**
 * Bezpečná část názvu souboru z čísla dokladu: jen písmena bez diakritiky, číslice, `_` a `-`
 * (žádná lomítka, tečky ani řídicí znaky). Prázdné číslo (např. koncept) nahradí `fallback`.
 */
export function safeInvoiceFileStem(number: string, fallback = "doklad"): string {
  const stem = number
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 120);
  return /[A-Za-z0-9]/.test(stem) ? stem : fallback;
}
