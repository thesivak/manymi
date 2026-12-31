import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { bankAccounts, closedPeriods, companies, numberSequences } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { isRealIsoDate, NUMBER_PATTERNS, validateBankAccountInput } from "@/lib/domain/czech";
import { recordDocumentAudit } from "@/lib/domain/documents";
import { MAX_POHODA_IDS_LENGTH, parsePohodaVatMap } from "@/lib/domain/vat-classification";
import { requireOwner } from "@/lib/permissions";

const companyPatchSchema = z.object({
  name: z.string().trim().min(1, "Název firmy nesmí být prázdný."),
  ico: z.string().trim().default(""),
  dic: z.string().trim().default(""),
  vatPayer: z.boolean().default(true),
  vatStatus: z.enum(["vat_payer", "identified_person", "non_vat_payer"]).optional(),
  vatPeriod: z.enum(["monthly", "quarterly", "none"]).default("monthly"),
  street: z.string().trim().default(""),
  city: z.string().trim().default(""),
  zip: z.string().trim().default(""),
  country: z.string().trim().default("Česká republika"),
  email: z.string().trim().default(""),
  phone: z.string().trim().default(""),
  web: z.string().trim().default(""),
  registryNote: z.string().trim().default(""),
  /** Prázdné = NULL; chybějící pole (starší klient) hodnotu nemění. */
  registryNoteEn: z.string().trim().max(1000).nullable().transform((v) => v || null).optional(),
  defaultDueDays: z.number().int().min(0).max(365).default(14),
  defaultVatRate: z.number().int().refine((v) => v === 0 || v === 12 || v === 21).default(21),
  defaultRounding: z.boolean().default(false),
  defaultPriceType: z.enum(["without_vat", "with_vat"]).optional().default("without_vat"),
  defaultPrintLang: z.enum(["cs", "en"]).optional().default("cs"),
  defaultNoteBefore: z.string().optional().default(""),
  defaultNoteAfter: z.string().default(""),
  accountantEmail: z.string().trim().optional().default(""),
  reminderEnabled: z.boolean().optional().default(false),
  reminderDaysAfter: z.number().int().min(1).max(90).optional().default(7),
  thankYouEnabled: z.boolean().optional().default(false),
  annualPlanMinor: z.number().int().min(0).default(250000000),
  bankAccountNumber: z.string().trim().optional(),
  bankSwift: z.string().trim().optional(),
});

const settingsActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("add_bank"),
    label: z.string().trim().min(1, "Zadejte název účtu."),
    accountNumber: z.string().trim().optional().default(""),
    iban: z.string().trim().optional().default(""),
    swift: z.string().trim().optional().default(""),
    currency: z.string().trim().default("CZK"),
    isDefault: z.boolean().optional().default(false),
  }),
  z.object({
    kind: z.literal("delete_bank"),
    id: z.string().min(1),
  }),
  z.object({
    kind: z.literal("set_default_bank"),
    id: z.string().min(1),
  }),
  z.object({
    kind: z.literal("upsert_sequence"),
    id: z.string().optional(),
    docType: z
      .enum([
        "invoice",
        "proforma",
        "tax_document",
        "credit_note",
        "debit_note",
        "quote",
        "sales_receipt",
        "received_invoice",
        "receipt",
        "cash_in",
        "cash_out",
      ])
      .optional()
      .default("invoice"),
    name: z.string().trim().min(1),
    prefix: z
      .string()
      .trim()
      .default("")
      .refine((v) => !/[{}]/.test(v), "Prefix číselné řady nesmí obsahovat znaky { nebo }."),
    separator: z
      .string()
      .max(8)
      .refine((v) => !/[{}]/.test(v), "Oddělovač číselné řady nesmí obsahovat znaky { nebo }.")
      .optional()
      .default("-"),
    year: z.number().int().min(2000).max(2100),
    nextNumber: z.number().int().min(1),
    padding: z.number().int().min(1).max(8).default(4),
    pattern: z.enum(NUMBER_PATTERNS).optional(),
    isDefault: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("close_period"),
    closedThroughDuzp: z.string().refine(isRealIsoDate, "Neplatné datum uzávěrky."),
    note: z.string().trim().optional().default(""),
  }),
  z.object({
    kind: z.literal("reopen_period"),
    id: z.string().min(1),
  }),
  z.object({
    kind: z.literal("pohoda_vat_map"),
    map: z.record(
      z.string(),
      z.string().trim().max(MAX_POHODA_IDS_LENGTH, `Zkratka POHODY smí mít nejvýše ${MAX_POHODA_IDS_LENGTH} znaků.`),
    ),
  }),
]);

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  const [accounts, sequences, periods] = await Promise.all([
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
      .from(closedPeriods)
      .where(eq(closedPeriods.companyId, ctx.activeCompany.id))
      .orderBy(desc(closedPeriods.closedThroughDuzp)),
  ]);

  return NextResponse.json({
    company: ctx.activeCompany,
    companies: ctx.companies,
    bankAccounts: accounts,
    numberSequences: sequences,
    closedPeriods: periods,
  });
}

