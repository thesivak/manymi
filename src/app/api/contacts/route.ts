import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, eq, asc } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { contacts, invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { ContactDefaultsError, resolveContactDefaults } from "@/lib/domain/contact-defaults";
import { validateDic } from "@/lib/domain/czech";
import { DOCUMENT_LANGUAGES } from "@/lib/domain/document-language";
import { isReceivableDocType, isRevenueDocType, resolveStoredCzkMinor } from "@/lib/domain/money";
import { requireWriteAccess } from "@/lib/permissions";

const contactSchema = z.object({
  name: z.string().trim().min(1, "Vyplňte název odběratele."),
  ico: z.string().trim().optional().default(""),
  dic: z
    .string()
    .trim()
    .optional()
    .default("")
    .refine((v) => !v || validateDic(v), "Neplatný formát DIČ (např. CZ12345678 nebo DE123456789)."),
  vatPayer: z.boolean().optional().default(false),
  street: z.string().trim().optional().default(""),
  city: z.string().trim().optional().default(""),
  zip: z.string().trim().optional().default(""),
  country: z.string().trim().optional().default("Česká republika"),
  email: z.string().trim().optional().default(""),
  phone: z.string().trim().optional().default(""),
  web: z.string().trim().optional().default(""),
  defaultDueDays: z
    .number({ message: "Výchozí splatnost musí být celé číslo." })
    .int("Výchozí splatnost musí být celé číslo.")
    .min(0, "Výchozí splatnost musí být 0 až 365 dní.")
    .max(365, "Výchozí splatnost musí být 0 až 365 dní.")
    .nullable()
    .optional(),
  defaultCurrency: z.string().trim().nullable().optional(),
  defaultBankAccountId: z.string().trim().nullable().optional(),
  /** Výchozí jazyk dokladů odběratele; null = čeština. */
  defaultLanguage: z.enum(DOCUMENT_LANGUAGES, { message: "Jazyk dokladů musí být cs nebo en." }).nullable().optional(),
  note: z.string().trim().optional().default(""),
  aresVerifiedAt: z.string().nullable().optional(),
});

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  const [list, companyInvoices] = await Promise.all([
    db
      .select()
      .from(contacts)
      .where(eq(contacts.companyId, ctx.activeCompany.id))
      .orderBy(asc(contacts.name)),
    db
      .select({
        contactId: invoices.contactId,
        docType: invoices.docType,
        status: invoices.status,
        currency: invoices.currency,
        exchangeRateMilli: invoices.exchangeRateMilli,
        exchangeRate: invoices.exchangeRate,
        exchangeRateAmount: invoices.exchangeRateAmount,
        exchangeRateSource: invoices.exchangeRateSource,
        totalMinor: invoices.totalMinor,
        totalCzkMinor: invoices.totalCzkMinor,
        paidMinor: invoices.paidMinor,
      })
      .from(invoices)
      .where(eq(invoices.companyId, ctx.activeCompany.id)),
  ]);

  const statsMap = new Map<
    string,
    { invoiceCount: number; turnoverMinor: number; unpaidMinor: number }
  >();
  for (const inv of companyInvoices) {
    if (!inv.contactId || inv.status !== "issued") continue;
    const prev = statsMap.get(inv.contactId) ?? {
      invoiceCount: 0,
      turnoverMinor: 0,
      unpaidMinor: 0,
    };
    if (isRevenueDocType(inv.docType)) {
      prev.invoiceCount += 1;
      prev.turnoverMinor += resolveStoredCzkMinor({
        minor: inv.totalMinor,
        storedCzkMinor: inv.totalCzkMinor,
        currency: inv.currency,
        exchangeRate: inv.exchangeRate,
        exchangeRateAmount: inv.exchangeRateAmount,
        exchangeRateMilli: inv.exchangeRateMilli,
        exchangeRateSource: inv.exchangeRateSource,
      });
    }
    if (isReceivableDocType(inv.docType)) {
      const rem = Math.max(0, inv.totalMinor - inv.paidMinor);
      prev.unpaidMinor += resolveStoredCzkMinor({
        minor: rem,
        storedCzkMinor: null,
        currency: inv.currency,
        exchangeRate: inv.exchangeRate,
        exchangeRateAmount: inv.exchangeRateAmount,
        exchangeRateMilli: inv.exchangeRateMilli,
        exchangeRateSource: inv.exchangeRateSource,
      });
    }
    statsMap.set(inv.contactId, prev);
  }

  return NextResponse.json({
    data: list.map((c) => ({
      ...c,
      stats: statsMap.get(c.id) ?? {
        invoiceCount: 0,
        turnoverMinor: 0,
        unpaidMinor: 0,
      },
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
  const parsed = contactSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná data kontaktu." },
      { status: 400 },
    );
  }

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const d = parsed.data;
  let defaults: Awaited<ReturnType<typeof resolveContactDefaults>>;
  try {
    defaults = await resolveContactDefaults(ctx.activeCompany.id, {
      defaultCurrency: d.defaultCurrency,
      defaultBankAccountId: d.defaultBankAccountId,
    });
  } catch (err) {
    if (err instanceof ContactDefaultsError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }

  await db.insert(contacts).values({
    id,
    companyId: ctx.activeCompany.id,
    name: d.name,
    ico: d.ico,
    dic: d.dic,
    vatPayer: d.vatPayer,
    street: d.street,
    city: d.city,
    zip: d.zip,
    country: d.country,
    email: d.email,
    phone: d.phone,
    web: d.web,
    defaultDueDays: d.defaultDueDays ?? null,
    defaultCurrency: defaults.defaultCurrency ?? null,
    defaultBankAccountId: defaults.defaultBankAccountId ?? null,
    defaultLanguage: d.defaultLanguage ?? null,
    note: d.note,
    aresVerifiedAt: d.aresVerifiedAt ?? null,
    createdAt: now,
    updatedAt: now,
  });

  const [created] = await db
    .select()
    .from(contacts)
    .where(and(eq(contacts.id, id), eq(contacts.companyId, ctx.activeCompany.id)));
  return NextResponse.json({ data: created }, { status: 201 });
}
