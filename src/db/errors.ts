/** Číslo nebo identifikátor (kód, název tabulky…). Nic, kam by se vešel text, adresa nebo DSN. */
function safeToken(value: unknown): string | number | undefined {
  if (typeof value === "number") return value;
  return typeof value === "string" && /^\w{1,63}$/.test(value) ? value : undefined;
}

/**
 * Pole chyby PostgreSQL / spojení, která smí do logu. Zpráva, `detail`, `query`, `parameters`,
 * `address` ani `hostname` sem nepatří: mohou nést hodnoty z požadavku, SQL nebo adresu databáze.
 * Bere chybu z postgres.js i zabalenou v `DrizzleQueryError` (tam je původní chyba v `cause`).
 */
export function safeDbErrorFields(err: unknown) {
  const outer = (err ?? {}) as Record<string, unknown>;
  const e = (typeof outer.code === "string" ? outer : (outer.cause ?? {})) as Record<string, unknown>;
  return {
    code: safeToken(e.code),
    severity: safeToken(e.severity),
    routine: safeToken(e.routine),
    table: safeToken(e.table_name),
    column: safeToken(e.column_name),
    constraint: safeToken(e.constraint_name),
    errno: safeToken(e.errno),
    syscall: safeToken(e.syscall),
  };
}