export async function PATCH(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  const forbidden = requireOwner(ctx, "Nastavení firmy může měnit pouze vlastník.");
  if (forbidden) return forbidden;
  const body = await req.json().catch(() => null);
  const parsed = companyPatchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná data firmy." },
      { status: 400 },
    );
  }

  const { bankAccountNumber, bankSwift, vatStatus: reqVatStatus, ...companyFields } = parsed.data;
  const resolvedVatStatus =
    reqVatStatus ?? (companyFields.vatPayer ? "vat_payer" : "non_vat_payer");
  const resolvedVatPayer = resolvedVatStatus === "vat_payer";
  const now = new Date().toISOString();

  let validatedBank: { accountNumber: string; bankCode: string; iban: string } | null = null;
  if (bankAccountNumber) {
    const check = validateBankAccountInput({ accountNumber: bankAccountNumber, currency: "CZK" });
    if (!check.ok) {
      return NextResponse.json({ error: check.error }, { status: 400 });
    }
    validatedBank = check;
  }

  await db
    .update(companies)
    .set({
      ...companyFields,
      vatStatus: resolvedVatStatus,
      vatPayer: resolvedVatPayer,
      vatPeriod: resolvedVatPayer ? companyFields.vatPeriod : "none",
      updatedAt: now,
    })
    .where(eq(companies.id, ctx.activeCompany.id));

  if (validatedBank) {
    const { accountNumber: normAccount, bankCode, iban } = validatedBank;
    // Stejný účet se nepřidává znovu: jen se nastaví jako výchozí.
    const [sameAccount] = await db
      .select({ id: bankAccounts.id })
      .from(bankAccounts)
      .where(and(eq(bankAccounts.companyId, ctx.activeCompany.id), eq(bankAccounts.accountNumber, normAccount)));
    await db
      .update(bankAccounts)
      .set({ isDefault: false })
      .where(eq(bankAccounts.companyId, ctx.activeCompany.id));
    const inferredCurrency = iban.startsWith("CZ") || bankCode ? "CZK" : "EUR";
    if (sameAccount) {
      await db.update(bankAccounts).set({ isDefault: true, iban, bankCode }).where(eq(bankAccounts.id, sameAccount.id));
    } else await db.insert(bankAccounts).values({
      id: crypto.randomUUID(),
      companyId: ctx.activeCompany.id,
      label: `Hlavní účet ${inferredCurrency}`,
      accountNumber: normAccount,
      bankCode,
      iban,
      swift: bankSwift ?? "",
      currency: inferredCurrency,
      isDefault: true,
      createdAt: now,
    });
  }

  const [updated] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, ctx.activeCompany.id));
  return NextResponse.json({ company: updated });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  const forbidden = requireOwner(ctx, "Nastavení firmy může měnit pouze vlastník.");
  if (forbidden) return forbidden;
  const body = await req.json().catch(() => null);
  const parsed = settingsActionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatný požadavek." },
      { status: 400 },
    );
  }

  const companyId = ctx.activeCompany.id;
  const now = new Date().toISOString();
  const data = parsed.data;

  if (data.kind === "pohoda_vat_map") {
    // Neznámé kódy a prázdná pole se zahodí; prázdná mapa = výchozí zkratky.
    const map = parsePohodaVatMap(JSON.stringify(data.map));
    await db
      .update(companies)
      .set({ pohodaVatMapJson: Object.keys(map).length > 0 ? JSON.stringify(map) : null, updatedAt: now })
      .where(eq(companies.id, companyId));
    return NextResponse.json({ ok: true, map });
  }

  if (data.kind === "add_bank") {
    const check = validateBankAccountInput({
      accountNumber: data.accountNumber,
      iban: data.iban,
      currency: data.currency,
    });
    if (!check.ok) {
      return NextResponse.json({ error: check.error }, { status: 400 });
    }
    if (data.isDefault) {
      await db
        .update(bankAccounts)
        .set({ isDefault: false })
        .where(eq(bankAccounts.companyId, companyId));
    }
    const id = crypto.randomUUID();
    await db.insert(bankAccounts).values({
      id,
      companyId,
      label: data.label,
      accountNumber: check.accountNumber,
      bankCode: check.bankCode,
      iban: check.iban,
      swift: data.swift,
      currency: data.currency.trim().toUpperCase() || "CZK",
      isDefault: data.isDefault,
      createdAt: now,
    });
    return NextResponse.json({ ok: true, id }, { status: 201 });
  }

  if (data.kind === "delete_bank") {
    await db
      .delete(bankAccounts)
      .where(and(eq(bankAccounts.id, data.id), eq(bankAccounts.companyId, companyId)));
    return NextResponse.json({ ok: true });
  }

  if (data.kind === "set_default_bank") {
    await db
      .update(bankAccounts)
      .set({ isDefault: false })
      .where(eq(bankAccounts.companyId, companyId));
    await db
      .update(bankAccounts)
      .set({ isDefault: true })
      .where(and(eq(bankAccounts.id, data.id), eq(bankAccounts.companyId, companyId)));
    return NextResponse.json({ ok: true });
  }

  if (data.kind === "upsert_sequence") {
    if (data.isDefault) {
      await db
        .update(numberSequences)
        .set({ isDefault: false })
        .where(
          and(
            eq(numberSequences.companyId, companyId),
            eq(numberSequences.docType, data.docType),
            eq(numberSequences.year, data.year),
          ),
        );
    }
    if (data.id) {
      await db
        .update(numberSequences)
        .set({
          name: data.name,
          prefix: data.prefix,
          separator: data.separator,
          year: data.year,
          nextNumber: data.nextNumber,
          padding: data.padding,
          ...(data.pattern ? { pattern: data.pattern } : {}),
          ...(data.isDefault !== undefined ? { isDefault: data.isDefault } : {}),
        })
        .where(and(eq(numberSequences.id, data.id), eq(numberSequences.companyId, companyId)));
      return NextResponse.json({ ok: true, id: data.id });
    }
    const id = crypto.randomUUID();
    await db.insert(numberSequences).values({
      id,
      companyId,
      docType: data.docType,
      name: data.name,
      prefix: data.prefix,
      separator: data.separator,
      year: data.year,
      nextNumber: data.nextNumber,
      padding: data.padding,
      pattern: data.pattern,
      isDefault: data.isDefault ?? false,
      createdAt: now,
    });
    return NextResponse.json({ ok: true, id }, { status: 201 });
  }

  if (data.kind === "close_period") {
    const id = crypto.randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(closedPeriods).values({
        id,
        companyId,
        closedThroughDuzp: data.closedThroughDuzp,
        closedBy: ctx.userEmail || ctx.userId,
        note: data.note,
        createdAt: now,
      });
      await recordDocumentAudit(tx, {
        companyId,
        documentId: id,
        action: "period_closed",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "owner",
        reason: data.note,
        detail: { closedThroughDuzp: data.closedThroughDuzp },
        now,
      });
    });
    return NextResponse.json({ ok: true, id, closedThroughDuzp: data.closedThroughDuzp }, { status: 201 });
  }

  if (data.kind === "reopen_period") {
    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(closedPeriods)
        .where(and(eq(closedPeriods.id, data.id), eq(closedPeriods.companyId, companyId)));
      if (!existing) return;
      await tx
        .delete(closedPeriods)
        .where(and(eq(closedPeriods.id, data.id), eq(closedPeriods.companyId, companyId)));
      await recordDocumentAudit(tx, {
        companyId,
        documentId: data.id,
        action: "period_reopened",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "owner",
        detail: { closedThroughDuzp: existing.closedThroughDuzp },
        now,
      });
    });
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: "Neznámá akce." }, { status: 400 });
}
