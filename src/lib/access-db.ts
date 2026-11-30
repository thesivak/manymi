import { and, eq, gte, isNotNull, or } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { companyInvitations, waitlistEntries } from "@/db/schema";
import { isEmailAllowed } from "./access";

/**
 * Kdo smí do aplikace: e-maily z ALLOWED_EMAILS (nebo "*") a lidé pozvaní z waitlistu
 * (Nastavení → Waitlist). Pozvánka tak nepotřebuje úpravu proměnných ani redeploy.
 */
export async function hasAccess(email: string | null | undefined): Promise<boolean> {
  if (isEmailAllowed(email)) return true;
  const normalized = email?.trim().toLowerCase();
  if (!normalized) return false;
  await ensureDatabaseReady();
  const [invited] = await db
    .select({ id: waitlistEntries.id })
    .from(waitlistEntries)
    .where(and(eq(waitlistEntries.email, normalized), isNotNull(waitlistEntries.invitedAt)));
  if (invited) return true;
  // Pozvánka do firmy (např. účetní): čekající platí 14 dní, přijatá trvale.
  const inviteCutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const [invite] = await db
    .select({ id: companyInvitations.id })
    .from(companyInvitations)
    .where(
      and(
        eq(companyInvitations.email, normalized),
        or(
          eq(companyInvitations.status, "accepted"),
          and(eq(companyInvitations.status, "pending"), gte(companyInvitations.createdAt, inviteCutoff)),
        ),
      ),
    )
    .limit(1);
  return Boolean(invite);
}

/** Provozovatel, který spravuje waitlist (OPERATOR_ADMIN_EMAILS, výchozí mirek@sivak.ai). */
export function isOperatorAdmin(email: string | null | undefined): boolean {
  const normalized = email?.trim().toLowerCase();
  if (!normalized) return false;
  const admins = (process.env.OPERATOR_ADMIN_EMAILS?.trim() || "mirek@sivak.ai")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return admins.includes(normalized);
}
