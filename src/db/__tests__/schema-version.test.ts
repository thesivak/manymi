import crypto from "node:crypto";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { BOOTSTRAP_STATEMENTS, SCHEMA_VERSION } from "@/db";
import * as schema from "@/db/schema";

// Při změně BOOTSTRAP_STATEMENTS zvyšte SCHEMA_VERSION v src/db/index.ts a přepište OBĚ hodnoty.
const EXPECTED = {
  version: 30,
  hash: "7ff856a0709f6b5e21c5e4dc72e3079eed704cf51c7fbafc6bdd3542022ce263",
};

describe("verze databázového schématu", () => {
  it("změna BOOTSTRAP_STATEMENTS znamená zvýšit SCHEMA_VERSION", () => {
    const hash = crypto.createHash("sha256").update(JSON.stringify(BOOTSTRAP_STATEMENTS)).digest("hex");
    expect(
      { version: SCHEMA_VERSION, hash },
      "Změnil jsi BOOTSTRAP_STATEMENTS → zvyš SCHEMA_VERSION v src/db/index.ts a aktualizuj EXPECTED (verzi i hash). " +
        "Bez vyšší verze se změna na produkční databázi nikdy neprovede.",
    ).toEqual(EXPECTED);
  });

  it("každý sloupec ze schema.ts zakládá bootstrap", () => {
    const created = new Map<string, Set<string>>();
    const columnsOf = (table: string) => {
      if (!created.has(table)) created.set(table, new Set());
      return created.get(table)!;
    };
    for (const stmt of BOOTSTRAP_STATEMENTS) {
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
