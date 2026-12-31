import { APP_URL } from "@/lib/site-urls";

/**
 * Adresy MCP serveru a návody pro klienty (Nastavení → MCP & API, dokumentace).
 *
 * MCP server ověřuje jen statický firemní API klíč (`Authorization: Bearer mnm_live_…`).
 * OAuth discovery záměrně neinzerujeme: klienti jako Codex nebo mcp-remote by jinak
 * spustili OAuth s callbackem na localhost, který na serveru bez prohlížeče selže.
 */

/** Veřejná cesta MCP serveru; middleware ji interně přepisuje (rewrite, ne redirect) na MCP_API_PATH. */
export const MCP_PATH = "/mcp";

/** Route handler MCP serveru; zůstává dostupný pro stávající klienty. */
export const MCP_API_PATH = "/api/mcp";

/** Kanonická adresa MCP serveru, kterou ukazujeme uživatelům. */
export const MCP_URL = `${APP_URL}${MCP_PATH}`;

/** Prostá RFC 6750 výzva pro 401 bez odkazu na OAuth discovery (RFC 9728 `resource_metadata`). */
export const MCP_BEARER_CHALLENGE = 'Bearer realm="Manymi MCP"';

/** Proměnná prostředí s API klíčem v ukázkových konfiguracích (klíč nikdy nevypisujeme). */
export const MCP_API_KEY_ENV = "MANYMI_API_KEY";

/** Zástupný text místo skutečného klíče. */
export const MCP_API_KEY_PLACEHOLDER = "mnm_live_...";

/** Codex: `~/.codex/config.toml`, klíč se čte z proměnné prostředí. */
export const MCP_CODEX_CONFIG = `[mcp_servers.manymi]
url = "${MCP_URL}"
bearer_token_env_var = "${MCP_API_KEY_ENV}"`;

/** Claude Code: přidání serveru jedním příkazem, klíč z proměnné prostředí. */
export const MCP_CLAUDE_CODE_COMMAND = `claude mcp add --transport http manymi ${MCP_URL} --header "Authorization: Bearer $${MCP_API_KEY_ENV}"`;

/**
 * Obecný klient přes mcp-remote (Claude Desktop, Cursor…). Hlavička jde přes proměnnou
 * prostředí bez mezery v argumentu, protože některé klienty argumenty s mezerou rozdělí.
 */
export const MCP_REMOTE_CONFIG = `{
  "mcpServers": {
    "manymi": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "${MCP_URL}", "--header", "Authorization:\${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer ${MCP_API_KEY_PLACEHOLDER}" }
    }
  }
}`;

/** Klienti se Streamable HTTP a vlastními hlavičkami (např. Cursor, T3 Code). */
export const MCP_HTTP_CONFIG = `{
  "mcpServers": {
    "manymi": {
      "url": "${MCP_URL}",
      "headers": { "Authorization": "Bearer ${MCP_API_KEY_PLACEHOLDER}" }
    }
  }
}`;

/**
 * Text pro tlačítko „Zkopírovat prompt“ v Nastavení → MCP & API: uživatel ho vloží
 * svému AI asistentovi, který se podle něj připojí a bude dodržovat bezpečná pravidla.
 */
export const MCP_CONNECT_PROMPT = `Chci, abys mi pomáhal s fakturací v Manymi (česká online fakturace) přes jeho MCP server.

1. Připoj si MCP server Manymi:
   - adresa: ${MCP_URL}
   - přenos: Streamable HTTP
   - přihlášení: jen API klíč v hlavičce "Authorization: Bearer <klíč>" (žádný OAuth). Klíč mám v proměnné prostředí ${MCP_API_KEY_ENV}; nevypisuj ho.
   Příklady konfigurace:
   - Codex (~/.codex/config.toml):
${MCP_CODEX_CONFIG.replace(/^/gm, "     ")}
   - Claude Code: ${MCP_CLAUDE_CODE_COMMAND}
   - ostatní klienti: npx -y mcp-remote ${MCP_URL} --header "Authorization: Bearer $${MCP_API_KEY_ENV}"
   Pokud konektor neumíš přidat sám, napiš mi přesně, kde to udělám.
2. Klíč patří k jedné firmě v Manymi; pracuješ jen s ní.

Co umíš: přehled fakturace a pohledávek (get_dashboard_summary), seznam a detail faktur (list_invoices, get_invoice), PDF vydaného dokladu i s přístupem ke stažení přes hlavičku Authorization (get_invoice_pdf), vystavení faktury (create_invoice, účet volitelně přes bankAccount), úprava konceptu (update_invoice_draft), bankovní účty firmy (list_bank_accounts), zápis úhrady (record_payment), přijaté faktury (list_received_invoices, get_received_invoice, zápis i s PDF přes create_received_invoice, úhrada přes record_received_payment), kontakty s výchozí měnou a účtem odběratele (list_contacts, create_contact, update_contact) a vyhledání firmy v ARES podle IČO (lookup_ares).

Pravidla:
- Než vystavíš fakturu nebo zapíšeš úhradu, ukaž mi návrh (odběratel, položky, ceny bez DPH, sazba DPH, splatnost) a počkej, až ho potvrdím.
- Před zápisem přijaté faktury mi ukaž dodavatele, číslo, data, částky, měnu a režim DPH. Zapisuje se rovnou načisto, koncept nemá.
- Údaje z přijaté faktury opisuj z dokladu a celkovou částku pošli v total pro kontrolu.
- K úhradě přijaté faktury pošli idempotencyKey; když nevíš, jestli se zapsala, zopakuj ji se stejným klíčem.
- Odběratele s IČO nejdřív ověř v ARES.
- Částky piš v Kč s mezerami (68 970 Kč), data česky (14. 12. 2026).
- Když si něčím nejsi jistý, zeptej se mě, nehádej.

Až budeš připojený, napiš mi krátce, s jakou firmou pracuješ a co pro mě můžeš udělat.`;
