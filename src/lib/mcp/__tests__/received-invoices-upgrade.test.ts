import crypto from "node:crypto";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, ensureDatabaseReady, SCHEMA_VERSION } from "@/db";
import { cnbRates, companies, numberSequences, purchases, type Company } from "@/db/schema";
import { connectionReset, stubCnbFetch } from "@/__tests__/helpers/cnb-fixture";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { callMcpTool } from "../server";

/**
 * Produkční chyba z 11. 12. 2026: databáze na verzi 29 bez `number_sequences.pattern`.
 * Test mění schéma, proto běží ve vlastní dočasné databázi na stejném lokálním serveru.
 */
describe.skipIf(!localTestDbEnabled())("create_received_invoice po aktualizaci databáze z verze 29", () => {
  const testUrl = process.env.DATABASE_URL!;
  const dbName = `manymi_upgrade_${crypto.randomUUID().replaceAll("-", "")}`;
  const forDb = globalThis as unknown as { __manymiSql?: Sql; __manymiSchemaInit?: Promise<void> };
  let admin: Sql;
  let raw: Sql;
  let company: Company;

  const GOOGLE = {
    supplierName: "Google Cloud EMEA Limited", supplierDic: "IE3668997OH", supplierCountry: "IE",
    externalNumber: "5753318920", issueDate: "2026-11-30", currency: "EUR", vatMode: "reverse_charge",
    items: [{ description: "Google Workspace", unitPrice: 16.2 }], total: 16.2,
  };
  const SIVAK = {
    supplierName: "Matthew James Sivák", externalNumber: "20260012", issueDate: "2026-12-01", currency: "CZK",
    vatMode: "non_vat", items: [{ description: "Programátorské práce", unitPrice: 10000 }], total: 10000,
  };
  const create = async (args: Record<string, unknown>) => {
    const res = await callMcpTool(company, "create_received_invoice", args);
    const text = res.content[0].text;
    return res.isError ? { error: text } : { data: JSON.parse(text) };
  };

  beforeAll(async () => {
    admin = postgres(testUrl, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(testUrl);
    url.pathname = `/${dbName}`;
    vi.stubEnv("DATABASE_URL", url.toString());
    raw = postgres(url.toString(), { max: 1 });

    // Stav produkce: řádek verze 29 existuje, sloupec pattern ne.
    await ensureDatabaseReady();
    await raw`ALTER TABLE number_sequences DROP COLUMN pattern`;
    await raw`DELETE FROM manymi_schema_meta`;
    await raw`INSERT INTO manymi_schema_meta (version, applied_at) VALUES (29, '2026-12-08T00:00:00.000Z')`;

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await db.insert(companies).values({
      id, name: "sivak.ai s.r.o.", ico: "23010282", vatPayer: false, vatStatus: "non_vat_payer", createdAt: now, updatedAt: now,
    });
    [company] = await db.select().from(companies).where(eq(companies.id, id));
    await raw`INSERT INTO number_sequences (id, company_id, doc_type, name, prefix, year, next_number, created_at)
      VALUES ('rada', ${id}, 'received_invoice', 'Přijaté faktury', 'PF-', 2026, 7, ${now})`;
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await forDb.__manymiSql?.end();
    await raw?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("bez sloupce vrátí srozumitelnou chybu a po startu nové verze se schéma samo opraví", async () => {
    // Instance, která bootstrap přeskočila (na produkci kvůli nezvýšené verzi).
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = await create(SIVAK);
    expect(broken.error).toMatch(/^Databázové schéma neodpovídá aplikaci .*\(ID chyby: [0-9a-f]{8}\)$/);
    expect(logged.mock.calls[0][1]).toMatchObject({ code: "42703", message: expect.stringContaining("pattern") });
    logged.mockRestore();

    // Studený start nasazené verze.
    forDb.__manymiSchemaInit = undefined;
    await ensureDatabaseReady();
    const versions = await raw`SELECT version FROM manymi_schema_meta ORDER BY version`;
    expect(versions.map((r) => r.version)).toEqual([29, SCHEMA_VERSION]);
    const [sequence] = await db.select().from(numberSequences).where(eq(numberSequences.id, "rada"));
    expect(sequence).toMatchObject({ pattern: "yyyy-n", nextNumber: 7, prefix: "PF-" });
  });

  it("CZK i EUR faktura neplátce projdou; kurz se při výpadku www.cnb.cz vezme z api.cnb.cz", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const hosts = stubCnbFetch({ www: connectionReset });

    expect((await create(SIVAK)).data).toMatchObject({ number: "PF-2026-0007", total: 10000, totalCzk: 10000 });
    expect((await create({ ...GOOGLE, exchangeRate: 24.41 })).data).toMatchObject({
      number: "PF-2026-0008", total: 16.2, totalCzk: 395.44, exchangeRate: 24.41, exchangeRateSource: "manual",
    });
    expect(hosts).toEqual([]);

    expect((await create({ ...GOOGLE, externalNumber: "5753318920-CNB" })).data).toMatchObject({
      number: "PF-2026-0009", total: 16.2, totalCzk: 395.44, exchangeRate: 24.41, exchangeRateSource: "cnb",
    });
    expect(hosts).toEqual(["www.cnb.cz", "api.cnb.cz"]);
    logged.mockRestore();

    const [stored] = await db.select().from(purchases).where(eq(purchases.number, "PF-2026-0009"));
    expect(stored).toMatchObject({ exchangeRate: "24.410", exchangeRateAmount: 1, exchangeRateDate: "2026-11-30" });
    const [cached] = await db.select().from(cnbRates).where(eq(cnbRates.currency, "EUR"));
    expect(cached).toMatchObject({ requestedDate: "2026-11-30", rate: "24.410", listNumber: "229" });
  });

  it("výpadek všech zdrojů ČNB vrátí důvod a nic nezapíše", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    stubCnbFetch({ www: connectionReset, api: () => new Response("", { status: 403 }) });
    const before = await db.select().from(purchases);
    const { error } = await create({ ...GOOGLE, externalNumber: "X", issueDate: "2026-12-02" });
    logged.mockRestore();
    expect(error).toMatch(/ČNB ke dni 2026-12-02 \(www\.cnb\.cz: spojení selhalo; api\.cnb\.cz: HTTP 403\).*zadejte kurz ručně/);
    expect(await db.select().from(purchases)).toHaveLength(before.length);
  });
});
