import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, ensureDatabaseReady } from "@/db";
import {
  bankAccounts,
  cashVouchers,
  companies,
  companyMemberships,
  invoices,
  numberSequences,
  purchases,
  userPreferences,
} from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { validateBankAccountInput } from "@/lib/domain/czech";

const createCompanySchema = z.object({
  name: z.string().trim().min(1, "Zadejte název firmy."),
  ico: z.string().trim().optional().default(""),
  dic: z.string().trim().optional().default(""),
  vatPayer: z.boolean().optional().default(true),
  vatStatus: z.enum(["vat_payer", "identified_person", "non_vat_payer"]).optional(),
  vatPeriod: z.enum(["monthly", "quarterly", "none"]).optional(),
  street: z.string().trim().optional().default(""),
  city: z.string().trim().optional().default(""),
  zip: z.string().trim().optional().default(""),
  email: z.string().trim().optional().default(""),
  registryNote: z.string().trim().optional().default(""),
  accountNumber: z.string().trim().optional().default(""),
  swift: z.string().trim().optional().default(""),
});

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  return NextResponse.json({
    activeCompanyId: ctx.activeCompany.id,
    companies: ctx.companies,
  });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = createCompanySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná data firmy." },
      { status: 400 },
    );
  }

  await ensureDatabaseReady();
  const now = new Date().toISOString();
  const year = new Date().getFullYear();
  const companyId = crypto.randomUUID();
  const input = parsed.data;
  const normalizedIco = input.ico.replace(/\D/g, "");

  if (normalizedIco) {
    const duplicate = ctx.companies.find(
      (c) => c.ico.replace(/\D/g, "") === normalizedIco,
    );
    if (duplicate) {
      return NextResponse.json(
        { error: `Firma s IČO ${normalizedIco} (${duplicate.name}) už ve vašem účtu existuje.` },
        { status: 409 },
      );
    }
  }

  let validatedBank: { accountNumber: string; bankCode: string; iban: string } | null = null;
  if (input.accountNumber) {
    const check = validateBankAccountInput({ accountNumber: input.accountNumber, currency: "CZK" });
    if (!check.ok) {
      return NextResponse.json({ error: check.error }, { status: 400 });
    }
    validatedBank = check;
  }

  const resolvedVatStatus =
    input.vatStatus ?? (input.vatPayer ? "vat_payer" : "non_vat_payer");
  const isVatPayer = resolvedVatStatus === "vat_payer";

  await db.insert(companies).values({
    id: companyId,
    name: input.name,
    ico: normalizedIco || input.ico,
    // Identifikovaná osoba i plátce DPH si DIČ ponechávají (neplátce bez IO jej nemá).
    dic: resolvedVatStatus === "non_vat_payer" ? "" : input.dic,
    vatPayer: isVatPayer,
    vatStatus: resolvedVatStatus,
    vatPeriod: !isVatPayer ? "none" : input.vatPeriod && input.vatPeriod !== "none" ? input.vatPeriod : "monthly",
    street: input.street,
    city: input.city,
    zip: input.zip,
    country: "Česká republika",
    email: input.email || ctx.userEmail,
    phone: "",
    web: "",
    registryNote: input.registryNote,
    defaultDueDays: 14,
    defaultVatRate: isVatPayer ? 21 : 0,
    defaultCurrency: "CZK",
    defaultRounding: false,
    defaultNoteBefore: "",
    defaultNoteAfter: "Děkujeme za spolupráci.",
    annualPlanMinor: 250000000,
    createdAt: now,
    updatedAt: now,
  });

  await db.insert(companyMemberships).values({
    id: crypto.randomUUID(),
    companyId,
    userId: ctx.userId,
    role: "owner",
    createdAt: now,
  });

  if (validatedBank) {
    const inferredCurrency =
      validatedBank.iban.startsWith("CZ") || validatedBank.bankCode ? "CZK" : "EUR";
    await db.insert(bankAccounts).values({
      id: crypto.randomUUID(),
      companyId,
      label: `Hlavní účet ${inferredCurrency}`,
      accountNumber: validatedBank.accountNumber,
      bankCode: validatedBank.bankCode,
      iban: validatedBank.iban,
      swift: input.swift,
      currency: inferredCurrency,
      isDefault: true,
      createdAt: now,
    });
  }

  await db.insert(numberSequences).values({
    id: crypto.randomUUID(),
    companyId,
    docType: "invoice",
    name: "Vydané faktury",
    prefix: "",
    year,
    nextNumber: 1,
    padding: 4,
    isDefault: true,
    createdAt: now,
  });

  await db
    .insert(userPreferences)
    .values({
      userId: ctx.userId,
      activeCompanyId: companyId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userPreferences.userId,
      set: { activeCompanyId: companyId, updatedAt: now },
    });

  return NextResponse.json({ id: companyId }, { status: 201 });
}

export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  const url = new URL(req.url);
  const companyId = url.searchParams.get("id")?.trim();
  if (!companyId) {
    return NextResponse.json({ error: "Chybí identifikátor firmy." }, { status: 400 });
  }

  if (ctx.companies.length <= 1) {
    return NextResponse.json(
      { error: "Nelze smazat poslední zbývající firmu v účtu." },
      { status: 400 },
    );
  }

  await ensureDatabaseReady();
  const [membership] = await db
    .select()
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.userId, ctx.userId),
      ),
    );
  if (!membership || membership.role !== "owner") {
    return NextResponse.json(
      { error: "Smazat firmu může pouze její vlastník." },
      { status: 403 },
    );
  }

  // Ochrana zákonné 10leté archivace (§ 35 ZDPH, § 31 ZoÚ): firmu s účetními doklady
  // (vydané faktury, přijaté faktury, pokladní doklady) nesmažeme bez potvrzení stažení archivu.
  const confirmArchive = url.searchParams.get("confirmArchive") === "1";
  const [[issuedDoc], [anyPurchase], [anyVoucher]] = await Promise.all([
    db
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.companyId, companyId), eq(invoices.status, "issued")))
      .limit(1),
    db
      .select({ id: purchases.id })
      .from(purchases)
      .where(eq(purchases.companyId, companyId))
      .limit(1),
    db
      .select({ id: cashVouchers.id })
      .from(cashVouchers)
      .where(eq(cashVouchers.companyId, companyId))
      .limit(1),
  ]);
  if ((issuedDoc || anyPurchase || anyVoucher) && !confirmArchive) {
    return NextResponse.json(
      {
        error:
          "Firma má vystavené doklady podléhající zákonné archivaci (až 10 let dle § 35 ZDPH). Nejdřív si stáhněte archivní ZIP a potvrďte smazání.",
        requiresArchiveConfirmation: true,
      },
      { status: 409 },
    );
  }

  await db.delete(companies).where(eq(companies.id, companyId));

  const remaining = ctx.companies.filter((c) => c.id !== companyId);
  const nextActiveId =
    ctx.activeCompany.id === companyId ? remaining[0]?.id ?? null : ctx.activeCompany.id;

  if (ctx.activeCompany.id === companyId && nextActiveId) {
    const now = new Date().toISOString();
    await db
      .insert(userPreferences)
      .values({
        userId: ctx.userId,
        activeCompanyId: nextActiveId,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: { activeCompanyId: nextActiveId, updatedAt: now },
      });
  }

  return NextResponse.json({ ok: true, activeCompanyId: nextActiveId });
}
