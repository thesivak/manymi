import { NextResponse } from "next/server";
import { z } from "zod";
import { db, ensureDatabaseReady } from "@/db";
import { waitlistEntries } from "@/db/schema";
import { OPERATOR } from "@/lib/legal/config";
import { sendTransactionalEmail } from "@/lib/mailer";

const WaitlistInput = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  name: z.string().trim().max(120).optional().default(""),
  company: z.string().trim().max(160).optional().default(""),
  // Honeypot: skryté pole, které vyplní jen roboti.
  website: z.string().optional().default(""),
});

export async function POST(req: Request) {
  const parsed = WaitlistInput.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Zadejte prosím platný e-mail." }, { status: 400 });
  }
  const { email, name, company, website } = parsed.data;
  if (website) {
    return NextResponse.json({ ok: true });
  }

  await ensureDatabaseReady();
  const inserted = await db
    .insert(waitlistEntries)
    .values({
      id: crypto.randomUUID(),
      email,
      name: name || null,
      company: company || null,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing({ target: waitlistEntries.email })
    .returning({ id: waitlistEntries.id });

  if (inserted.length > 0) {
    // Upozornění provozovateli; neúspěch odeslání nesmí shodit přihlášku.
    await sendTransactionalEmail({
      to: OPERATOR.supportEmail,
      subject: `Waitlist Manymi: ${email}`,
      text: [
        "Nová přihláška na waitlist Manymi.",
        "",
        `E-mail: ${email}`,
        `Jméno: ${name || "—"}`,
        `Firma: ${company || "—"}`,
        "",
        "Pozvánka: přidejte e-mail do ALLOWED_EMAILS na Vercelu a pošlete odkaz https://app.manymi.cz/sign-up.",
      ].join("\n"),
      replyTo: email,
    }).catch(() => undefined);
  }

  // Stejná odpověď pro nový i existující e-mail, ať formulář neprozrazuje, kdo už je na seznamu.
  return NextResponse.json({ ok: true });
}
