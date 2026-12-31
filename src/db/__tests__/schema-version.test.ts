import crypto from "node:crypto";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { BASELINE_VERSION, BOOTSTRAP_STATEMENTS, DELTA_MIGRATIONS, SCHEMA_VERSION } from "@/db";
import * as schema from "@/db/schema";
import { SUPERADMIN_EMAILS } from "@/lib/superadmin-config";

/**
 * Otisky vydaných verzí. Existující řádky NIKDY neměňte: databáze, které verzi už mají, by změnu
 * nedostaly. Nová změna schématu = nová verze v DELTA_MIGRATIONS a nový řádek tady.
 *
 * Známé omezení: současnou změnu SQL i otisku test nepozná. U každé změny RELEASED proto musí
 * reviewer ověřit, zda už verze nebyla vydaná.
 */
const RELEASED: Record<number, string> = {
  29: "8d38366541bc80b4394dc6258e1ea8d718bf09f5ff2284643d804b31e8b39afa",
  30: "f535b6ff32f5c1d9dba408b8ba587261e1ea0137ddf3a3785df33aa05da02c2e",
  31: "211d24265bca7d9d81f1a0b9e7cb98ab3cdcd3f27aea63c191b87a87374f4260",
  32: "04f969b62c21d495513c75870392b8159f6f5dfe86feff1de602c1b0c72b9f59",
  33: "08dd10e0ea72b9f84d49b366dda7c19302b0f3bd5a3592fd4eb53c68691e7699",
  34: "00452af4c9c96fa0fcff6d4b0e692a37012011c45058bd94ad2e64fe45b2a4fc",
  35: "294da7d165bdf49923a2e988a953920a4ec318085ef0ee0bf72b681de74f518c",
  36: "3079d2d10371093f5c0c99f9da7009ac70e7557784f5039b6bd65241f33a9f23",
  37: "0e49524f8552f0c5954c439e9b431e2a2ea387474a1ec28f0c9fcb7c93e75cfd",
  39: "3512fb05516623cc7a1391642ff24be8670c8d12079d8a17c89d1af18ada3507",
  38: "200c5d2736c82c6821592b899191f0d2ab2bfa07c51701ba878cfa98c22a56d0",
};

/**
 * Čísla vyhrazená souběžně otevřeným větvím. Verze tu smí chybět; jakmile se sloučí, přibude do
 * RELEASED a záznam odtud lze odebrat. Jiná mezera v číslování je chyba.
 */
const RESERVED: Record<number, string> = { 38: "EET, PR #45" };

/** Seznam superadminů se do bootstrapu vkládá z konfigurace, otisk na něm nezávisí. */
const emailList = SUPERADMIN_EMAILS.map((e) => `'${e.replace(/'/g, "''")}'`).join(", ");
const hash = (statements: readonly string[]) =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(statements.map((s) => s.replaceAll(`IN (${emailList})`, "IN (<superadmin>)"))))
    .digest("hex");

describe("verze databázového schématu", () => {
  const versions: Record<number, readonly string[]> = { [BASELINE_VERSION]: BOOTSTRAP_STATEMENTS, ...DELTA_MIGRATIONS };

  it.each(Object.keys(RELEASED).map(Number))("vydaná verze %i se nezměnila", (version) => {
    expect(
      hash(versions[version] ?? []),
      `Změnil jsi příkazy vydané verze ${version}. Vrať je a změnu přidej do DELTA_MIGRATIONS jako novou verzi.`,
    ).toBe(RELEASED[version]);
  });

  it("každá verze má zmrazený otisk a verze na sebe navazují", () => {
    const numbers = Object.keys(versions).map(Number);
    expect(numbers, "Nové verzi chybí otisk v RELEASED").toEqual(Object.keys(RELEASED).map(Number));
    expect(BASELINE_VERSION).toBe(29);
    const known = [...new Set([...numbers, ...Object.keys(RESERVED).map(Number)])].sort((a, b) => a - b);
    expect(known).toEqual(known.map((_, i) => BASELINE_VERSION + i));
    expect(SCHEMA_VERSION).toBe(numbers.at(-1));
  });

  it("každý sloupec ze schema.ts zakládá bootstrap", () => {
    const created = new Map<string, Set<string>>();
    const columnsOf = (table: string) => {
      if (!created.has(table)) created.set(table, new Set());
      return created.get(table)!;
    };
    for (const stmt of [...BOOTSTRAP_STATEMENTS, ...Object.values(DELTA_MIGRATIONS).flat()]) {
      const create = /^\s*CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*)\)\s*$/.exec(stmt);
      if (create) {
        // Každý sloupec je na vlastním řádku; omezení tabulky (PRIMARY KEY (…) apod.) sloupce nejsou.
        for (const line of create[2].split("\n")) {
          const column = /^\s*"?([a-z_][a-z0-9_]*)"?\s+[A-Z]/.exec(line);
          if (column) columnsOf(create[1]).add(column[1]);
        }
      }
      for (const alter of stmt.matchAll(/ALTER TABLE (\w+) ADD COLUMN IF NOT EXISTS "?(\w+)"?/g)) {
        columnsOf(alter[1]).add(alter[2]);
      }
    }

    const tables = Object.values<unknown>(schema).filter((value): value is PgTable => is(value, PgTable));
    expect(tables.length).toBeGreaterThan(20);
    const missing = tables.flatMap((table) => {
      const { name, columns } = getTableConfig(table);
      return columns.filter((c) => !created.get(name)?.has(c.name)).map((c) => `${name}.${c.name}`);
    });
    expect(missing, "Sloupce ze schema.ts, které bootstrap nezakládá").toEqual([]);
  });
});
