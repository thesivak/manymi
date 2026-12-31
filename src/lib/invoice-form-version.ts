/**
 * Verze formuláře dokladu, kterou editor posílá s každým uložením (`formVersion`). Zvyšte ji, když se změní
 * význam odesílaných polí nebo ochrana dat přímo ve formuláři: editor otevřený přes nasazení pak neuloží
 * údaje podle starých pravidel (cizí e-mail, zastaralé částky), ale vyzve k obnovení stránky.
 */
export const INVOICE_FORM_VERSION = 2;

export const OUTDATED_FORM = {
  code: "form_outdated",
  error:
    "Aplikace se mezitím aktualizovala a tento formulář je ze starší verze. Obnovte stránku a úpravy zadejte znovu. Nic se neuložilo.",
} as const;

/**
 * Úplný formulář ze zastaralého editoru? Formulář se pozná podle `formVersion`, u starších verzí podle
 * `saveContact: true` (posílaly ho vždy) a u úpravy i podle odběratele s položkami najednou. Musí nést
 * aktuální verzi a u úpravy i revizi dokladu, ze které vychází. Úzké požadavky API se neomezují.
 */
export function isOutdatedInvoiceForm(body: unknown, mode: "create" | "update"): boolean {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Record<string, unknown>;
  const fullForm =
    b.formVersion !== undefined ||
    b.saveContact === true ||
    (mode === "update" && b.customer !== undefined && b.items !== undefined);
  if (!fullForm) return false;
  return b.formVersion !== INVOICE_FORM_VERSION || (mode === "update" && !b.expectedUpdatedAt);
}
