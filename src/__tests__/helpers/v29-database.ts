import crypto from "node:crypto";
import postgres, { type Sql } from "postgres";
import { vi } from "vitest";
import { BOOTSTRAP_STATEMENTS } from "@/db";

export const V29_COMPANY_ID = "firma";

const forDb = globalThis as unknown as { __manymiSql?: Sql; __manymiSchemaInit?: Promise<void> };

/** Další `ensureDatabaseReady()` se chová jako studený start nové instance. */
export function simulateColdStart() {
  forDb.__manymiSchemaInit = undefined;
}

/** Instance, která migraci přeskočila (takhle se chovala produkce před opravou). */
export function simulateSkippedMigration() {
  forDb.__manymiSchemaInit = Promise.resolve();
}

/**
 * Dočasná databáze ve stavu produkce z 11. 12. 2026: schéma verze 29 (`BOOTSTRAP_STATEMENTS` je
 * zmrazené, hlídá schema-version.test.ts), řádky verzí 4–29 a existující doklady. Aplikační `db`
 * míří na ni. `close()` ji smaže.
 */
export async function createV29Database() {
  const testUrl = process.env.BANK_TEST_DATABASE_URL!;
  const name = `manymi_v29_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = postgres(testUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(testUrl);
  url.pathname = `/${name}`;
  const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });

  for (const stmt of BOOTSTRAP_STATEMENTS) await sql.unsafe(stmt);
  await sql.unsafe("CREATE TABLE manymi_schema_meta (version INTEGER PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)");
  await sql.unsafe(
    `INSERT INTO manymi_schema_meta SELECT v, '2026-12-08T13:00:00.000Z' FROM unnest(ARRAY[4,6,8,10,12,28,29]) v`,
  );
  await seed(sql);

  await forDb.__manymiSql?.end();
  forDb.__manymiSql = undefined;
  simulateColdStart();
  vi.stubEnv("DATABASE_URL", url.toString());

  return {
    sql,
    url: url.toString(),
    async close() {
      vi.unstubAllEnvs();
      await forDb.__manymiSql?.end();
      forDb.__manymiSql = undefined;
      simulateColdStart();
      await sql.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

async function seed(sql: Sql) {
  const at = "2026-12-08T13:00:00.000Z";
  await sql`INSERT INTO companies ${sql({
    id: V29_COMPANY_ID, name: "sivak.ai s.r.o.", ico: "23010282", vat_payer: false, vat_status: "non_vat_payer",
    created_at: at, updated_at: at,
  })}`;
  for (const [id, docType, prefix, next] of [["fa", "invoice", "", 12], ["pf", "received_invoice", "PF-", 7]] as const) {
    await sql`INSERT INTO number_sequences ${sql({
      id, company_id: V29_COMPANY_ID, doc_type: docType, name: id, prefix, year: 2026, next_number: next, created_at: at,
    })}`;
  }

  const invoice = (id: string, extra: Record<string, string | number | null>) => sql`INSERT INTO invoices ${sql({
    id, company_id: V29_COMPANY_ID, number: `2026-${id}`, status: "issued", issue_date: "2026-11-30", duzp: "2026-11-30",
    due_date: "2026-12-14", supplier_snapshot_json: "{}", customer_snapshot_json: "{}", bank_snapshot_json: "{}",
    created_at: at, updated_at: at, ...extra,
  })}`;
  // Koruny uložené starším zaokrouhleným kurzem (0,066): historický přepočet by z 66000 udělal 65980.
  const huf = {
    currency: "HUF", exchange_rate: "6.598", exchange_rate_amount: 100, exchange_rate_milli: 66,
    subtotal_minor: 1_000_000, total_minor: 1_000_000, subtotal_czk_minor: 66_000, total_czk_minor: 66_000,
  };
  await invoice("huf", huf);
  await invoice("huf-export", { ...huf, exported_at: at });
  await invoice("huf-uhrada", { ...huf, paid_minor: 400_000 });
  await invoice("huf-zaloha", { ...huf, proforma_deduction_minor: 100_000 });
  await invoice("jpy", {
    currency: "JPY", exchange_rate: "14.035", exchange_rate_amount: 100, exchange_rate_milli: 140,
    subtotal_minor: 100_000, total_minor: 100_000, subtotal_czk_minor: 14_000, total_czk_minor: 14_000,
  });
  await invoice("eur", {
    currency: "EUR", exchange_rate: "24.410", exchange_rate_milli: 24_410, subtotal_minor: 1_620, total_minor: 1_620,
    subtotal_czk_minor: 39_544, total_czk_minor: 39_544,
  });
  await invoice("czk", {
    subtotal_minor: 10_000, vat_total_minor: 2_100, total_minor: 12_100, subtotal_czk_minor: 10_000,
    vat_total_czk_minor: 2_100, total_czk_minor: 12_100, paid_minor: 12_100, paid_at: "2026-12-01",
  });
  await sql`INSERT INTO invoice_advance_deductions ${sql({
    id: "odpocet", company_id: V29_COMPANY_ID, invoice_id: "czk", source_number: "DD-1", base_minor: 1_000,
    vat_minor: 210, total_minor: 1_210, base_czk_minor: 1_001, vat_czk_minor: 209, created_at: at,
  })}`;
  await sql`INSERT INTO payments ${sql({
    id: "platba", company_id: V29_COMPANY_ID, amount_minor: 400_000, currency: "HUF",
    paid_at: "2026-12-02", created_at: at,
  })}`;
  await sql`INSERT INTO payment_allocations ${sql({
    id: "alokace", payment_id: "platba", invoice_id: "huf-uhrada", amount_minor: 400_000, created_at: at,
  })}`;
  await sql`INSERT INTO purchases ${sql({
    id: "nakup", company_id: V29_COMPANY_ID, number: "PF-2026-0006", supplier_snapshot_json: "{}",
    received_date: "2026-11-30", issue_date: "2026-11-30", duzp: "2026-11-30", due_date: "2026-11-30",
    subtotal_minor: 5_000, total_minor: 5_000, subtotal_czk_minor: 5_000, total_czk_minor: 5_000,
    created_at: at, updated_at: at,
  })}`;
}

/** Obsah všech tabulek kromě evidence verzí. */
export async function dumpTables(sql: Sql): Promise<Record<string, Array<Record<string, unknown>>>> {
  const tables = await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'manymi_schema_meta' ORDER BY 1`;
  const dump: Record<string, Array<Record<string, unknown>>> = {};
  for (const { tablename } of tables) {
    const rows = await sql.unsafe(`SELECT to_jsonb(t) AS row FROM "${tablename}" t ORDER BY to_jsonb(t)::text`);
    dump[tablename] = rows.map((r) => r.row);
  }
  return dump;
}
