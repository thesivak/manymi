import { NextResponse } from "next/server";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
  documentAuditEvents,
  invoiceAdvanceDeductions,
  invoiceItems,
  invoices,
  paymentAllocations,
  payments,
} from "@/db/schema";
import { PAYMENT_CHANNELS } from "@/lib/domain/eet";
import { getAuthContext } from "@/lib/auth";
import { BANK_ACCOUNT_SOURCES } from "@/lib/domain/bank-account-choice";
import {
  cancelIssuedDocument,
  deleteDocument,
  DocumentDomainError,
  updateOrIssueDraft,
} from "@/lib/domain/documents";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import type { PriceType, VatMode } from "@/lib/domain/money";
import type { LineTaxCategory, VatRegime } from "@/lib/domain/tax";
import { isOutdatedInvoiceForm, OUTDATED_FORM } from "@/lib/invoice-form-version";
import { requireWriteAccess } from "@/lib/permissions";

const vatRegimeEnum = z.enum([
  "domestic",
  "domestic_rc_92a",
  "eu_service_rc",
  "eu_goods_exempt",
  "export_goods_exempt",
  "third_country_service",
  "exempt_without_credit",
  "non_vat",
]);

const lineTaxCategoryEnum = z.enum([
  "standard",
  "exempt_books_71i",
  "exempt_without_credit",
  "domestic_rc_92a",
  "eu_service_rc",
  "eu_goods_exempt",
  "export_goods_exempt",
  "third_country_service",
  "out_of_scope",
  "non_vat",
]);

const itemSchema = z.object({
  /** ID uložené položky (zachová se); neznámé ID dostane nové. */
  id: z.string().trim().max(100).optional(),
  description: z.string().trim().min(1),
  quantityMilli: z.number().int().refine((v) => v !== 0, "Množství nesmí být nula."),
  unit: z.string().trim().min(1).default("ks"),
  unitPriceMinor: z.number().int(),
  priceType: z.enum(["without_vat", "with_vat"]).optional(),
  catalogItemId: z.string().nullable().optional(),
  vatRate: z.number().int().refine((v) => v === 0 || v === 12 || v === 21),
  taxCategory: lineTaxCategoryEnum.optional(),
  vatClassification: z.string().trim().max(10).nullable().optional(),
  pdpCode: z.string().trim().optional().default(""),
});

