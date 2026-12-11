import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { companies, companyMemberships, numberSequences } from "@/db/schema";
import { todayIso } from "@/lib/domain/czech";
import { allocateDocumentNumber } from "@/lib/domain/numbering";
import { manymiImportBundleSchema, type ImportSequence } from "../bundle";
import { buildBundleFromFiles } from "../idoklad-files";
import { executeImportBundle } from "../runner";
import { mergeImportedSequence, prepareImportSequences } from "../sequences";

const YEAR = Number(todayIso().slice(0, 4));
const YY = String(YEAR).slice(-2);

function seq(over: Partial<ImportSequence> = {}): ImportSequence {
  return {
    externalId: "seq:1",
    docType: "invoice",
    name: "Faktury iDoklad",
    prefix: "",
    separator: "",
    year: YEAR,
    nextNumber: 29,
    padding: 4,
    pattern: "yyyy-n",
    isDefault: true,
    ...over,
  };
}

function invoice(number: string, issueDate = `${YEAR}-06-15`) {
  return {
    externalId: `invoice:${number}`,
    number,
    issueDate,
    duzp: issueDate,
    dueDate: issueDate,
    customer: { name: "Odběratel" },
    items: [{ description: "Práce", unitPriceMinor: 100_00, vatRate: 0 }],
    subtotalMinor: 100_00,
    totalMinor: 100_00,
  };
}

function bundle(sequences: ImportSequence[], numbers: string[] = []) {
  return manymiImportBundleSchema.parse({
    version: 1,
    source: "idoklad_api_v3",
    exportedAt: new Date().toISOString(),
    company: { externalId: "c", name: "Firma z iDokladu", vatPayer: false },
    sequences,
    invoices: numbers.map((n) => invoice(n)),
  });
}

function inferFromNumbers(numbers: string[]) {
  const json = JSON.stringify(bundle([], numbers));
  const bytes = new TextEncoder().encode(json);
  // Dva soubory = obecná cesta s odvozením řad (jediný .json se vrací beze změny).
  return buildBundleFromFiles([
    { name: "a.json", bytes },
    { name: "b.json", bytes },
  ]);
}

describe("prepareImportSequences", () => {
  it("přeskočí čísla, která už mají importované doklady, ale neskočí za ojedinělé vysoké číslo", () => {
    const [s] = prepareImportSequences(
      bundle([seq({ nextNumber: 27 })], [`${YEAR}0027`, `${YEAR}0028`, `${YEAR}9999`]),
    ).sequences;
    expect(s.nextNumber).toBe(29);
  });

  it("řady lišící se jen skladbou čísla nesmíchá", () => {
    const result = prepareImportSequences(
      bundle([
        seq({ externalId: "a", nextNumber: 29 }),
        seq({ externalId: "b", name: "Stará", pattern: "n", nextNumber: 5000, isDefault: false }),
      ]),
    );
    expect(result.sequences.map((s) => [s.externalId, s.nextNumber])).toEqual([["a", 29]]);
    expect(result.warnings.join()).toContain("Stará");
  });

  it("nechá jednu výchozí řadu na typ a rok", () => {
    const { sequences: rows } = prepareImportSequences(
      bundle([
        seq({ externalId: "a", prefix: "A", nextNumber: 3, isDefault: false }),
        seq({ externalId: "b", prefix: "B", nextNumber: 40, isDefault: false }),
        seq({ externalId: "c", prefix: "C", docType: "proforma", isDefault: true }),
      ]),
    );
    expect(rows.filter((r) => r.isDefault).map((r) => r.prefix)).toEqual(["B", "C"]);
  });
});

describe("mergeImportedSequence", () => {
  const existing = { name: "Vydané faktury", prefix: "", separator: "-", year: YEAR, padding: 4, pattern: "yyyy-n" };

  it("nepoužitá řada převezme formát i čítač z iDokladu", () => {
    expect(mergeImportedSequence({ ...existing, nextNumber: 1 }, seq())).toEqual({
      values: { name: "Faktury iDoklad", separator: "", padding: 4, pattern: "yyyy-n", nextNumber: 29 },
      warning: null,
    });
  });

  it("používané řadě nechá formát, čítač posune jen dopředu a upozorní", () => {
    const ahead = mergeImportedSequence({ ...existing, nextNumber: 3 }, seq());
    expect(ahead.values).toMatchObject({ separator: "-", nextNumber: 29 });
    expect(ahead.warning).toContain(`${YEAR}-0029`);
    expect(
      mergeImportedSequence({ ...existing, separator: "", nextNumber: 35 }, seq()),
    ).toMatchObject({ values: { nextNumber: 35 }, warning: null });
  });
});

describe("odvození řady ze souborů", () => {
  it.each([
    [[`${YEAR}0027`, `${YEAR}0028`], { prefix: "", separator: "", padding: 4, nextNumber: 29 }],
    [[`FV-${YEAR}-0012`], { prefix: "FV-", separator: "-", padding: 4, nextNumber: 13 }],
    [[`${YY}0027`, `${YY}0028`], { prefix: "", separator: "", pattern: "yy-n", nextNumber: 29 }],
    [[`28/${YEAR}`, `9/${YEAR}`], { prefix: "", separator: "/", pattern: "n-yyyy", padding: 1, nextNumber: 29 }],
    [[`FV28/${YY}`], { prefix: "FV", separator: "/", pattern: "n-yy", nextNumber: 29 }],
    [["FV-0027", "FV-0028"], { prefix: "FV-", pattern: "n", padding: 4, nextNumber: 29 }],
    // Ojedinělé ruční číslo převažující formát nezmění.
    [[`${YEAR}0027`, `${YEAR}0028`, "987654"], { prefix: "", pattern: "yyyy-n", nextNumber: 29 }],
    [[`${YEAR}/007`, `${YEAR}/012`], { prefix: "", separator: "/", padding: 3, nextNumber: 13 }],
  ])("%j", (numbers, expected) => {
    const result = inferFromNumbers(numbers);
    expect(result.sequences).toHaveLength(1);
    expect(result.sequences[0]).toMatchObject(expected);
    expect(result.warnings).toEqual([]);
  });

  it("upozorní, když na formát čísla nejde navázat", () => {
    const result = inferFromNumbers(["FV-12-A"]);
    expect(result.sequences).toEqual([]);
    expect(result.warnings.join()).toContain("FV-12-A");
  });
});

