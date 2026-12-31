import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, getTableColumns, sql } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { cnbRates, companies, purchases } from "@/db/schema";
import { CNB_LIST_2026_11_30, connectionReset, stubCnbFetch } from "@/__tests__/helpers/cnb-fixture";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import {
  createV29Database,
  simulateColdStart,
  simulateSkippedMigration,
  V29_COMPANY_ID,
} from "@/__tests__/helpers/v29-database";

const GOOGLE = {
  supplierName: "Google Cloud EMEA Limited", supplierDic: "IE3668997OH", supplierCountry: "IE",
  externalNumber: "5753318920", issueDate: "2026-11-30", currency: "EUR", vatMode: "reverse_charge",
  items: [{ description: "Google Workspace", unitPrice: 16.2 }], total: 16.2,
};
const SIVAK = {
  supplierName: "Matthew James Sivák", externalNumber: "20260012", issueDate: "2026-12-01", currency: "CZK",
  vatMode: "non_vat", items: [{ description: "Programátorské práce", unitPrice: 10000 }], total: 10000,
};

/** Produkční chyba z 11. 12. 2026: databáze na verzi 29 bez `number_sequences.pattern`, neplátce DPH. */
describe.skipIf(!localTestDbEnabled())("create_received_invoice na databázi z verze 29", () => {
  let v29: Awaited<ReturnType<typeof createV29Database>>;
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    // Jen hodiny, časovače musí běžet (připojení k databázi).
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-11T13:06:00Z") });
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
    v29 = await createV29Database();
  }, 30_000);
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await v29.close();
  });

  async function create(args: Record<string, unknown>) {
    // Nový modul = prázdná paměťová cache kurzů, scénáře na sobě nezávisí.
    vi.resetModules();
    const { callMcpTool } = await import("../server");
    // Databáze verze 29 ještě nemá sloupce z migrací 36 a 38.
    const v29Columns = {
      ...getTableColumns(companies),
      registryNoteEn: sql<string | null>`NULL`,
      pohodaVatMapJson: sql<string | null>`NULL`,
    };
    const [company] = await db.select(v29Columns).from(companies).where(eq(companies.id, V29_COMPANY_ID));
    const res = await callMcpTool(company, "create_received_invoice", args);
    const text = res.content[0].text ?? "";
    return res.isError ? { error: text } : { data: JSON.parse(text) };
  }

  it("bez sloupce vrátí srozumitelnou chybu, po startu nové verze projde", async () => {
    simulateSkippedMigration();
    expect((await create(SIVAK)).error).toMatch(/^Databázové schéma neodpovídá aplikaci .*\(ID chyby: [0-9a-f]{8}\)$/);
    expect(logged).toHaveBeenCalledWith("MCP internal error", expect.objectContaining({ code: "42703" }));
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(/select|Sivák/i);

    simulateColdStart();
    await ensureDatabaseReady();
    expect((await create(SIVAK)).data).toMatchObject({ number: "PF-2026-0007", total: 10000, totalCzk: 10000 });
  });

  it("EUR s ručním kurzem 24.410 projde bez dotazu na ČNB", async () => {
    const hosts = stubCnbFetch();
    await ensureDatabaseReady();
    expect((await create({ ...GOOGLE, exchangeRate: 24.41 })).data).toMatchObject({
      number: "PF-2026-0007", total: 16.2, totalCzk: 395.44, exchangeRate: 24.41, exchangeRateSource: "manual",
    });
    expect(hosts).toEqual([]);
  });

  it("EUR bez kurzu při výpadku www.cnb.cz vezme kurz z api.cnb.cz a uloží ho do cache", async () => {
    const hosts = stubCnbFetch({ www: connectionReset });
    await ensureDatabaseReady();
    expect((await create(GOOGLE)).data).toMatchObject({
      number: "PF-2026-0007", total: 16.2, totalCzk: 395.44, exchangeRate: 24.41, exchangeRateSource: "cnb",
    });
    const [stored] = await db.select().from(purchases).where(eq(purchases.number, "PF-2026-0007"));
    expect(stored).toMatchObject({ exchangeRate: "24.410", exchangeRateAmount: 1, exchangeRateDate: "2026-11-30" });

    // Druhá instance už kurz čte z databáze.
    expect((await create({ ...GOOGLE, externalNumber: "druhá" })).data).toMatchObject({ exchangeRate: 24.41 });
    expect(hosts).toEqual(["www.cnb.cz", "api.cnb.cz"]);
  });

  it("výpadek všech zdrojů ČNB vrátí důvod a nic nezapíše", async () => {
    stubCnbFetch({ www: connectionReset, api: () => new Response("", { status: 403 }) });
    await ensureDatabaseReady();
    expect((await create(GOOGLE)).error).toMatch(
      /ČNB ke dni 2026-11-30 \(www\.cnb\.cz: spojení selhalo; api\.cnb\.cz: HTTP 403\).*zadejte kurz ručně/,
    );
    expect(await db.select().from(purchases)).toHaveLength(1);
    expect(await db.select().from(cnbRates)).toHaveLength(0);
  });

  describe("databázová cache kurzů", () => {
    const load = async () => {
      vi.resetModules();
      const { getCnbExchangeRates } = await import("@/lib/domain/cnb");
      return getCnbExchangeRates("2026-11-30");
    };
    beforeEach(async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await ensureDatabaseReady();
    });

    it("z cache vrátí totožný lístek jako ze zdroje", async () => {
      const hosts = stubCnbFetch();
      const fresh = await load();
      expect(await load()).toEqual(fresh);
      expect(hosts).toHaveLength(1);
    });

    const listOf = (...codes: string[]) =>
      CNB_LIST_2026_11_30.split("\n")
        .filter((line, i) => i < 2 || codes.some((code) => line.includes(`|${code}|`)))
        .join("\n");
    it.each([
      ["disjunktní měny", listOf("EUR"), listOf("USD")],
      ["překrývající se měny", listOf("EUR", "USD", "HUF"), listOf("EUR", "USD", "PLN")],
    ])("souběžné zápisy se nesmíchají: %s", async (_name, ...lists) => {
      // INSERT v této dočasné databázi trvá 300 ms, takže bez zámku by druhý zápis stihl svůj DELETE
      // ještě před potvrzením prvního. Čas je pevný, smíchané řádky by tedy prošly i kontrolou při čtení.
      await v29.sql.unsafe(`
        CREATE FUNCTION slow_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NULL; END $$;
        CREATE TRIGGER slow_insert BEFORE INSERT ON cnb_rates FOR EACH STATEMENT EXECUTE FUNCTION slow_insert()`);
      // ČNB odpoví, až když čekají oba požadavky, aby oba minuly cache.
      let waiting = 0;
      let release = () => {};
      const bothWaiting = new Promise<void>((resolve) => (release = resolve));
      const hosts = stubCnbFetch({
        www: async () => {
          const list = lists[waiting++];
          if (waiting === lists.length) release();
          await bothWaiting;
          return new Response(list);
        },
      });
      vi.resetModules();
      const { getCnbExchangeRates } = await import("@/lib/domain/cnb");
      const results = await Promise.all(lists.map(() => getCnbExchangeRates("2026-11-30")));
      expect(hosts).toEqual(["www.cnb.cz", "www.cnb.cz"]);
      expect(console.warn).not.toHaveBeenCalled();

      // Další instance přečte z cache přesně jeden z obou lístků.
      expect(results).toContainEqual(await load());
      expect(hosts).toHaveLength(2);
    });

    it.each([
      ["jiné číslo lístku", { listNumber: "228" }],
      ["jiné datum vyhlášení", { publishedDate: "2026-11-27" }],
      ["jiný zápis", { fetchedAt: "2026-12-01T00:00:00.000Z" }],
      ["nekladný kurz", { rate: "0" }],
    ])("poškozenou cache (%s) ignoruje a nahradí celým lístkem", async (_name, damage) => {
      const hosts = stubCnbFetch();
      const fresh = await load();
      await db.update(cnbRates).set(damage).where(eq(cnbRates.currency, "EUR"));
      expect(await load()).toEqual(fresh);
      expect(hosts).toHaveLength(2);
      expect(await load()).toEqual(fresh);
      expect(hosts).toHaveLength(2);
    });
  });
});
