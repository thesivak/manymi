import { and, eq, isNotNull } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { waitlistEntries } from "@/db/schema";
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
  return Boolean(invited);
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