describe("import do firmy založené v Manymi (PostgreSQL)", () => {
  const hasPg = Boolean(process.env.DATABASE_URL?.startsWith("postgres"));

  async function withCompany(nextNumber: number, run: (id: string, userId: string) => Promise<void>) {
    await ensureDatabaseReady();
    const now = new Date().toISOString();
    const companyId = `test-co-${crypto.randomUUID()}`;
    const userId = `test-user-${crypto.randomUUID()}`;
    try {
      await db
        .insert(companies)
        .values({ id: companyId, name: "Test řady", vatPayer: false, createdAt: now, updatedAt: now });
      await db
        .insert(companyMemberships)
        .values({ id: crypto.randomUUID(), companyId, userId, role: "owner", createdAt: now });
      // Stejná řada, jakou zakládá registrace firmy.
      await db.insert(numberSequences).values({
        id: crypto.randomUUID(),
        companyId,
        docType: "invoice",
        name: "Vydané faktury",
        prefix: "",
        year: YEAR,
        nextNumber,
        padding: 4,
        isDefault: true,
        createdAt: "2020-01-01T00:00:00.000Z",
      });
      await run(companyId, userId);
    } finally {
      await db.delete(companies).where(eq(companies.id, companyId));
    }
  }

  const runImport = (companyId: string, userId: string, sequences: ImportSequence[], numbers: string[]) =>
    executeImportBundle({
      bundle: bundle(sequences, numbers),
      userId,
      userEmail: "test@example.com",
      options: { targetMode: "existing_company", existingCompanyId: companyId },
    });
  const allocate = (companyId: string) =>
    db.transaction((tx) =>
      allocateDocumentNumber(tx, { companyId, docType: "invoice", issueDate: todayIso() }),
    );

  it.skipIf(!hasPg)("pokračuje dalším číslem a opakovaný import čítač nevrátí", async () => {
    await withCompany(1, async (companyId, userId) => {
      const numbers = [`${YEAR}0027`, `${YEAR}0028`];
      const report = await runImport(companyId, userId, [seq()], numbers);
      expect(report.nextInvoiceNumber).toBe(`${YEAR}0029`);
      expect((await allocate(companyId)).number).toBe(`${YEAR}0029`);

      const again = await runImport(companyId, userId, [seq()], numbers);
      expect(again.nextInvoiceNumber).toBe(`${YEAR}0030`);
      expect(again.warnings).toEqual([]);
    });
  }, 30000);

  it.skipIf(!hasPg)("řada s jiným prefixem nahradí nepoužitou výchozí řadu", async () => {
    await withCompany(1, async (companyId, userId) => {
      const report = await runImport(companyId, userId, [seq({ prefix: "FV" })], []);
      expect(report.nextInvoiceNumber).toBe(`FV${YEAR}0029`);
      const defaults = await db
        .select()
        .from(numberSequences)
        .where(and(eq(numberSequences.companyId, companyId), eq(numberSequences.isDefault, true)));
      expect(defaults.map((d) => d.prefix)).toEqual(["FV"]);
    });
  }, 30000);

  it.skipIf(!hasPg)("naváže i na číslo bez roku a nový rok ho nevrátí na začátek", async () => {
    await withCompany(1, async (companyId, userId) => {
      const imported = seq({ prefix: "FV-", pattern: "n" });
      const report = await runImport(companyId, userId, [imported], ["FV-0028"]);
      expect(report.nextInvoiceNumber).toBe("FV-0029");
      const allocateIn = (year: number) =>
        db.transaction((tx) =>
          allocateDocumentNumber(tx, { companyId, docType: "invoice", issueDate: `${year}-01-02` }),
        );
      expect((await allocateIn(YEAR)).number).toBe("FV-0029");
      expect((await allocateIn(YEAR + 1)).number).toBe("FV-0030");
      expect((await allocateIn(YEAR)).number).toBe("FV-0031");
    });
  }, 30000);

  it.skipIf(!hasPg)("po změně prefixu v Manymi opakovaný import nespadne a úpravu zachová", async () => {
    await withCompany(1, async (companyId, userId) => {
      await runImport(companyId, userId, [seq({ prefix: "FV" })], []);
      await db
        .update(numberSequences)
        .set({ prefix: "FA" })
        .where(and(eq(numberSequences.companyId, companyId), eq(numberSequences.prefix, "FV")));
      const report = await runImport(companyId, userId, [seq({ prefix: "FV" })], []);
      expect(report.nextInvoiceNumber).toBe(`FA${YEAR}0029`);
    });
  }, 30000);

  it.skipIf(!hasPg)("používanou výchozí řadu nepřepíše a upozorní", async () => {
    await withCompany(3, async (companyId, userId) => {
      const report = await runImport(companyId, userId, [seq({ prefix: "FV" })], []);
      expect(report.nextInvoiceNumber).toBe(`${YEAR}-0003`);
      expect(report.warnings.join()).toContain("Vydané faktury");
    });
  }, 30000);
});
