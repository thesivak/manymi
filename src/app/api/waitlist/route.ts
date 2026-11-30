import { count, gte } from "drizzle-orm";
import { after, NextResponse } from "next/server";
import { z } from "zod";
import { db, ensureDatabaseReady } from "@/db";
import { waitlistEntries } from "@/db/schema";
import { OPERATOR } from "@/lib/legal/config";
import { sendTransactionalEmail } from "@/lib/mailer";

const MAX_SIGNUPS_PER_HOUR = 200;
const MAX_NOTIFICATIONS_PER_HOUR = 20;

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
  // Ochrana proti zahlcení: strop přihlášek za hodinu a omezení počtu upozornění provozovateli.
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const [{ recent }] = await db
    .select({ recent: count() })
    .from(waitlistEntries)
    .where(gte(waitlistEntries.createdAt, hourAgo));
  if (recent >= MAX_SIGNUPS_PER_HOUR) {
    return NextResponse.json({ error: "Teď přijímáme příliš mnoho přihlášek. Zkuste to prosím za chvíli." }, { status: 429 });
  }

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

  if (inserted.length > 0 && recent < MAX_NOTIFICATIONS_PER_HOUR) {
    // Upozornění provozovateli až po odpovědi (stejná doba odezvy pro nový i známý e-mail);
    // neúspěch odeslání nesmí shodit přihlášku.
    after(() => sendTransactionalEmail({
      to: OPERATOR.supportEmail,
      subject: `Waitlist Manymi: ${email}`,
      text: [
        "Nová přihláška na waitlist Manymi.",
        "",
        `E-mail: ${email}`,
        `Jméno: ${name || "—"}`,
        `Firma: ${company || "—"}`,
        "",
        "Pozvat: https://app.manymi.cz/nastaveni/waitlist",
      ].join("\n"),
      replyTo: email,
    }).catch(() => undefined));
  }

  // Stejná odpověď pro nový i existující e-mail, ať formulář neprozrazuje, kdo už je na seznamu.
  return NextResponse.json({ ok: true });
}
