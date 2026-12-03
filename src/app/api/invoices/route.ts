import { documentHasPaymentQr, taxDocumentReceiptProblem } from "@/lib/domain/derived-document";
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
  bankAccounts,
  catalogItems,
  contacts,
  invoiceItems,
  invoices,
  stockMovements,
} from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import {
  buildSpayd,
  czechAccountToIban,
  extractVariableSymbol,
  todayIso,
} from "@/lib/domain/czech";
import {
  calculateInvoiceTotals,
  DOC_TYPE_LABELS,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "@/lib/domain/money";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import {
  allocateDocumentNumber,
  isUniqueViolation,
  NumberingError,
} from "@/lib/domain/numbering";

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
});

const customerSchema = z.object({
  name: z.string().trim().min(1, "Vyplňte název odběratele."),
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
    .enum(["invoice", "proforma", "tax_document", "credit_note", "quote", "sales_receipt"])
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
  bankAccountId: z.string().optional().nullable(),
  bankAccountNumber: z.string().trim().optional().default(""),
  bankIban: z.string().trim().optional().default(""),
  bankSwift: z.string().trim().optional().default(""),
  variableSymbol: z.string().trim().optional().default(""),
  constantSymbol: z.string().trim().optional().default(""),
  orderNumber: z.string().trim().optional().default(""),
  discountPercent: z.number().int().min(0).max(100).default(0),
  currency: z.string().trim().default("CZK"),
  exchangeRateMilli: z.number().int().positive().optional().default(1000),
  printLanguage: z.enum(["cs", "en"]).optional().default("cs"),
  priceType: z.enum(["without_vat", "with_vat"]).optional().default("without_vat"),
  vatMode: z.enum(["standard", "reverse_charge", "non_vat"]).default("standard"),
  roundToWhole: z.boolean().default(false),
  showQr: z.boolean().default(true),
  proformaDeductionMinor: z.number().int().min(0).optional().default(0),
  relatedDocumentId: z.string().nullable().optional(),
  tags: z.array(z.string().trim()).optional().default([]),
  noteBefore: z.string().optional().default(""),
  noteAfter: z.string().optional().default(""),
  /** Daňový doklad k přijaté platbě: přijatá částka a datum přijetí (povinné při vystavení). */
  receivedAmountMinor: z.number().int().nullable().optional(),
  receivedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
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

  const body = await req.json().catch(() => null);
  const parsed = createInvoiceSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná data dokladu." },
      { status: 400 },
    );
  }

  const input = parsed.data;
  const company = ctx.activeCompany;
  const now = new Date().toISOString();
  const docType = input.docType as SalesDocType;

  // Všechny odkazy z požadavku musí patřit aktivní firmě (E25).
  const catalogIds = [
    ...new Set(input.items.map((it) => it.catalogItemId).filter((v): v is string => Boolean(v))),
  ];
  const [contactRows, bankRows, relatedRows, catalogRows] = await Promise.all([
    input.contactId
      ? db
          .select({ id: contacts.id })
          .from(contacts)
          .where(and(eq(contacts.id, input.contactId), eq(contacts.companyId, company.id)))
      : Promise.resolve([]),
    input.bankAccountId
      ? db
          .select()
          .from(bankAccounts)
          .where(
            and(eq(bankAccounts.id, input.bankAccountId), eq(bankAccounts.companyId, company.id)),
          )
      : Promise.resolve([]),
    input.relatedDocumentId
      ? db
          .select({ id: invoices.id })
          .from(invoices)
          .where(
            and(eq(invoices.id, input.relatedDocumentId), eq(invoices.companyId, company.id)),
          )
      : Promise.resolve([]),
    catalogIds.length > 0
      ? db
          .select()
          .from(catalogItems)
          .where(and(inArray(catalogItems.id, catalogIds), eq(catalogItems.companyId, company.id)))
      : Promise.resolve([]),
  ]);
  if (input.contactId && !contactRows[0]) {
    return NextResponse.json(
      { error: "Vybraný kontakt nepatří do aktivní firmy." },
      { status: 400 },
    );
  }
  if (input.bankAccountId && !bankRows[0]) {
    return NextResponse.json(
      { error: "Vybraný bankovní účet nepatří do aktivní firmy." },
      { status: 400 },
    );
  }
  if (input.relatedDocumentId && !relatedRows[0]) {
    return NextResponse.json(
      { error: "Související doklad nepatří do aktivní firmy." },
      { status: 400 },
    );
  }
  if (catalogRows.length !== catalogIds.length) {
    return NextResponse.json(
      { error: "Položka ceníku nepatří do aktivní firmy." },
      { status: 400 },
    );
  }
  const catalogById = new Map(catalogRows.map((c) => [c.id, c]));

  // Bank account snapshot
  let bankSnapshot = {
    label: "",
    accountNumber: input.bankAccountNumber,
    iban: input.bankIban || czechAccountToIban(input.bankAccountNumber),
    swift: input.bankSwift,
  };
  const acc = bankRows[0];
  if (acc) {
    bankSnapshot = {
      label: acc.label,
      accountNumber: acc.accountNumber,
      iban: acc.iban || czechAccountToIban(acc.accountNumber, acc.bankCode),
      swift: acc.swift,
    };
  }

  const effectiveVatMode: VatMode = company.vatPayer ? input.vatMode : "non_vat";
  const effectiveRound =
    input.paymentMethod === "cash" ? true : input.roundToWhole;

  const totals = calculateInvoiceTotals({
    items: input.items,
    vatMode: effectiveVatMode,
    roundToWhole: effectiveRound,
    discountPercent: input.discountPercent,
    priceType: input.priceType as PriceType,
    proformaDeductionMinor: input.proformaDeductionMinor,
  });

  const supplierSnapshot = {
    name: company.name,
    ico: company.ico,
    dic: company.dic,
    vatPayer: company.vatPayer,
    street: company.street,
    city: company.city,
    zip: company.zip,
    country: company.country,
    email: company.email,
    phone: company.phone,
    registryNote: company.registryNote,
  };

  const invoiceId = crypto.randomUUID();
  const status = input.action === "draft" ? "draft" : "issued";
  // Daňový doklad k přijaté platbě bez zapsané přijaté platby by byl falešným potvrzením úhrady.
  const taxReceipt =
    docType === "tax_document"
      ? { receivedMinor: input.receivedAmountMinor ?? 0, receivedAt: input.receivedAt ?? null }
      : null;
  if (taxReceipt) {
    const problem = taxDocumentReceiptProblem({
      status,
      totalMinor: totals.totalMinor,
      receivedMinor: taxReceipt.receivedMinor,
      receivedAt: taxReceipt.receivedAt,
      today: todayIso(),
    });
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  }
  // Prodejky (sales receipts) are paid immediately on issue
  const immediatePaidMinor =
    docType === "sales_receipt" && status === "issued" ? totals.totalMinor : 0;

  let finalNumber: string;
  try {
    // Kontakt, číslo z řady, hlavička, položky i skladové pohyby v jedné transakci —
    // při chybě se nic nezapíše a číslo se nespotřebuje (N01/E03/E04).
    finalNumber = await db.transaction(async (tx) => {
      // Contact resolution
      let contactId = input.contactId || null;
      if (!contactId && input.saveContact && input.customer.name) {
        const existingByIco = input.customer.ico
          ? await tx
              .select({ id: contacts.id })
              .from(contacts)
              .where(
                and(
                  eq(contacts.companyId, company.id),
                  eq(contacts.ico, input.customer.ico),
                ),
              )
              .orderBy(asc(contacts.createdAt), asc(contacts.id))
              .limit(1)
          : [];
        if (existingByIco[0]) {
          contactId = existingByIco[0].id;
        } else {
          contactId = crypto.randomUUID();
          await tx.insert(contacts).values({
            id: contactId,
            companyId: company.id,
            name: input.customer.name,
            ico: input.customer.ico,
            dic: input.customer.dic,
            vatPayer: input.customer.vatPayer,
            street: input.customer.street,
            city: input.customer.city,
            zip: input.customer.zip,
            country: input.customer.country,
            email: input.customer.email,
            phone: "",
            web: "",
            defaultDueDays: null,
            note: "",
            aresVerifiedAt: null,
            createdAt: now,
            updatedAt: now,
          });
        }
      }

      const allocated = await allocateDocumentNumber(tx, {
        companyId: company.id,
        docType,
        issueDate: input.issueDate,
        sequenceId: input.sequenceId || null,
        requestedNumber: input.number ?? "",
      });
      const number = allocated.number;

      const [dup] = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(and(eq(invoices.companyId, company.id), eq(invoices.number, number)));
      if (dup) {
        throw new NumberingError(
          `Doklad s číslem ${number} už existuje. Zvolte jiné číslo.`,
          409,
        );
      }

      const variableSymbol = input.variableSymbol.trim() || extractVariableSymbol(number);

      const spaydString =
        input.showQr &&
        bankSnapshot.iban &&
        totals.totalMinor > 0 &&
        documentHasPaymentQr(docType)
          ? buildSpayd({
              iban: bankSnapshot.iban,
              amountMinor: totals.totalMinor,
              currency: input.currency,
              dueDate: input.dueDate,
              variableSymbol,
              constantSymbol: input.constantSymbol,
              message: `${DOC_TYPE_LABELS[docType].short} ${number}`,
            })
          : "";

      await tx.insert(invoices).values({
        id: invoiceId,
        companyId: company.id,
        sequenceId: allocated.sequenceId,
        contactId,
        docType,
        number,
        status,
        quoteStatus: "open",
        description: input.description || input.items[0]?.description || "",
        issueDate: input.issueDate,
        duzp: input.duzp,
        dueDate: input.dueDate,
        paymentMethod: input.paymentMethod,
        variableSymbol,
        constantSymbol: input.constantSymbol,
        orderNumber: input.orderNumber,
        discountPercent: input.discountPercent,
        currency: input.currency,
        exchangeRateMilli: input.exchangeRateMilli,
        printLanguage: input.printLanguage,
        priceType: input.priceType,
        vatMode: effectiveVatMode,
        roundToWhole: effectiveRound,
        showQr: input.showQr,
        noteBefore: input.noteBefore,
        noteAfter: input.noteAfter,
        tagsJson: JSON.stringify(input.tags),
        relatedDocumentId: input.relatedDocumentId || null,
        proformaDeductionMinor: totals.proformaDeductionMinor,
        supplierSnapshotJson: JSON.stringify(supplierSnapshot),
        customerSnapshotJson: JSON.stringify(input.customer),
        bankSnapshotJson: JSON.stringify(bankSnapshot),
        subtotalMinor: totals.subtotalMinor,
        vatTotalMinor: totals.vatTotalMinor,
        roundingMinor: totals.roundingMinor,
        totalMinor: totals.totalMinor,
        paidMinor: taxReceipt ? taxReceipt.receivedMinor : immediatePaidMinor,
        spaydString,
        issuedAt: status === "issued" ? now : null,
        paidAt: taxReceipt
          ? taxReceipt.receivedAt
          : immediatePaidMinor > 0
            ? input.issueDate
            : null,
        createdAt: now,
        updatedAt: now,
      });

      await tx.insert(invoiceItems).values(
        input.items.map((it, i) => {
          const calc = totals.items[i];
          return {
            id: crypto.randomUUID(),
            invoiceId,
            position: i,
            description: it.description,
            quantityMilli: it.quantityMilli,
            unit: it.unit,
            unitPriceMinor: it.unitPriceMinor,
            priceType: it.priceType ?? input.priceType,
            catalogItemId: it.catalogItemId ?? null,
            vatRate: calc.effectiveVatRate,
            subtotalMinor: calc.subtotalMinor,
            vatMinor: calc.vatMinor,
            totalMinor: calc.totalMinor,
          };
        }),
      );

      // Auto stock out movement on issued invoice / sales receipt
      if (status === "issued" && (docType === "invoice" || docType === "sales_receipt")) {
        for (const it of input.items) {
          const cat = it.catalogItemId ? catalogById.get(it.catalogItemId) : undefined;
          if (!cat || !cat.trackStock) continue;
          const qty = Math.abs(it.quantityMilli);
          await tx.insert(stockMovements).values({
            id: crypto.randomUUID(),
            companyId: company.id,
            catalogItemId: cat.id,
            direction: "out",
            quantityMilli: qty,
            unitPriceMinor: it.unitPriceMinor,
            sourceDocType: docType,
            sourceDocId: invoiceId,
            note: `Výdej k dokladu ${number}`,
            movedAt: input.issueDate,
            createdAt: now,
          });
          await tx
            .update(catalogItems)
            .set({
              stockQuantityMilli: sql`${catalogItems.stockQuantityMilli} - ${qty}`,
              updatedAt: now,
            })
            .where(and(eq(catalogItems.id, cat.id), eq(catalogItems.companyId, company.id)));
        }
      }

      return number;
    });
  } catch (err) {
    if (err instanceof NumberingError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (isUniqueViolation(err)) {
      return NextResponse.json(
        { error: "Doklad s tímto číslem už existuje. Zkuste to prosím znovu nebo zvolte jiné číslo." },
        { status: 409 },
      );
    }
    throw err;
  }

  return NextResponse.json(
    { id: invoiceId, number: finalNumber, docType, status },
    { status: 201 },
  );
}
