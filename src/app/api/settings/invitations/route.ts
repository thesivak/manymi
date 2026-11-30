import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { companyInvitations } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { sendTransactionalEmail } from "@/lib/mailer";
import {
  canGrantRole,
  INVITATION_TTL_DAYS,
  isKnownRole,
  KNOWN_ROLES,
  requireOwner,
} from "@/lib/permissions";

const INVITE_FORBIDDEN = "Pozvánky může spravovat pouze vlastník firmy.";

const inviteSchema = z.object({
  email: z
    .string()
    .trim()
    .max(254, "E-mail je příliš dlouhý.")
    .email("Zadejte platný e-mail."),
  role: z
    .string()
    .default("accountant")
    .refine(isKnownRole, { message: "Neznámá role uživatele." }),
});

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const list = await db
    .select()
    .from(companyInvitations)
    .where(eq(companyInvitations.companyId, ctx.activeCompany.id))
    .orderBy(desc(companyInvitations.createdAt));

  return NextResponse.json({ data: list });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireOwner(ctx, INVITE_FORBIDDEN);
  if (forbidden) return forbidden;
  const body = await req.json().catch(() => null);
  const parsed = inviteSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná pozvánka." },
      { status: 400 },
    );
  }

  const role = parsed.data.role;
  if (!isKnownRole(role) || !canGrantRole(ctx.role, role)) {
    return NextResponse.json(
      { error: `Tuto roli nemůžete udělit. Povolené role: ${KNOWN_ROLES.join(", ")}.` },
      { status: 403 },
    );
  }

  const normalizedEmail = parsed.data.email.toLowerCase();
  if (normalizedEmail === ctx.userEmail.toLowerCase()) {
    return NextResponse.json({ error: "Nemůžete pozvat sami sebe." }, { status: 400 });
  }
  const [existingPending] = await db
    .select({ id: companyInvitations.id })
    .from(companyInvitations)
    .where(
      and(
        eq(companyInvitations.companyId, ctx.activeCompany.id),
        eq(companyInvitations.email, normalizedEmail),
        eq(companyInvitations.status, "pending"),
      ),
    )
    .limit(1);
  if (existingPending) {
    return NextResponse.json(
      { error: "Pro tento e-mail už existuje nevyřízená pozvánka." },
      { status: 409 },
    );
  }

  const id = crypto.randomUUID();
  await db.insert(companyInvitations).values({
    id,
    companyId: ctx.activeCompany.id,
    email: normalizedEmail,
    role,
    status: "pending",
    createdAt: new Date().toISOString(),
  });
  const mail = await sendTransactionalEmail({
    to: normalizedEmail,
    subject: `Pozvánka do firmy ${ctx.activeCompany.name} v Manymi`,
    text: `Byli jste pozváni do firmy ${ctx.activeCompany.name} s rolí ${
      role === "owner" ? "vlastník" : "účetní"
    }. Po přihlášení do Manymi pod e-mailem ${normalizedEmail} se vám firma automaticky připojí. Pozvánka je platná ${INVITATION_TTL_DAYS} dní.`,
    fromName: ctx.activeCompany.name,
    replyTo: ctx.activeCompany.email || undefined,
    replyToName: ctx.activeCompany.name,
  });
  return NextResponse.json({ id, mailStatus: mail.status, detail: mail.detail }, { status: 201 });
}

export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireOwner(ctx, INVITE_FORBIDDEN);
  if (forbidden) return forbidden;
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chybí id." }, { status: 400 });

  await db
    .delete(companyInvitations)
    .where(and(eq(companyInvitations.id, id), eq(companyInvitations.companyId, ctx.activeCompany.id)));
  return NextResponse.json({ ok: true });
}
