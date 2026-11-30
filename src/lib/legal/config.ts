/**
 * Jediný zdroj pravdy pro právní údaje Manymi.
 *
 * Údaje provozovatele odpovídají veřejnému rejstříku (ARES / obchodní rejstřík)
 * ke dni 30. 11. 2026. Při změně podmínek, zásad nebo DPA zvyšte
 * `LEGAL_DOCUMENTS_VERSION` — přihlášení uživatelé budou vyzváni k novému souhlasu.
 */

export const OPERATOR = {
  name: "sivak.ai s.r.o.",
  ico: "23010282",
  vatPayer: false,
  address: "Václavské náměstí 2132/47, Nové Město, 110 00 Praha 1",
  registry: "zapsaná v obchodním rejstříku vedeném Krajským soudem v Ostravě, oddíl C, vložka 98925",
  supportEmail: "podpora@manymi.cz",
  privacyEmail: "podpora@manymi.cz",
  web: "https://manymi.cz",
  serviceName: "Manymi",
} as const;

/** Verze sady dokumentů (podmínky + DPA + zásady); formát RRRR-MM-DD. */
export const LEGAL_DOCUMENTS_VERSION = "2026-12-01";
export const LEGAL_DOCUMENTS_EFFECTIVE_LABEL = "1. prosince 2026";

export const LEGAL_LINKS = [
  { href: "/podminky", label: "Obchodní podmínky" },
  { href: "/ochrana-osobnich-udaju", label: "Ochrana osobních údajů" },
  { href: "/zpracovatelska-smlouva", label: "Zpracovatelská smlouva" },
  { href: "/subdodavatele", label: "Subdodavatelé" },
] as const;

export interface Subprocessor {
  name: string;
  seat: string;
  purpose: string;
  dataLocation: string;
  transferSafeguard: string;
}

/**
 * Seznam dalších zpracovatelů (čl. 28 odst. 2 GDPR).
 * Změna seznamu = oznámení uživatelům nejméně 30 dní předem (viz DPA čl. 6).
 */
export const SUBPROCESSORS: Subprocessor[] = [
  {
    name: "Supabase, Inc.",
    seat: "USA (provoz na infrastruktuře AWS)",
    purpose: "Databáze aplikace: účty, sessions, firmy, doklady, kontakty, přílohy, historie e-mailů, zálohy",
    dataLocation: "EU — Frankfurt nad Mohanem, Německo (AWS eu-central-1)",
    transferSafeguard: "Data uložena v EU; pro případný vzdálený přístup podpory standardní smluvní doložky EU",
  },
  {
    name: "Vercel Inc.",
    seat: "USA",
    purpose: "Hosting a běh aplikace (serverové funkce), doručování statických souborů",
    dataLocation: "EU — Frankfurt nad Mohanem, Německo (region fra1); statické soubory přes globální CDN",
    transferSafeguard: "EU-US Data Privacy Framework a standardní smluvní doložky EU",
  },
  {
    name: "Cloudflare, Inc.",
    seat: "USA",
    purpose: "Odesílání e-mailů (faktury, upomínky, ověření e-mailu, obnova hesla)",
    dataLocation: "Globální síť Cloudflare; zpráva se zpracuje pouze po dobu doručení, trvale se ukládá jen v databázi v EU",
    transferSafeguard: "EU-US Data Privacy Framework a standardní smluvní doložky EU",
  },
];

/** Nezávislí poskytovatelé, které uživatel zapojí sám (nejsou to naši zpracovatelé). */
export const USER_INITIATED_SERVICES = [
  {
    name: "AI asistenti připojení přes MCP (např. Claude, ChatGPT, Grok)",
    note: "Jen pokud uživatel asistenta sám připojí a povolí mu přístup k vybrané firmě. Poskytovatel asistenta je samostatným správcem; přístup lze kdykoli odpojit v Nastavení.",
  },
  {
    name: "Google (Přihlášení přes Google)",
    note: "Jen pokud se uživatel rozhodne přihlásit účtem Google. Google je samostatným správcem.",
  },
  {
    name: "ARES (Ministerstvo financí ČR), Česká národní banka",
    note: "Veřejné registry a kurzy měn; odesílá se pouze IČO, resp. dotaz na kurz.",
  },
  {
    name: "iDoklad (Solitea a.s.)",
    note: "Jen při importu dat, který uživatel spustí. Přístupové údaje se neukládají.",
  },
  {
    name: "AI agenti a nástroje připojené přes MCP/API",
    note: "Jen pokud uživatel vytvoří API klíč a sám připojí nástroj. Za volbu poskytovatele odpovídá uživatel.",
  },
] as const;
