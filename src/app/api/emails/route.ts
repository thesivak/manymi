import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { emailLogs } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { getEmailProviderInfo, sendTransactionalEmail } from "@/lib/mailer";
import { requireWriteAccess } from "@/lib/permissions";

const testEmailSchema = z.object({
  to: z.string().trim().email("Zadejte platnou e-mailovou adresu.").optional(),
});

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const list = await db
    .select()
    .from(emailLogs)
    .where(eq(emailLogs.companyId, ctx.activeCompany.id))
    .orderBy(desc(emailLogs.sentAt));

  return NextResponse.json({
    data: list,
    provider: getEmailProviderInfo(),
  });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const body = await req.json().catch(() => null);
  const parsed = testEmailSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatná e-mailová adresa." },
      { status: 400 },
    );
  }

  // Testovací e-mail smí jít jen na vlastní adresu přihlášeného uživatele nebo na e-mail
  // firmy — endpoint nesmí sloužit k odesílání na libovolné adresy.
  const allowedRecipients = [ctx.userEmail, ctx.activeCompany.email]
    .map((e) => (e ?? "").trim())
    .filter(Boolean);
  const requested = parsed.data.to ?? allowedRecipients[0];
  const recipient = allowedRecipients.find(
    (e) => requested && e.toLowerCase() === requested.toLowerCase(),
  );
  if (!recipient) {
    return NextResponse.json(
      {
        error:
          "Testovací e-mail lze odeslat pouze na váš přihlašovací e-mail nebo na e-mail firmy.",
      },
      { status: 400 },
    );
  }

  const now = new Date().toISOString();
  const subject = `Testovací e-mail z Manymi — ${ctx.activeCompany.name}`;
  const text = `Dobrý den,\n\ntoto je testovací e-mail z aplikace Manymi (https://www.manymi.cz) pro firmu ${ctx.activeCompany.name}.\n\nOdesílání faktur a upomínek je aktivní a funguje správně.\n\nS pozdravem,\nManymi`;

  const result = await sendTransactionalEmail({
    to: recipient,
    subject,
    text,
    fromName: ctx.activeCompany.name,
    replyTo: ctx.activeCompany.email || ctx.userEmail || undefined,
    replyToName: ctx.activeCompany.name,
  });

  await db.insert(emailLogs).values({
    id: crypto.randomUUID(),
    companyId: ctx.activeCompany.id,
    documentId: null,
    documentNumber: "TEST",
    kind: "invoice",
    recipientEmail: recipient,
    subject,
    body: text,
    status: result.status,
    sentAt: now,
  });

  return NextResponse.json(
    {
      ok: result.delivered,
      delivered: result.delivered,
      provider: result.provider,
      status: result.status,
      messageId: result.providerMessageId ?? null,
      detail: result.detail,
    },
    { status: result.delivered ? 200 : 502 },
  );
}
