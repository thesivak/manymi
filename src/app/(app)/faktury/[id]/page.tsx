import { notFound } from "next/navigation";
import { isOwnerRole } from "@/lib/permissions";
import { splitSettlementNote, withRegistryNoteEn } from "@/lib/domain/document-language";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import {
  bankAccounts,
  catalogItems,
  contacts,
  documentAttachments,
  documentAuditEvents,
  emailLogs,
  invoiceAdvanceDeductions,
  invoiceItems,
  invoices,
  numberSequences,
  paymentAllocations,
  payments,
} from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { daysBetweenIso } from "@/lib/domain/czech";
import { formatNextNumber } from "@/lib/domain/numbering";
import { checkIssuedDocumentDeletable } from "@/lib/domain/documents";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import { findIssuedSettlementForProforma } from "@/lib/domain/settlement";
import {
  resolveStoredCzkMinor,
  resolveTaxDocHistoricalRate,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "@/lib/domain/money";
import {
  deriveRegimeFromLegacyVatMode,
  normalizeCompanyVatStatus,
  type LineTaxCategory,
  type VatRegime,
} from "@/lib/domain/tax";
import {
  effectiveBankAccountSource,
  findAccountForSnapshot,
  trustedBankAccountSource,
} from "@/lib/domain/bank-account-choice";
import { InvoiceEditorClient } from "@/components/InvoiceEditorClient";
import { InvoiceDetailClient } from "@/components/InvoiceDetailClient";
import { effectiveQuoteStatus } from "@/lib/pdf/invoice-pdf-loader";

export const dynamic = "force-dynamic";

export default async function InvoiceDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const ctx = await getAuthContext();
  if (!ctx) return null;

  const { id } = await params;
  const [inv] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.companyId, ctx.activeCompany.id)));

  if (!inv) notFound();

  const [items, allocs, attachments, emails, advanceDeductions, auditEvents, linkedTaxDocs, issuedSettlement] = await Promise.all([
    db
      .select()
      .from(invoiceItems)
      .where(eq(invoiceItems.invoiceId, inv.id))
      .orderBy(asc(invoiceItems.position)),
    db
      .select({
        paymentId: payments.id,
        amountMinor: paymentAllocations.amountMinor,
        paidAt: payments.paidAt,
        method: payments.method,
        channel: payments.channel,
        subjectToEet: payments.subjectToEet,
        note: payments.note,
      })
      .from(paymentAllocations)
      .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
      .where(eq(paymentAllocations.invoiceId, inv.id)),
    db
      .select({
        id: documentAttachments.id,
        filename: documentAttachments.filename,
        mimeType: documentAttachments.mimeType,
        sizeBytes: documentAttachments.sizeBytes,
        createdAt: documentAttachments.createdAt,
      })
      .from(documentAttachments)
      .where(
        and(
          eq(documentAttachments.companyId, ctx.activeCompany.id),
          eq(documentAttachments.ownerType, "invoice"),
          eq(documentAttachments.ownerId, inv.id),
        ),
      )
      .orderBy(desc(documentAttachments.createdAt)),
    db
      .select({
        id: emailLogs.id,
        kind: emailLogs.kind,
        recipientEmail: emailLogs.recipientEmail,
        subject: emailLogs.subject,
        sentAt: emailLogs.sentAt,
      })
      .from(emailLogs)
      .where(
        and(
          eq(emailLogs.companyId, ctx.activeCompany.id),
          eq(emailLogs.documentId, inv.id),
        ),
      )
      .orderBy(desc(emailLogs.sentAt)),
    db
      .select({
        id: invoiceAdvanceDeductions.id,
        sourceProformaId: invoiceAdvanceDeductions.sourceProformaId,
      sourceTaxDocumentId: invoiceAdvanceDeductions.sourceTaxDocumentId,
        sourceNumber: invoiceAdvanceDeductions.sourceNumber,
        sourceDate: invoiceAdvanceDeductions.sourceDate,
        taxRate: invoiceAdvanceDeductions.taxRate,
        targetTaxRate: invoiceAdvanceDeductions.targetTaxRate,
        baseMinor: invoiceAdvanceDeductions.baseMinor,
        vatMinor: invoiceAdvanceDeductions.vatMinor,
        totalMinor: invoiceAdvanceDeductions.totalMinor,
        baseCzkMinor: invoiceAdvanceDeductions.baseCzkMinor,
        vatCzkMinor: invoiceAdvanceDeductions.vatCzkMinor,
        hasHistoricalCzk: invoiceAdvanceDeductions.hasHistoricalCzk,
        wasTaxed: invoiceAdvanceDeductions.wasTaxed,
      })
      .from(invoiceAdvanceDeductions)
      .where(
        and(
          eq(invoiceAdvanceDeductions.companyId, ctx.activeCompany.id),
          eq(invoiceAdvanceDeductions.invoiceId, inv.id),
        ),
      ),
    db
      .select({
        id: documentAuditEvents.id,
        action: documentAuditEvents.action,
        actorLabel: documentAuditEvents.actorLabel,
        reason: documentAuditEvents.reason,
        createdAt: documentAuditEvents.createdAt,
      })
      .from(documentAuditEvents)
      .where(
        and(
          eq(documentAuditEvents.companyId, ctx.activeCompany.id),
          eq(documentAuditEvents.documentId, inv.id),
        ),
      )
      .orderBy(desc(documentAuditEvents.createdAt))
      .limit(20),
    inv.docType === "proforma"
      ? db
          .select({
            id: invoices.id,
            number: invoices.number,
            sourcePaymentId: invoices.sourcePaymentId,
          })
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, ctx.activeCompany.id),
              eq(invoices.relatedDocumentId, inv.id),
              eq(invoices.docType, "tax_document"),
              eq(invoices.status, "issued"),
            ),
          )
      : Promise.resolve([]),
    inv.docType === "proforma"
      ? findIssuedSettlementForProforma(db, ctx.activeCompany.id, inv.id)
      : Promise.resolve(null),
  ]);

  const taxDocsByPayment: Record<string, { id: string; number: string }> = {};
  for (const td of linkedTaxDocs) {
    if (td.sourcePaymentId) {
      taxDocsByPayment[td.sourcePaymentId] = { id: td.id, number: td.number };
    }
  }

  const rawSupplier = JSON.parse(inv.supplierSnapshotJson);
  const vatStatus = normalizeCompanyVatStatus(
    rawSupplier.vatStatus ?? ctx.activeCompany.vatStatus,
    rawSupplier.vatPayer ?? ctx.activeCompany.vatPayer,
  );
  const supplier = withRegistryNoteEn(
    { ...rawSupplier, vatStatus, vatPayer: vatStatus === "vat_payer" },
    ctx.activeCompany,
  );
  const customer = JSON.parse(inv.customerSnapshotJson);
  const bank = JSON.parse(inv.bankSnapshotJson);
  const resolvedVatRegime: VatRegime =
    (inv.vatRegime as VatRegime) ||
    deriveRegimeFromLegacyVatMode(inv.vatMode as VatMode, vatStatus, customer.country, customer.dic);

  if (inv.status === "draft") {
    const dedTaxDocIds = [
      ...new Set(
        advanceDeductions
          .map((d) => d.sourceTaxDocumentId)
          .filter((v): v is string => Boolean(v)),
      ),
    ];
    const relatedId = inv.relatedDocumentId ?? advanceDeductions.find((d) => d.sourceProformaId)?.sourceProformaId ?? null;
    const [contactRows, bankRows, seqRows, catalogRows, dedTaxDocRows, relatedDocs] = await Promise.all([
      db
        .select()
        .from(contacts)
        .where(eq(contacts.companyId, ctx.activeCompany.id))
        .orderBy(asc(contacts.name)),
      db
        .select()
        .from(bankAccounts)
        .where(eq(bankAccounts.companyId, ctx.activeCompany.id))
        .orderBy(asc(bankAccounts.createdAt)),
      db
        .select()
        .from(numberSequences)
        .where(eq(numberSequences.companyId, ctx.activeCompany.id))
        .orderBy(asc(numberSequences.year)),
      db
        .select()
        .from(catalogItems)
        .where(eq(catalogItems.companyId, ctx.activeCompany.id))
        .orderBy(asc(catalogItems.name)),
      dedTaxDocIds.length > 0
        ? db
            .select({
              id: invoices.id,
              exchangeRate: invoices.exchangeRate,
              exchangeRateAmount: invoices.exchangeRateAmount,
              exchangeRateMilli: invoices.exchangeRateMilli,
              exchangeRateSource: invoices.exchangeRateSource,
            })
            .from(invoices)
            .where(
              and(eq(invoices.companyId, ctx.activeCompany.id), inArray(invoices.id, dedTaxDocIds)),
            )
        : Promise.resolve([]),
      relatedId
        ? db
            .select({ docType: invoices.docType, number: invoices.number })
            .from(invoices)
            .where(and(eq(invoices.companyId, ctx.activeCompany.id), eq(invoices.id, relatedId)))
        : Promise.resolve([]),
    ]);
    const settledProforma = inv.docType === "invoice" ? relatedDocs.find((d) => d.docType === "proforma") : undefined;
    const settlement = splitSettlementNote({
      settlementNote: inv.settlementNote,
      noteBefore: inv.noteBefore,
      currency: inv.currency,
      proformaNumber: settledProforma?.number ?? null,
      deductions: advanceDeductions,
    });
    // Stejné pravidlo jako updateOrIssueDraft: vazba na nabídku měnu nezamyká.
    const currencyLocked =
      advanceDeductions.length > 0 ||
      inv.proformaDeductionMinor > 0 ||
      relatedDocs.some((d) => d.docType !== "quote");
    const dedTaxDocById = new Map(dedTaxDocRows.map((r) => [r.id, r]));
    const currentBankAccount = findAccountForSnapshot(bankRows, bank);
    const linkedContact = inv.contactId ? contactRows.find((c) => c.id === inv.contactId) : undefined;
    const bankSource = effectiveBankAccountSource(bankRows, {
      stored: trustedBankAccountSource(inv),
      currentAccountId: currentBankAccount?.id,
      currency: inv.currency,
      contactDefaultBankAccountId: linkedContact?.defaultBankAccountId,
    });

    return (
      <InvoiceEditorClient
        mode="edit"
        companyDefaultCurrency={ctx.activeCompany.defaultCurrency || "CZK"}
        invoiceId={inv.id}
        updatedAt={inv.updatedAt}
        currencyLocked={currencyLocked}
        supplier={supplier}
        contacts={contactRows}
        bankAccounts={bankRows}
        catalogItems={catalogRows}
        sequences={seqRows.map((s) => ({
          id: s.id,
          docType: s.docType as SalesDocType,
          year: s.year,
          name: s.name,
          isDefault: s.isDefault,
          nextFormatted: formatNextNumber(s, seqRows),
          prefix: s.prefix,
          separator: s.separator,
          padding: s.padding,
          pattern: s.pattern,
        }))}
        initialData={{
          docType: (inv.docType as SalesDocType) || "invoice",
          priceType: (inv.priceType as PriceType) || "without_vat",
          printLanguage: inv.printLanguage === "en" ? "en" : "cs",
          exchangeRateMilli: inv.exchangeRateMilli,
          exchangeRate:
            inv.currency.toUpperCase() === "CZK"
              ? 1
              : (resolveTaxDocHistoricalRate(inv, inv.currency).historicalRate ?? 0),
          exchangeRateAmount:
            inv.currency.toUpperCase() === "CZK"
              ? 1
              : (resolveTaxDocHistoricalRate(inv, inv.currency).historicalRateAmount ?? 1),
          exchangeRateDate: inv.exchangeRateDate ?? "",
          exchangeRateSource: inv.exchangeRateSource || (inv.currency === "CZK" ? "czk" : "cnb"),
          sequenceId: inv.sequenceId ?? "",
          number: inv.number,
          contactId: inv.contactId ?? "",
          customer,
          issueDate: inv.issueDate,
          duzp: inv.duzp,
          dueDays: Math.max(0, daysBetweenIso(inv.issueDate, inv.dueDate)),
          dueDate: inv.dueDate,
          paymentMethod: inv.paymentMethod as "bank_transfer" | "cash" | "card",
          paymentChannel: inv.paymentChannel,
          subjectToEet: inv.subjectToEet,
          bankAccountId: currentBankAccount?.id ?? "",
          // Účet zvolený automaticky se po změně měny / odběratele vybere znovu, výslovný zůstane.
          bankExplicit: bankSource === "explicit",
          bankAccountSource: bankSource,
          bankAccountNumber: bank.accountNumber ?? "",
          bankIban: bank.iban ?? "",
          bankSwift: bank.swift ?? "",
          variableSymbol: inv.variableSymbol,
          explicitVariableSymbol: inv.explicitVariableSymbol,
          storedAmounts: {
            header: {
              subtotalMinor: inv.subtotalMinor,
              vatTotalMinor: inv.vatTotalMinor,
              roundingMinor: inv.roundingMinor,
              totalMinor: inv.totalMinor,
            },
            lines: items.map((it) => ({
              vatRate: it.vatRate,
              subtotalMinor: it.subtotalMinor,
              vatMinor: it.vatMinor,
              totalMinor: it.totalMinor,
            })),
          },
          constantSymbol: inv.constantSymbol,
          specificSymbol: inv.specificSymbol ?? "",
          orderNumber: inv.orderNumber,
          discountPercent: inv.discountPercent,
          proformaDeductionMinor: inv.proformaDeductionMinor,
          advanceDeductions: advanceDeductions.map((d) => {
            const td = d.sourceTaxDocumentId ? dedTaxDocById.get(d.sourceTaxDocumentId) : undefined;
            const hist = resolveTaxDocHistoricalRate(td, inv.currency);
            return {
              sourceTaxDocumentId: d.sourceTaxDocumentId,
              sourceNumber: d.sourceNumber,
              sourceDate: d.sourceDate || undefined,
              taxRate: d.taxRate,
              targetTaxRate: d.targetTaxRate ?? undefined,
              baseMinor: d.baseMinor,
              vatMinor: d.vatMinor,
              totalMinor: d.totalMinor,
              baseCzkMinor: d.baseCzkMinor,
              vatCzkMinor: d.vatCzkMinor,
              hasHistoricalCzk: Boolean(d.hasHistoricalCzk),
              ...hist,
              wasTaxed: d.wasTaxed,
            };
          }),
          currency: inv.currency,
          vatMode: inv.vatMode as VatMode,
          vatRegime: resolvedVatRegime,
          pdpCode: inv.pdpCode ?? "",
          originalDocumentNumber: inv.originalDocumentNumber ?? "",
          originalDuzp: inv.originalDuzp ?? "",
          correctionReason: inv.correctionReason ?? "",
          correctionType: inv.correctionType ?? "",
          roundToWhole: inv.roundToWhole,
          showQr: inv.showQr,
          noteBefore: settlement.noteBefore,
          settlementSourceNumber: settlement.managed ? settledProforma?.number : undefined,
          noteAfter: inv.noteAfter,
          items: items.map((it) => ({
            id: it.id,
            description: it.description,
            quantityStr: String(it.quantityMilli / 1000).replace(".", ","),
            unit: it.unit,
            unitPriceStr: String(it.unitPriceMinor / 100).replace(".", ","),
            vatRate: it.vatRate,
            taxCategory: (it.taxCategory || "standard") as LineTaxCategory,
            vatClassification: it.vatClassification,
            catalogItemId: it.catalogItemId,
            priceType: (it.priceType === "with_vat" ? "with_vat" : "without_vat") as PriceType,
          })),
        }}
      />
    );
  }

  const deleteEligibility = await checkIssuedDocumentDeletable(ctx.activeCompany.id, inv);

  return (
    <InvoiceDetailClient
      deleteEligibility={deleteEligibility}
      canEditVatClassification={isOwnerRole(ctx.role)}
      invoice={{
        id: inv.id,
        docType: (inv.docType as SalesDocType) || "invoice",
        number: inv.number,
        status: inv.status,
        quoteStatus: effectiveQuoteStatus(inv, issuedSettlement),
        printLanguage: inv.printLanguage === "en" ? "en" : "cs",
        priceType: (inv.priceType as PriceType) || "without_vat",
        proformaDeductionMinor: inv.proformaDeductionMinor,
        issueDate: inv.issueDate,
        duzp: inv.duzp,
        dueDate: inv.dueDate,
        paymentMethod: inv.paymentMethod,
        paymentChannel: inv.paymentChannel,
        subjectToEet: inv.subjectToEet,
        variableSymbol: inv.variableSymbol,
        constantSymbol: inv.constantSymbol,
        specificSymbol: inv.specificSymbol ?? "",
        discountPercent: inv.discountPercent,
        currency: inv.currency,
        exchangeRate:
          inv.currency.toUpperCase() === "CZK"
            ? 1
            : (resolveTaxDocHistoricalRate(inv, inv.currency).historicalRate ?? 0),
        exchangeRateAmount:
          inv.currency.toUpperCase() === "CZK"
            ? 1
            : (resolveTaxDocHistoricalRate(inv, inv.currency).historicalRateAmount ?? 1),
        exchangeRateDate: inv.exchangeRateDate ?? null,
        exchangeRateSource: inv.exchangeRateSource,
        vatMode: inv.vatMode as VatMode,
        vatRegime: resolvedVatRegime,
        pdpCode: inv.pdpCode ?? "",
        vatClause: inv.vatClause ?? "",
        originalDocumentNumber: inv.originalDocumentNumber ?? "",
        originalDuzp: inv.originalDuzp ?? null,
        correctionReason: inv.correctionReason ?? "",
        sentAt: inv.sentAt ?? null,
        exportedAt: inv.exportedAt ?? null,
        cancelledAt: inv.cancelledAt ?? null,
        cancelReason: inv.cancelReason ?? "",
        roundToWhole: inv.roundToWhole,
        showQr: inv.showQr,
        spaydString: inv.spaydString,
        noteBefore: inv.noteBefore,
        noteAfter: inv.noteAfter,
        totalMinor: inv.totalMinor,
        vatTotalMinor: inv.vatTotalMinor,
        // Stejný přepočet do Kč uloženým kurzem jako v seznamu faktur a v MCP (totalCzk);
        // u konceptu bez uložené částky v Kč dopočte hodnotu místo „0 Kč“.
        totalCzkMinor: resolveStoredCzkMinor({
          currency: inv.currency,
          exchangeRate: inv.exchangeRate,
          exchangeRateAmount: inv.exchangeRateAmount,
          exchangeRateMilli: inv.exchangeRateMilli,
          exchangeRateSource: inv.exchangeRateSource,
          minor: inv.totalMinor,
          storedCzkMinor: inv.totalCzkMinor,
        }),
        vatTotalCzkMinor: inv.vatTotalCzkMinor,
        paidMinor: inv.paidMinor,
        supplier,
        customer,
        bank,
        items: items.map((it) => ({
          ...it,
          priceType: (it.priceType === "with_vat" ? "with_vat" : "without_vat") as PriceType,
          taxCategory: (it.taxCategory || "standard") as LineTaxCategory,
        })),
        payments: allocs,
        attachments,
        emails,
        advanceDeductions,
        auditEvents,
        taxDocsByPayment,
        derived: deriveInvoiceStatus(inv),
      }}
    />
  );
}
