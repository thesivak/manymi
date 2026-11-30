import { APP_URL } from "@/lib/site-urls";

/**
 * OAuth 2.1 pro připojení AI asistentů (Claude, ChatGPT, Grok…) k MCP serveru Manymi.
 *
 * Token je vázaný na jednu firmu, kterou uživatel vybere při autorizaci
 * (stejně jako API klíč) a na MCP endpoint jako audience (RFC 8707).
 */

/** Kanonická adresa MCP serveru = audience přístupových tokenů. */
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
export const MCP_WRITE_TOOLS = new Set(["create_invoice", "record_payment"]);

/** `true` pro nástroje, které stačí se scope manymi:read. */
export const MCP_TOOLS_WRITE_SAFE = (toolName: string) => !MCP_WRITE_TOOLS.has(toolName);

/** Česká vysvětlení scopes pro stránku souhlasu. */
export const SCOPE_LABELS: Record<string, string> = {
  openid: "Ověřit, že jste to vy",
  profile: "Vidět vaše jméno",
  email: "Vidět váš e-mail",
  offline_access: "Zůstat připojený i po zavření okna (obnovovací token)",
  [MCP_SCOPE_READ]: "Číst faktury, kontakty a přehled financí vybrané firmy",
  [MCP_SCOPE_WRITE]: "Vystavovat faktury a zapisovat úhrady za vybranou firmu",
};

/** Stránky OAuth toku v aplikaci. */
export const OAUTH_COMPANY_PAGE = "/oauth/firma";
export const OAUTH_CONSENT_PAGE = "/oauth/souhlas";
