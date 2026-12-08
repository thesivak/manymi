import { cache } from "react";
import { and, eq, gte, isNotNull, or } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { companyInvitations, waitlistEntries } from "@/db/schema";
import { isEmailAllowed } from "./access";
import { isSuperadminEmail } from "./superadmin-config";

/**
 * Kdo smí do aplikace: e-maily z ALLOWED_EMAILS (nebo "*") a lidé pozvaní z waitlistu
 * (Nastavení → Waitlist). Pozvánka tak nepotřebuje úpravu proměnných ani redeploy.
 * Deduplikované v rámci požadavku (layout i getAuthContext se ptají na totéž).
 */
export const hasAccess = cache(
  async (email: string | null | undefined, readOnly = false): Promise<boolean> => {
    if (isEmailAllowed(email) || isSuperadminEmail(email)) return true;
    const normalized = email?.trim().toLowerCase();
    if (!normalized) return false;
    if (!readOnly) {
      await ensureDatabaseReady();
    }
  // Pozvánka do firmy (např. účetní): čekající platí 14 dní, přijatá trvale.
  const inviteCutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
  // Obě kontroly souběžně: jeden okruh do databáze místo dvou.
  const [[invited], [invite]] = await Promise.all([
    db
      .select({ id: waitlistEntries.id })
      .from(waitlistEntries)
      .where(and(eq(waitlistEntries.email, normalized), isNotNull(waitlistEntries.invitedAt)))
      .limit(1),
    // tenant-scope: podle e-mailu přihlašovaného uživatele (zjišťuje, zda má pozvánku)
    db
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
      .limit(1),
  ]);
  return Boolean(invited || invite);
  },
);

/** Správa waitlistu a administrace: jen superadmin (viz superadmin-config). */
export function isOperatorAdmin(email: string | null | undefined): boolean {
  return isSuperadminEmail(email);
}