const patchSchema = z.object({
  action: z
    .enum(["update", "issue", "cancel", "restore", "update_metadata"])
    .optional()
    .default("update"),
  reason: z.string().trim().optional(),
  /** `updatedAt` dokladu, ze kterého editor vychází (pro celý formulář povinné); jiná uložená revize = 409. */
  expectedUpdatedAt: z.string().trim().min(1).optional(),
  /** Celková částka, se kterou uživatel potvrdil přepočet konceptu při vystavení (viz 409 `amounts_confirmation_required`). */
  confirmRecalculatedTotalMinor: z.number().int().optional(),
  /** DPH k témuž potvrzení (stejná celková částka může mít po změně záloh jinou daň). */
  confirmRecalculatedVatTotalMinor: z.number().int().optional(),
  sequenceId: z.string().nullable().optional(),
  priceType: z.enum(["without_vat", "with_vat"]).optional(),
  printLanguage: z.enum(["cs", "en"]).optional(),
  number: z.string().trim().optional(),
  customer: z
    .object({
      name: z.string().trim().optional().default(""),
      ico: z.string().trim().optional().default(""),
      dic: z.string().trim().optional().default(""),
      vatPayer: z.boolean().optional().default(false),
      street: z.string().trim().optional().default(""),
      city: z.string().trim().optional().default(""),
      zip: z.string().trim().optional().default(""),
      country: z.string().trim().optional().default("Česká republika"),
      email: z.string().trim().optional().default(""),
    })
    .optional(),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  duzp: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  paymentMethod: z.enum(["bank_transfer", "cash", "card"]).optional(),
  /** Prodejka: okolnost platby a příznak EET (null = výchozí podle způsobu úhrady). */
  paymentChannel: z.enum(PAYMENT_CHANNELS).nullable().optional(),
  subjectToEet: z.boolean().nullable().optional(),
  bankAccountId: z.string().nullable().optional(),
  bankAccountSource: z.enum(BANK_ACCOUNT_SOURCES).nullable().optional(),
  contactId: z.string().trim().max(100).nullable().optional(),
  /** Při vystavení založit nenavázaného odběratele do adresáře (koncept ho nezakládá). */
  saveContact: z.boolean().optional(),
  bankAccountNumber: z.string().trim().optional(),
  bankIban: z.string().trim().optional(),
  bankSwift: z.string().trim().optional(),
  variableSymbol: z.string().trim().optional(),
  variableSymbolSource: z.enum(["explicit", "auto"]).optional(),
  constantSymbol: z.string().trim().optional(),
  specificSymbol: z.string().trim().optional(),
  orderNumber: z.string().trim().optional(),
  discountPercent: z.number().int().min(0).max(100).optional(),
  // Podporu měny posuzuje doména, a jen při změně: starší koncept v jiné měně (ruční kurz) jde dál upravit.
  currency: z.string().trim().min(1).max(8).optional(),
  exchangeRateMilli: z.number().int().positive().optional(),
  exchangeRate: z.union([z.string(), z.number()]).optional(),
  exchangeRateAmount: z.number().int().positive().optional(),
  exchangeRateDate: z.string().nullable().optional(),
  exchangeRateSource: z
    .enum(["czk", "cnb", "fixed", "manual", "inherited"])
    .optional(),
  vatMode: z.enum(["standard", "reverse_charge", "non_vat"]).optional(),
  vatRegime: vatRegimeEnum.optional(),
  pdpCode: z.string().trim().optional(),
  roundToWhole: z.boolean().optional(),
  showQr: z.boolean().optional(),
  noteBefore: z.string().optional(),
  noteAfter: z.string().optional(),
  internalNote: z.string().optional(),
  tags: z.array(z.string().trim()).optional(),
  originalDocumentNumber: z.string().trim().optional(),
  originalDuzp: z.string().nullable().optional(),
  correctionReason: z.string().trim().optional(),
  correctionType: z.enum(["base_42", "tax_43", ""]).optional(),
  advanceDeductionTargets: z
    .array(
      z.object({
        sourceTaxDocumentId: z.string().nullable().optional(),
        sourceNumber: z.string().trim().max(64).nullable().optional(),
        taxRate: z.number().int().min(0).max(100),
        targetTaxRate: z.number().int().min(0).max(100).nullable(),
      }),
    )
    .max(50)
    .optional(),
  items: z.array(itemSchema).min(1).optional(),
});

