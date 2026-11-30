/**
 * Superadmin Manymi = provozovatel. Záměrně napevno v kódu (ne v proměnné prostředí),
 * aby oprávnění nešlo rozšířit změnou konfigurace. Superadmin vidí administraci
 * (/admin: údaje o aplikaci, uživatelé, waitlist, statistiky) a smí impersonovat.
 */
export const SUPERADMIN_EMAILS: readonly string[] = ["mirek@sivak.ai"];

export function isSuperadminEmail(email: string | null | undefined): boolean {
  const normalized = email?.trim().toLowerCase();
  return Boolean(normalized && SUPERADMIN_EMAILS.includes(normalized));
}
