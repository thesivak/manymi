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

/**
 * Nástroje, které stačí se scope manymi:read. Allowlist (fail-closed): nový nástroj je
 * bez zápisového scope nedostupný, dokud ho sem výslovně nepřidáme.
 */
export const MCP_READ_TOOLS = new Set([
  "get_dashboard_summary",
  "list_invoices",
  "get_invoice",
  "list_contacts",
  "lookup_ares",
]);

/** `true` pro nástroje, které stačí se scope manymi:read. */
export const MCP_TOOLS_WRITE_SAFE = (toolName: string) => MCP_READ_TOOLS.has(toolName);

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

/**
 * Text pro tlačítko „Zkopírovat prompt“ v Nastavení → MCP & API: uživatel ho vloží
 * svému AI asistentovi, který se podle něj připojí a bude dodržovat bezpečná pravidla.
 */
export const MCP_CONNECT_PROMPT = `Chci, abys mi pomáhal s fakturací v Manymi (česká online fakturace) přes jeho MCP server.

1. Připoj si MCP server Manymi:
   - adresa: ${MCP_RESOURCE}
   - přenos: Streamable HTTP, přihlášení přes OAuth (žádný API klíč)
   Pokud konektor neumíš přidat sám, napiš mi přesně, kde to udělám:
   - Claude (web/desktop): Nastavení → Konektory → Přidat vlastní konektor
   - ChatGPT: Nastavení → Aplikace a konektory → vlastní konektor (vývojářský režim)
   - Claude Code: claude mcp add --transport http manymi ${MCP_RESOURCE}
2. Při připojení mě Manymi požádá o přihlášení, výběr firmy a povolení přístupu. Pracuješ jen s firmou, kterou vyberu.

Co umíš: přehled fakturace a pohledávek (get_dashboard_summary), seznam a detail faktur (list_invoices, get_invoice), vystavení faktury (create_invoice), zápis úhrady (record_payment), kontakty (list_contacts) a vyhledání firmy v ARES podle IČO (lookup_ares).

Pravidla:
- Než vystavíš fakturu nebo zapíšeš úhradu, ukaž mi návrh (odběratel, položky, ceny bez DPH, sazba DPH, splatnost) a počkej, až ho potvrdím.
- Odběratele s IČO nejdřív ověř v ARES.
- Částky piš v Kč s mezerami (68 970 Kč), data česky (14. 12. 2026).
- Když si něčím nejsi jistý, zeptej se mě, nehádej.

Až budeš připojený, napiš mi krátce, s jakou firmou pracuješ a co pro mě můžeš udělat.`;
