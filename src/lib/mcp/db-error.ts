import crypto from "node:crypto";
import { DrizzleQueryError } from "drizzle-orm";

/** Pole `PostgresError` (postgres.js), která smí do logu. `detail`, `query` a `parameters` nesou data. */
interface DbErrorFields {
  code?: unknown;
  message?: unknown;
  routine?: unknown;
  table_name?: unknown;
  column_name?: unknown;
  constraint_name?: unknown;
}

/**
 * Chyba databáze nebo spojení, jinak null. Dotazy balí Drizzle do `DrizzleQueryError`, ale chyby
 * z `ensureDatabaseReady()` a z otevření transakce přijdou přímo z postgres.js / Node s kódem v `code`.
 */
function databaseError(err: unknown): DbErrorFields | null {
  if (err instanceof DrizzleQueryError) return (err.cause ?? {}) as DbErrorFields;
  if (err instanceof Error && typeof (err as DbErrorFields).code === "string") return err as DbErrorFields;
  return null;
}

/** U chyb dat (třída 22) může být v uvozovkách hodnota z požadavku, jinde jsou to názvy objektů. */
function safeMessage(code: unknown, message: unknown): string {
  const text = typeof message === "string" ? message : "";
  return (String(code).startsWith("22") ? text.replace(/"[\s\S]*"/, '"…"') : text).slice(0, 300);
}

/**
 * Zaloguje chybu databáze bez SQL a parametrů a vrátí bezpečnou hlášku s ID pro dohledání v logu.
 * Pro ostatní (validační a doménové) chyby vrací null.
 */
export function reportDatabaseError(tool: string, err: unknown): string | null {
  const cause = databaseError(err);
  if (!cause) return null;

  const errorId = crypto.randomUUID().slice(0, 8);
  console.error("MCP tool database error", {
    errorId,
    tool,
    code: cause.code,
    message: safeMessage(cause.code, cause.message),
    routine: cause.routine,
    table: cause.table_name,
    column: cause.column_name,
    constraint: cause.constraint_name,
  });

  // 42703 = chybějící sloupec, 42P01 = chybějící tabulka.
  const text =
    cause.code === "42703" || cause.code === "42P01"
      ? "Databázové schéma neodpovídá aplikaci (chybí sloupec nebo tabulka). Kontaktujte správce Manymi."
      : "Chyba při vykonání MCP nástroje.";
  return `${text} (ID chyby: ${errorId})`;
}
