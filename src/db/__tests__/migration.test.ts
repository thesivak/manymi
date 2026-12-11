import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOOTSTRAP_STATEMENTS, ensureDatabaseReady, SCHEMA_VERSION } from "@/db";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { createV29Database, dumpTables, simulateColdStart } from "@/__tests__/helpers/v29-database";

describe.skipIf(!localTestDbEnabled())("migrace databáze z verze 29", () => {
  let v29: Awaited<ReturnType<typeof createV29Database>>;
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
    v29 = await createV29Database();
  }, 30_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await v29.close();
  });
  const versions = async () =>
    (await v29.sql`SELECT version FROM manymi_schema_meta ORDER BY version`).map((r) => r.version);
  const withPattern = (dump: Awaited<ReturnType<typeof dumpTables>>) => ({
    ...dump,
    number_sequences: dump.number_sequences.map((row) => ({ ...row, pattern: "yyyy-n" })),
  });

  it("přidá jen pattern, veškerá obchodní data zůstanou beze změny", async () => {
    const before = await dumpTables(v29.sql);
    expect(before.invoices).toHaveLength(7);
    expect(before.number_sequences[0]).not.toHaveProperty("pattern");

    await ensureDatabaseReady();
    expect(await versions()).toEqual([4, 6, 8, 10, 12, 28, 29, SCHEMA_VERSION]);
    expect(await dumpTables(v29.sql)).toEqual(withPattern(before));

    // Další studený start už nic nedělá.
    simulateColdStart();
    await ensureDatabaseReady();
    expect(await dumpTables(v29.sql)).toEqual(withPattern(before));

    // Kontrola, že fixture chybu opravdu zachytí: opakovaný plný bootstrap doklady přepíše.
    for (const stmt of BOOTSTRAP_STATEMENTS) await v29.sql.unsafe(stmt);
    const [huf] = await v29.sql`SELECT total_czk_minor FROM invoices WHERE id = 'huf'`;
    expect(Number(huf.total_czk_minor)).toBe(65_980);
  });

  it("vada, na které by spadl historický bootstrap, migraci neblokuje", async () => {
    // Chybějící unikátní index a duplicitní data.
    await v29.sql`DROP INDEX number_sequences_unique_idx`;
    await v29.sql`INSERT INTO number_sequences (id, company_id, doc_type, name, prefix, year, created_at)
      SELECT 'dup', company_id, doc_type, name, prefix, year, created_at FROM number_sequences WHERE id = 'fa'`;
    await ensureDatabaseReady();
    expect((await v29.sql`SELECT DISTINCT pattern FROM number_sequences`).map((r) => r.pattern)).toEqual(["yyyy-n"]);
  });

  it("na obsazený zámek čeká nejvýše 5 s, nic nezmění a další pokus projde", async () => {
    const before = await dumpTables(v29.sql);
    const other = postgres(v29.url, { max: 1 });
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const reader = other.begin(async (tx) => {
      await tx`SELECT * FROM number_sequences`;
      locked();
      await released;
    });
    await isLocked;
    const startedAt = Date.now();
    await expect(ensureDatabaseReady()).rejects.toMatchObject({ code: "55P03" });
    expect(Date.now() - startedAt).toBeLessThan(9_000);
    release();
    await reader;
    await other.end();

    expect(logged).toHaveBeenCalledWith(
      "Database schema migration failed",
      expect.objectContaining({ targetVersion: SCHEMA_VERSION, code: "55P03" }),
    );
    expect(await versions()).not.toContain(SCHEMA_VERSION);
    expect(await dumpTables(v29.sql)).toEqual(before);

    await ensureDatabaseReady();
    expect(await dumpTables(v29.sql)).toEqual(withPattern(before));
  }, 20_000);

  it("starší databáze i prázdná databáze projdou plným bootstrapem a pak deltou", async () => {
    await v29.sql`DELETE FROM manymi_schema_meta WHERE version = 29`;
    await ensureDatabaseReady();
    expect(await versions()).toEqual([4, 6, 8, 10, 12, 28, 29, SCHEMA_VERSION]);

    await v29.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    simulateColdStart();
    await ensureDatabaseReady();
    expect(await versions()).toEqual([29, SCHEMA_VERSION]);
    expect(await v29.sql`SELECT pattern FROM number_sequences`).toHaveLength(0);
  });
});
