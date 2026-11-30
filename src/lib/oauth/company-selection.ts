import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { companyMemberships, oauthCompanySelections } from "@/db/schema";

/** Jak dlouho platí výběr firmy v jednom OAuth toku. */
const SELECTION_TTL_MS = 30 * 60 * 1000;

async function isMember(userId: string, companyId: string): Promise<boolean> {
  const [membership] = await db
    .select({ id: companyMemberships.id })
    .from(companyMemberships)
    .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.userId, userId)));
  return Boolean(membership);
}

/** Uloží firmu vybranou v OAuth toku k dané přihlašovací session (ověří členství). */
export async function setOAuthCompanySelection(params: {
  sessionId: string;
  userId: string;
  companyId: string;
}): Promise<boolean> {
  await ensureDatabaseReady();
  if (!(await isMember(params.userId, params.companyId))) return false;
  const selectedAt = new Date();
  await db
    .insert(oauthCompanySelections)
    .values({ ...params, selectedAt })
    .onConflictDoUpdate({
      target: oauthCompanySelections.sessionId,
      set: { userId: params.userId, companyId: params.companyId, selectedAt },
    });
  return true;
}

/**
 * Firma vybraná v aktuálním OAuth toku této session, pokud je čerstvá a uživatel je stále
 * jejím členem. Nezávisí na aktivní firmě v aplikaci (tu lze přepnout v jiné záložce).
 */
export async function getOAuthCompanySelection(sessionId: string, userId: string): Promise<string | undefined> {
  await ensureDatabaseReady();
  // tenant-scope: výběr firmy pro OAuth session přihlášeného uživatele
  const [row] = await db
    .select()
    .from(oauthCompanySelections)
    .where(and(eq(oauthCompanySelections.sessionId, sessionId), eq(oauthCompanySelections.userId, userId)));
  if (!row || Date.now() - row.selectedAt.getTime() > SELECTION_TTL_MS) return undefined;
  return (await isMember(userId, row.companyId)) ? row.companyId : undefined;
}