export async function GET(
  _req: Request,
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

  const [items, allocs, deductions, audit] = await Promise.all([
    db
      .select()
      .from(invoiceItems)
      .where(eq(invoiceItems.invoiceId, inv.id))
      .orderBy(asc(invoiceItems.position)),
    db
      .select({
        allocationId: paymentAllocations.id,
        amountMinor: paymentAllocations.amountMinor,
        paymentId: payments.id,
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
      .select()
      .from(invoiceAdvanceDeductions)
      .where(
        and(
          eq(invoiceAdvanceDeductions.invoiceId, inv.id),
          eq(invoiceAdvanceDeductions.companyId, ctx.activeCompany.id),
        ),
      ),
    db
      .select()
      .from(documentAuditEvents)
      .where(
        and(
          eq(documentAuditEvents.companyId, ctx.activeCompany.id),
          eq(documentAuditEvents.documentId, inv.id),
        ),
      )
      .orderBy(desc(documentAuditEvents.createdAt)),
  ]);

  return NextResponse.json({
    data: {
      ...inv,
      supplier: JSON.parse(inv.supplierSnapshotJson),
      customer: JSON.parse(inv.customerSnapshotJson),
      bank: JSON.parse(inv.bankSnapshotJson),
      items,
      payments: allocs,
      advanceDeductions: deductions,
      auditEvents: audit,
      derivedStatus: deriveInvoiceStatus(inv),
    },
  });
}

export async function PATCH(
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
  const [existing] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.companyId, ctx.activeCompany.id)));
  if (!existing) {
    return NextResponse.json({ error: "Faktura nenalezena." }, { status: 404 });
  }

  const body = await req.json().catch(() => null);
  if (isOutdatedInvoiceForm(body, "update")) return NextResponse.json(OUTDATED_FORM, { status: 409 });
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná data faktury." },
      { status: 400 },
    );
  }
  const input = parsed.data;

  // Tiché obnovení stornovaného dokladu na vystavený je v rozporu se zákonem o účetnictví / ZDPH.
  if (input.action === "restore") {
    return NextResponse.json(
      {
        error:
          "Stornovaný doklad nelze obnovit. Vystavte nový doklad (např. přes „Kopírovat doklad“).",
      },
      { status: 409 },
    );
  }

  if (input.action === "cancel") {
    try {
      const res = await cancelIssuedDocument({
        companyId: ctx.activeCompany.id,
        invoiceId: existing.id,
        reason: input.reason ?? "",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "web",
      });
      return NextResponse.json({ ok: true, status: res.status });
    } catch (err) {
      if (err instanceof DocumentDomainError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }

  // Neúčetní provozní metadata (interní poznámka, štítky) smí změnit vlastník i u vystaveného dokladu.
  if (input.action === "update_metadata") {
    const now = new Date().toISOString();
    await db
      .update(invoices)
      .set({
        ...(input.internalNote !== undefined ? { internalNote: input.internalNote } : {}),
        ...(input.tags !== undefined ? { tagsJson: JSON.stringify(input.tags) } : {}),
        updatedAt: now,
      })
      .where(and(eq(invoices.id, existing.id), eq(invoices.companyId, ctx.activeCompany.id)));
    return NextResponse.json({ ok: true, id: existing.id, status: existing.status });
  }

  // Finanční a právní pole: pouze nad konceptem (`status === "draft"`).
  try {
    const updated = await updateOrIssueDraft({
      company: ctx.activeCompany,
      existing,
      expectedUpdatedAt: input.expectedUpdatedAt,
      actorUserId: ctx.userId,
      actorLabel: ctx.userEmail || "web",
      action: input.action === "issue" ? "issue" : "update",
      confirmRecalculatedTotalMinor: input.confirmRecalculatedTotalMinor,
      confirmRecalculatedVatTotalMinor: input.confirmRecalculatedVatTotalMinor,
      sequenceId: input.sequenceId,
      number: input.number,
      contactId: input.contactId,
      saveContact: input.saveContact,
      customer: input.customer,
      issueDate: input.issueDate,
      duzp: input.duzp,
      dueDate: input.dueDate,
      paymentMethod: input.paymentMethod,
      paymentChannel: input.paymentChannel,
      subjectToEet: input.subjectToEet,
      bankAccountId: input.bankAccountId,
      bankAccountSource: input.bankAccountSource,
      bankAccountNumber: input.bankAccountNumber,
      bankIban: input.bankIban,
      bankSwift: input.bankSwift,
      variableSymbol: input.variableSymbol,
      variableSymbolSource: input.variableSymbolSource,
      constantSymbol: input.constantSymbol,
      specificSymbol: input.specificSymbol,
      orderNumber: input.orderNumber,
      discountPercent: input.discountPercent,
      currency: input.currency,
      exchangeRate: input.exchangeRate,
      exchangeRateAmount: input.exchangeRateAmount,
      exchangeRateDate: input.exchangeRateDate,
      exchangeRateSource: input.exchangeRateSource,
      exchangeRateMilli: input.exchangeRateMilli,
      printLanguage: input.printLanguage,
      priceType: input.priceType as PriceType | undefined,
      vatMode: input.vatMode as VatMode | undefined,
      vatRegime: input.vatRegime as VatRegime | undefined,
      pdpCode: input.pdpCode,
      roundToWhole: input.roundToWhole,
      showQr: input.showQr,
      noteBefore: input.noteBefore,
      noteAfter: input.noteAfter,
      internalNote: input.internalNote,
      originalDocumentNumber: input.originalDocumentNumber,
      originalDuzp: input.originalDuzp,
      correctionReason: input.correctionReason,
      correctionType: input.correctionType,
      advanceDeductionTargets: input.advanceDeductionTargets,
      items: input.items?.map((it) => ({
        ...it,
        taxCategory: it.taxCategory as LineTaxCategory | undefined,
        vatClassification: it.vatClassification,
      })),
    });

    return NextResponse.json({
      ok: true,
      id: updated.id,
      number: updated.number,
      status: updated.status,
      warnings: updated.warnings,
    });
  } catch (err) {
    if (err instanceof DocumentDomainError) {
      return NextResponse.json(
        { error: err.message, warnings: err.warnings, ...err.details },
        { status: err.status },
      );
    }
    throw err;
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
  const body = (await req.json().catch(() => null)) as { reason?: unknown } | null;
  const reason = typeof body?.reason === "string" ? body.reason : undefined;

  try {
    const result = await deleteDocument({
      companyId: ctx.activeCompany.id,
      invoiceId: id,
      actorUserId: ctx.userId,
      actorLabel: ctx.userEmail || "web",
      reason,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof DocumentDomainError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
