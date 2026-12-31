import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { PAYMENT_CHANNELS } from "@/lib/domain/eet";
import { BANK_ACCOUNT_SOURCES } from "@/lib/domain/bank-account-choice";
import { isSupportedCurrency, unsupportedCurrencyMessage } from "@/lib/domain/currencies";
import { db } from "@/db";
import { invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { createOrIssueDocument, DocumentDomainError } from "@/lib/domain/documents";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import type { PriceType, SalesDocType, VatMode } from "@/lib/domain/money";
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
  description: z.string().trim().min(1, "Vyplňte popis položky."),
  quantityMilli: z.number().int().refine((v) => v !== 0, "Množství nesmí být nula."),
  unit: z.string().trim().min(1).default("ks"),
  unitPriceMinor: z.number().int(),
  priceType: z.enum(["without_vat", "with_vat"]).optional().default("without_vat"),
  catalogItemId: z.string().nullable().optional(),
  vatRate: z.number().int().refine((v) => v === 0 || v === 12 || v === 21, {
    message: "Podporované sazby DPH jsou 0 %, 12 % a 21 %.",
  }),
  taxCategory: lineTaxCategoryEnum.optional(),
  vatClassification: z.string().trim().max(10).nullable().optional(),
  pdpCode: z.string().trim().optional().default(""),
});

const customerSchema = z.object({
  // Prodejka (zjednodušený daňový doklad § 30a ZDPH) nemusí mít uvedeného odběratele; ostatní hlídá validateForIssue.
  name: z.string().trim().optional().default(""),
  ico: z.string().trim().optional().default(""),
  dic: z.string().trim().optional().default(""),
  vatPayer: z.boolean().optional().default(false),
  street: z.string().trim().optional().default(""),
  city: z.string().trim().optional().default(""),
  zip: z.string().trim().optional().default(""),
  country: z.string().trim().optional().default("Česká republika"),
  email: z.string().trim().optional().default(""),
});

const createInvoiceSchema = z.object({
  action: z.enum(["draft", "issue"]).default("issue"),
  docType: z
    .enum([
      "invoice",
      "proforma",
      "tax_document",
      "credit_note",
      "debit_note",
      "quote",
      "sales_receipt",
    ])
    .default("invoice"),
  sequenceId: z.string().optional().nullable(),
  number: z.string().trim().optional(),
  contactId: z.string().optional().nullable(),
  saveContact: z.boolean().optional().default(true),
  description: z.string().trim().optional().default(""),
  customer: customerSchema,
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  duzp: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  paymentMethod: z.enum(["bank_transfer", "cash", "card"]).default("bank_transfer"),
  /** Prodejka: okolnost platby a příznak EET (null = výchozí podle způsobu úhrady). */
  paymentChannel: z.enum(PAYMENT_CHANNELS).nullable().optional(),
  subjectToEet: z.boolean().nullable().optional(),
  bankAccountId: z.string().optional().nullable(),
  bankAccountSource: z.enum(BANK_ACCOUNT_SOURCES).optional().nullable(),
  bankAccountNumber: z.string().trim().optional().default(""),
  bankIban: z.string().trim().optional().default(""),
  bankSwift: z.string().trim().optional().default(""),
  variableSymbol: z.string().trim().optional().default(""),
  variableSymbolSource: z.enum(["explicit", "auto"]).optional(),
  constantSymbol: z.string().trim().optional().default(""),
  specificSymbol: z.string().trim().optional().default(""),
  orderNumber: z.string().trim().optional().default(""),
  discountPercent: z.number().int().min(0).max(100).default(0),
  currency: z
    .string()
    .trim()
    .default("CZK")
    .refine((v) => isSupportedCurrency(v), { error: (iss) => unsupportedCurrencyMessage(String(iss.input ?? "")) }),
  /** Měna předvyplněná automaticky (`auto`), nebo zvolená uživatelem; bez uvedení se bere jako zvolená. */
  currencySource: z.enum(["explicit", "auto"]).optional(),
  exchangeRateMilli: z.number().int().positive().optional(),
  exchangeRate: z.union([z.string(), z.number()]).optional(),
  exchangeRateAmount: z.number().int().positive().optional(),
  exchangeRateDate: z.string().nullable().optional(),
  exchangeRateSource: z
    .enum(["czk", "cnb", "fixed", "manual", "inherited"])
    .optional(),
  /** Jazyk dokladu; bez něj výchozí jazyk navázaného odběratele, jinak čeština. */
  printLanguage: z.enum(["cs", "en"]).optional(),
  /** Jazyk předvyplněný automaticky (`auto`), nebo zvolený uživatelem; bez uvedení se bere jako zvolený. */
  printLanguageSource: z.enum(["explicit", "auto"]).optional(),
  priceType: z.enum(["without_vat", "with_vat"]).optional().default("without_vat"),
  vatMode: z.enum(["standard", "reverse_charge", "non_vat"]).optional().default("standard"),
  vatRegime: vatRegimeEnum.optional(),
  pdpCode: z.string().trim().optional().default(""),
  roundToWhole: z.boolean().default(false),
  showQr: z.boolean().default(true),
  proformaDeductionMinor: z.number().int().min(0).optional().default(0),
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
  relatedDocumentId: z.string().nullable().optional(),
  /** Částky zobrazené v editoru, u vyúčtování zálohy povinné; jiný konečný výpočet při vystavení = 409 `amounts_confirmation_required`. */
  expectedAmounts: z
    .object({
      subtotalMinor: z.number().int(),
      vatTotalMinor: z.number().int(),
      roundingMinor: z.number().int(),
      totalMinor: z.number().int(),
    })
    .optional(),
  originalDocumentNumber: z.string().trim().optional().default(""),
  originalDuzp: z.string().nullable().optional(),
  correctionReason: z.string().trim().optional().default(""),
  correctionType: z.enum(["base_42", "tax_43", ""]).optional().default(""),
  tags: z.array(z.string().trim()).optional().default([]),
  noteBefore: z.string().optional().default(""),
  noteAfter: z.string().optional().default(""),
  internalNote: z.string().optional().default(""),
  idempotencyKey: z.string().trim().max(128).optional().nullable(),
  items: z.array(itemSchema).min(1, "Přidejte alespoň jednu položku dokladu."),
});

