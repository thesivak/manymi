import { desc, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { authUsers, waitlistEntries } from "@/db/schema";
import { OPERATOR } from "@/lib/legal/config";
import { sendTransactionalEmail } from "@/lib/mailer";
import { APP_URL } from "@/lib/site-urls";

export interface WaitlistRow {
  id: string;
  email: string;
  name: string | null;
  company: string | null;
  createdAt: string;
  invitedAt: string | null;
  registered: boolean;
}

export async function listWaitlist(): Promise<WaitlistRow[]> {
  await ensureDatabaseReady();
  const rows = await db
    .select({
      id: waitlistEntries.id,
      email: waitlistEntries.email,
      name: waitlistEntries.name,
      company: waitlistEntries.company,
      createdAt: waitlistEntries.createdAt,
      invitedAt: waitlistEntries.invitedAt,
      userId: authUsers.id,
    })
    .from(waitlistEntries)
    .leftJoin(authUsers, eq(authUsers.email, waitlistEntries.email))
    .orderBy(desc(waitlistEntries.createdAt));
  return rows.map(({ userId, ...r }) => ({ ...r, registered: Boolean(userId) }));
}

/** Pošle pozvánku a e-mail tím pustí do aplikace (viz hasAccess). */
export async function sendWaitlistInvite(entry: { email: string; name: string | null }): Promise<boolean> {
  const signUpUrl = `${APP_URL}/sign-up`;
  const greeting = entry.name ? `Dobrý den, ${entry.name},` : "Dobrý den,";
  const text = [
    greeting,
    "",
    "přišla na vás řada v uzavřené betě Manymi. Účet si založíte tady (použijte prosím tento e-mail):",
    signUpUrl,
    "",
    "Během bety je Manymi zdarma. Na cokoli se ptejte odpovědí na tento e-mail.",
    "",
    `${OPERATOR.serviceName} · ${OPERATOR.name}`,
  ].join("\n");
  const html = `<!doctype html><html lang="cs"><body style="font-family:Inter,Arial,sans-serif;color:#0B1220;max-width:520px;margin:0 auto;padding:32px 16px">
<h1 style="font-size:20px;margin:0 0 16px">Vítejte v betě Manymi</h1>
<p style="font-size:15px;line-height:1.5;margin:0 0 12px">${greeting.replace(/</g, "&lt;")}</p>
<p style="font-size:15px;line-height:1.5;margin:0 0 24px">přišla na vás řada v uzavřené betě Manymi. Účet si založíte jedním kliknutím, použijte prosím tento e-mail.</p>
<p style="margin:0 0 24px"><a href="${signUpUrl}" style="display:inline-block;background:#0B1220;color:#fff;text-decoration:none;padding:10px 16px;border-radius:3px;font-size:14px">Založit účet</a></p>
<p style="font-size:13px;color:#4B5563;line-height:1.5;margin:0">Během bety je Manymi zdarma. Na cokoli se ptejte odpovědí na tento e-mail.<br>${OPERATOR.serviceName} · ${OPERATOR.name}</p>
</body></html>`;
  const result = await sendTransactionalEmail({
    to: entry.email,
    subject: "Pozvánka do bety Manymi",
    text,
    html,
    fromName: OPERATOR.serviceName,
    replyTo: OPERATOR.supportEmail,
  });
  return result.delivered;
}
