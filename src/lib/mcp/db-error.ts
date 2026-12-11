import crypto from "node:crypto";
import { DrizzleQueryError } from "drizzle-orm";
import { safeDbErrorFields } from "@/db/errors";

const GENERIC = "Chyba při vykonání MCP nástroje.";
const SCHEMA_MISMATCH =
  "Databázové schéma neodpovídá aplikaci (chybí sloupec nebo tabulka). Kontaktujte správce Manymi.";
const BUSY = "Databáze je dočasně vytížená. Zkuste to prosím za chvíli znovu.";
const TEXT_BY_CODE: Record<string, string> = {
  "42703": SCHEMA_MISMATCH, // chybějící sloupec
  "42P01": SCHEMA_MISMATCH, // chybějící tabulka
  "55P03": BUSY, // lock_timeout
  "57014": BUSY, // statement_timeout
};

/**
 * Dotazy balí Drizzle do `DrizzleQueryError`, ale chyby z `ensureDatabaseReady()` a z otevření
 * transakce přijdou přímo z postgres.js / Node s kódem v `code`.
 */
function isDatabaseError(err: unknown): boolean {
  return (
    err instanceof DrizzleQueryError ||
    (err instanceof Error && typeof (err as Error & { code?: unknown }).code === "string")
  );
}

/** Zaloguje interní chybu jen povolenými poli a vrátí bezpečnou hlášku s ID pro dohledání v logu. */
export function reportInternalError(context: string, err: unknown): string {
  const errorId = crypto.randomUUID().slice(0, 8);
  const fields = safeDbErrorFields(err);
  console.error("MCP internal error", { errorId, context, ...fields });
  return `${TEXT_BY_CODE[String(fields.code)] ?? GENERIC} (ID chyby: ${errorId})`;
}

/** Jako `reportInternalError`, ale validační a doménové chyby nechá být a vrátí pro ně null. */
export function reportDatabaseError(tool: string, err: unknown): string | null {
  return isDatabaseError(err) ? reportInternalError(tool, err) : null;
}
