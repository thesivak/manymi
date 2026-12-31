import { APP_URL } from "@/lib/site-urls";

/**
 * Konfigurace OAuth 2.1 serveru Better Auth (plugin `mcp`, stránky /oauth/*).
 *
 * MCP endpoint (/mcp, /api/mcp) ji od přechodu na API klíče nepoužívá: OAuth discovery
 * (/.well-known/oauth-*) jsme odstranili a MCP přijímá jen API klíč. Plugin zatím zůstává,
 * aby se neměnilo schéma DB a správa dřívějších připojení; odstranění je samostatný krok.
 */

/**
 * Audience tokenů OAuth serveru Better Auth (plugin `mcp`). MCP endpoint OAuth tokeny
 * nepřijímá ani neinzeruje (jen API klíč, viz `src/lib/mcp/connect.ts`); hodnota zůstává
 * jen kvůli konfiguraci pluginu.
 */
export const MCP_RESOURCE = `${APP_URL}/api/mcp`;

/** Claim v přístupovém tokenu s ID firmy, ke které uživatel přístup povolil. */
export const MCP_COMPANY_CLAIM = "manymi_company_id";

export const MCP_SCOPE_READ = "manymi:read";
export const MCP_SCOPE_WRITE = "manymi:write";

export const OAUTH_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  MCP_SCOPE_READ,
  MCP_SCOPE_WRITE,
] as const;

/** Nástroje, které mění data; vyžadují scope manymi:write. */
export const MCP_WRITE_TOOLS = new Set([
  "create_invoice",
  "update_invoice_draft",
  "record_payment",
  "create_contact",
  "update_contact",
  "create_received_invoice",
  "record_received_payment",
]);

/**
 * Nástroje, které stačí se scope manymi:read. Allowlist (fail-closed): nový nástroj je
 * bez zápisového scope nedostupný, dokud ho sem výslovně nepřidáme.
 */
export const MCP_READ_TOOLS = new Set([
  "get_dashboard_summary",
  "list_invoices",
  "get_invoice",
  "get_invoice_pdf",
  "list_bank_accounts",
  "list_contacts",
  "lookup_ares",
  "list_received_invoices",
  "get_received_invoice",
]);

/** `true` pro nástroje, které stačí se scope manymi:read. */
export const MCP_TOOLS_WRITE_SAFE = (toolName: string) => MCP_READ_TOOLS.has(toolName);

/** Česká vysvětlení scopes pro stránku souhlasu. */
export const SCOPE_LABELS: Record<string, string> = {
  openid: "Ověřit, že jste to vy",
  profile: "Vidět vaše jméno",
  email: "Vidět váš e-mail",
  offline_access: "Zůstat připojený i po zavření okna (obnovovací token)",
  [MCP_SCOPE_READ]: "Číst vydané i přijaté faktury, kontakty a přehled financí vybrané firmy",
  [MCP_SCOPE_WRITE]: "Vystavovat a upravovat faktury, spravovat odběratele, evidovat přijaté faktury a zapisovat úhrady za vybranou firmu",
};

/** Stránky OAuth toku v aplikaci. */
export const OAUTH_COMPANY_PAGE = "/oauth/firma";
export const OAUTH_CONSENT_PAGE = "/oauth/souhlas";
