const DEFAULT_ALLOWED_EMAILS = ["mirek@sivak.ai"];

export function getAllowedEmails(): string[] {
  const raw = process.env.ALLOWED_EMAILS;
  if (!raw || !raw.trim()) {
    return DEFAULT_ALLOWED_EMAILS;
  }
  const parsed = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_ALLOWED_EMAILS;
}

/**
 * `ALLOWED_EMAILS="*"` otevře registraci všem; jinak smí dovnitř jen uvedené adresy
 * (výchozí stav = uzavřená instalace pro provozovatele).
 */
export function isRegistrationOpen(): boolean {
  return getAllowedEmails().includes("*");
}

export function isEmailAllowed(email: string | null | undefined): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  const allowed = getAllowedEmails();
  return allowed.includes("*") || allowed.includes(normalized);
}
