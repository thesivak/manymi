import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { contacts } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { ContactDefaultsError, resolveContactDefaults } from "@/lib/domain/contact-defaults";
import { validateDic } from "@/lib/domain/czech";
import { requireWriteAccess } from "@/lib/permissions";

const updateSchema = z.object({
  name: z.string().trim().min(1, "Vyplňte název odběratele.").optional(),
  ico: z.string().trim().optional(),
  dic: z
    .string()
    .trim()
    .optional()
    .refine((v) => v === undefined || !v || validateDic(v), "Neplatný formát DIČ (např. CZ12345678 nebo DE123456789)."),
  vatPayer: z.boolean().optional(),
  street: z.string().trim().optional(),
  city: z.string().trim().optional(),
  zip: z.string().trim().optional(),
  country: z.string().trim().optional(),
  email: z.string().trim().optional(),
  phone: z.string().trim().optional(),
  web: z.string().trim().optional(),
  defaultDueDays: z
    .number({ message: "Výchozí splatnost musí být celé číslo." })
    .int("Výchozí splatnost musí být celé číslo.")
    .min(0, "Výchozí splatnost musí být 0 až 365 dní.")
    .max(365, "Výchozí splatnost musí být 0 až 365 dní.")
    .nullable()
    .optional(),
  defaultCurrency: z.string().trim().nullable().optional(),
  defaultBankAccountId: z.string().trim().nullable().optional(),
  note: z.string().trim().optional(),
  aresVerifiedAt: z.string().nullable().optional(),
});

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
  const body = await req.json().catch(() => null);
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná data kontaktu." },
      { status: 400 },
    );
  }

  const [existing] = await db
    .select()
    .from(contacts)
    .where(and(eq(contacts.id, id), eq(contacts.companyId, ctx.activeCompany.id)));
  if (!existing) {
    return NextResponse.json({ error: "Kontakt nenalezen." }, { status: 404 });
  }

  let defaults: Awaited<ReturnType<typeof resolveContactDefaults>>;
  try {
    defaults = await resolveContactDefaults(
      ctx.activeCompany.id,
      { defaultCurrency: parsed.data.defaultCurrency, defaultBankAccountId: parsed.data.defaultBankAccountId },
      existing,
    );
  } catch (err) {
    if (err instanceof ContactDefaultsError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }

  const dicChanged =
    parsed.data.dic !== undefined &&
    parsed.data.dic.replace(/[\s\-./]+/g, "").toUpperCase() !==
      existing.dic.replace(/[\s\-./]+/g, "").toUpperCase();

  await db
    .update(contacts)
    .set({
      ...parsed.data,
      // Normalizované hodnoty (velká písmena měny, ověřený účet firmy) přepíší vstup.
      ...(defaults.defaultCurrency !== undefined ? { defaultCurrency: defaults.defaultCurrency } : {}),
      ...(defaults.defaultBankAccountId !== undefined
        ? { defaultBankAccountId: defaults.defaultBankAccountId }
        : {}),
      ...(dicChanged
        ? {
            adisVerifiedAt: null,
            unreliableVatPayer: false,
            publishedBankAccountsJson: "[]",
            viesVerifiedAt: null,
            viesConsultationNumber: "",
          }
        : {}),
      updatedAt: new Date().toISOString(),
    })
    .where(and(eq(contacts.id, id), eq(contacts.companyId, ctx.activeCompany.id)));

  const [updated] = await db
    .select()
    .from(contacts)
    .where(and(eq(contacts.id, id), eq(contacts.companyId, ctx.activeCompany.id)));
  return NextResponse.json({ data: updated });
}

export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;
  const { id } = await context.params;
  await db
    .delete(contacts)
    .where(and(eq(contacts.id, id), eq(contacts.companyId, ctx.activeCompany.id)));
  return NextResponse.json({ ok: true });
}
