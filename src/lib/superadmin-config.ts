/**
 * Superadmin Manymi = provozovatel. Záměrně napevno v kódu (ne v proměnné prostředí),
 * aby oprávnění nešlo rozšířit změnou konfigurace. Superadmin vidí administraci
 * (/admin: údaje o aplikaci, uživatelé, waitlist, statistiky) a smí impersonovat.
 */
export const SUPERADMIN_EMAILS: readonly string[] = ["mirek@sivak.ai"];

/** Impersonace platí nejdéle 30 minut od vzniku session — tvrdý limit na serveru. */
export const IMPERSONATION_MAX_MS = 30 * 60 * 1000;

export function isExpiredImpersonation(session: { impersonatedBy?: string | null; createdAt?: Date | string }): boolean {
  if (!session.impersonatedBy || !session.createdAt) return false;
  return Date.now() - new Date(session.createdAt).getTime() > IMPERSONATION_MAX_MS;
}

export function isSuperadminEmail(email: string | null | undefined): boolean {
  const normalized = email?.trim().toLowerCase();
  return Boolean(normalized && SUPERADMIN_EMAILS.includes(normalized));
}
