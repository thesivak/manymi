import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOOTSTRAP_STATEMENTS, DELTA_MIGRATIONS, ensureDatabaseReady, SCHEMA_VERSION } from "@/db";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { createV29Database, dumpTables, simulateColdStart, V29_COMPANY_ID } from "@/__tests__/helpers/v29-database";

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
  const DELTAS = Object.keys(DELTA_MIGRATIONS).map(Number).sort((a, b) => a - b);
  // Delty po verzi 29 jen přidávají sloupce: pattern (30), výchozí měna a účet odběratele (31, NULL).
  const withPattern = (dump: Awaited<ReturnType<typeof dumpTables>>) => ({
    ...dump,
    // Migrace 36: anglické znění zápisu v rejstříku je u existujících firem NULL.
    companies: (dump.companies ?? []).map((row) => ({ ...row, registry_note_en: null, pohoda_vat_map_json: null })),
    // Migrace 39: členění DPH je u existujících položek neurčené, nic se nedopočítává.
    invoice_items: (dump.invoice_items ?? []).map((row) => ({ ...row, vat_classification: null })),
    catalog_items: (dump.catalog_items ?? []).map((row) => ({ ...row, vat_classification: null })),
    number_sequences: dump.number_sequences.map((row) => ({ ...row, pattern: "yyyy-n" })),
    contacts: (dump.contacts ?? []).map((row) => ({ ...row, default_currency: null, default_bank_account_id: null, default_language: null })),
    // Migrace 32 až 34: původ účtu, jeho otisk a výslovný VS jsou u existujících dokladů NULL.
    invoices: (dump.invoices ?? []).map((row) => ({
      ...row, bank_account_source: null, bank_account_source_ref: null, explicit_variable_symbol: null,
      // Migrace 37: věta o vyúčtování zůstává u starších dokladů v note_before.
      settlement_note: null,
      // Migrace 38: okolnost platby a příznak EET jsou u existujících dokladů a úhrad NULL (neposouzeno).
      payment_channel: null, subject_to_eet: null,
    })),
    payments: (dump.payments ?? []).map((row) => ({ ...row, channel: null, subject_to_eet: null })),
    cash_vouchers: (dump.cash_vouchers ?? []).map((row) => ({ ...row, subject_to_eet: null })),
    invoice_templates: (dump.invoice_templates ?? []).map((row) => ({ ...row, payment_channel: null })),
    user_preferences: (dump.user_preferences ?? []).map((row) => ({ ...row, eet_notice_dismissed_at: null })),
  });

  it("přidá jen nové sloupce, veškerá obchodní data zůstanou beze změny", async () => {
    // Existující odběratel: po migraci má výchozí měnu, účet a jazyk NULL, ostatní údaje beze změny.
    await v29.sql`INSERT INTO contacts (id, company_id, name, dic, country, default_due_days, created_at, updated_at)
      VALUES ('zapfloor', ${V29_COMPANY_ID}, 'Zapfloor Next generation', 'BE0552588214', 'Belgie', 15, '2026-01-01', '2026-01-01')`;
    await v29.sql`INSERT INTO payments (id, company_id, amount_minor, paid_at, method, created_at)
      VALUES ('eet-pay', ${V29_COMPANY_ID}, 1000, '2027-01-02', 'cash', '2027-01-02')`;
    await v29.sql`INSERT INTO cash_registers (id, company_id, name, created_at) VALUES ('eet-reg', ${V29_COMPANY_ID}, 'Pokladna', '2027-01-02')`;
    await v29.sql`INSERT INTO cash_vouchers (id, company_id, cash_register_id, number, direction, amount_minor, issued_at, created_at)
      VALUES ('eet-pd', ${V29_COMPANY_ID}, 'eet-reg', 'PPD-1', 'in', 1000, '2027-01-02', '2027-01-02')`;
    const before = await dumpTables(v29.sql);
    expect(before.contacts).toHaveLength(1);
    expect(before.invoices).toHaveLength(7);
    expect(before.number_sequences[0]).not.toHaveProperty("pattern");
    // Bez řádku v payments a cash_vouchers by test nepoznal, že migrace starou úhradu sama označí.
    expect(before.payments).toContainEqual(expect.objectContaining({ id: "eet-pay" }));
    expect(before.cash_vouchers).toHaveLength(1);

    await ensureDatabaseReady();
    expect(await versions()).toEqual([4, 6, 8, 10, 12, 28, 29, ...DELTAS]);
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

  // Stav databáze před členěním DPH: bez sloupců a bez záznamu verze 39.
  const undoVatClassification = async () => {
    await v29.sql.unsafe(`ALTER TABLE invoice_items DROP COLUMN vat_classification;
      ALTER TABLE catalog_items DROP COLUMN vat_classification;
      ALTER TABLE companies DROP COLUMN pohoda_vat_map_json;
      DELETE FROM manymi_schema_meta WHERE version >= 38`);
  };

  it.each([37, 38])("upgrade z verze %i přidá členění DPH a data nezmění", async (from) => {
    await ensureDatabaseReady();
    const migrated = await dumpTables(v29.sql);
    await undoVatClassification();
    if (from === 38) await v29.sql`INSERT INTO manymi_schema_meta VALUES (38, '2026-12-30')`;

    simulateColdStart();
    await ensureDatabaseReady();
    expect(await versions()).toContain(39);
    expect(await dumpTables(v29.sql)).toEqual(migrated);
  });

  it("nižší verze, která se do kódu dostala až po vyšší, se doplní a nepřeskočí", async () => {
    await ensureDatabaseReady();
    const migrated = await dumpTables(v29.sql);
    // Databáze už má nejvyšší verzi, ale chybí jí starší (sloučení větví v opačném pořadí).
    await v29.sql.unsafe("ALTER TABLE invoices DROP COLUMN settlement_note; DELETE FROM manymi_schema_meta WHERE version = 37");
    expect(await versions()).toContain(SCHEMA_VERSION);

    simulateColdStart();
    await ensureDatabaseReady();
    expect(await versions()).toEqual([4, 6, 8, 10, 12, 28, 29, ...DELTAS]);
    expect(await dumpTables(v29.sql)).toEqual(migrated);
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
    expect(await versions()).toEqual([4, 6, 8, 10, 12, 28, 29, ...DELTAS]);

    await v29.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    simulateColdStart();
    await ensureDatabaseReady();
    expect(await versions()).toEqual([29, ...DELTAS]);
    expect(DELTAS.at(-1)).toBe(SCHEMA_VERSION);
    expect(await v29.sql`SELECT pattern FROM number_sequences`).toHaveLength(0);
  });
});