export async function GET(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  const url = new URL(req.url);
  const docType = url.searchParams.get("docType");

  const rows = await db
    .select()
    .from(invoices)
    .where(
      docType
        ? and(eq(invoices.companyId, ctx.activeCompany.id), eq(invoices.docType, docType))
        : eq(invoices.companyId, ctx.activeCompany.id),
    )
    .orderBy(desc(invoices.issueDate), desc(invoices.createdAt));

  return NextResponse.json({
    data: rows.map((inv) => ({
      ...inv,
      customer: JSON.parse(inv.customerSnapshotJson),
      derivedStatus: deriveInvoiceStatus(inv),
    })),
  });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const body = await req.json().catch(() => null);
  if (isOutdatedInvoiceForm(body, "create")) return NextResponse.json(OUTDATED_FORM, { status: 409 });
  const parsed = createInvoiceSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná data dokladu." },
      { status: 400 },
    );
  }

  const input = parsed.data;
  const headerIdemKey = req.headers.get("idempotency-key")?.trim().slice(0, 128) || null;
  const effectiveIdempotencyKey = input.idempotencyKey?.trim() || headerIdemKey;
  // Vyúčtování bez zobrazených částek (API, starší klient) může mít větu o vyúčtování v úvodním textu:
  // doklad by nesl dvě různé částky zálohy.
  if (input.docType === "invoice" && input.relatedDocumentId && !input.expectedAmounts) {
    const [settled] = await db
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.id, input.relatedDocumentId),
          eq(invoices.companyId, ctx.activeCompany.id),
          eq(invoices.docType, "proforma"),
        ),
      );
    if (settled) {
      return NextResponse.json(
        { error: "Aplikace se mezitím aktualizovala. Obnovte stránku a vyúčtování zálohy zadejte znovu, aby souhlasila odečtená záloha." },
        { status: 409 },
      );
    }
  }
  try {
    const created = await createOrIssueDocument({
      company: ctx.activeCompany,
      actorUserId: ctx.userId,
      actorLabel: ctx.userEmail || "web",
      action: input.action,
      docType: input.docType as SalesDocType,
      idempotencyKey: effectiveIdempotencyKey,
      sequenceId: input.sequenceId,
      number: input.number,
      contactId: input.contactId,
      saveContact: input.saveContact,
      description: input.description,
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
      currencySource: input.currencySource,
      exchangeRate: input.exchangeRate,
      exchangeRateAmount: input.exchangeRateAmount,
      exchangeRateDate: input.exchangeRateDate,
      exchangeRateSource: input.exchangeRateSource,
      exchangeRateMilli: input.exchangeRateMilli,
      printLanguage: input.printLanguage,
      printLanguageSource: input.printLanguageSource,
      priceType: input.priceType as PriceType,
      vatMode: input.vatMode as VatMode,
      vatRegime: input.vatRegime as VatRegime | undefined,
      pdpCode: input.pdpCode,
      roundToWhole: input.roundToWhole,
      showQr: input.showQr,
      proformaDeductionMinor: input.proformaDeductionMinor,
      advanceDeductionTargets: input.advanceDeductionTargets,
      relatedDocumentId: input.relatedDocumentId,
      expectedAmounts: input.expectedAmounts,
      originalDocumentNumber: input.originalDocumentNumber,
      originalDuzp: input.originalDuzp,
      correctionReason: input.correctionReason,
      correctionType: input.correctionType,
      tags: input.tags,
      noteBefore: input.noteBefore,
      noteAfter: input.noteAfter,
      internalNote: input.internalNote,
      items: input.items.map((it) => ({
        ...it,
        taxCategory: it.taxCategory as LineTaxCategory | undefined,
        vatClassification: it.vatClassification,
      })),
    });

    return NextResponse.json(
      {
        id: created.id,
        number: created.number,
        docType: created.docType,
        status: created.status,
        warnings: created.warnings,
      },
      { status: 201 },
    );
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
