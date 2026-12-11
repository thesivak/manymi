import { describe, expect, it } from "vitest";
import {
  buildNewSequenceValues,
  checkRequestedSequence,
  compareSequencesForDefault,
  formatSequenceNumber,
  isUniqueViolation,
  issueYearFromDate,
  NumberingError,
  parseSeriesNumber,
  pickDefaultSequence,
  pickTemplateSequence,
  previewNextNumber,
} from "../numbering";
import { isRealIsoDate } from "../czech";

type Seq = Parameters<typeof pickDefaultSequence>[0][number];

function seq(partial: Partial<Seq> & Pick<Seq, "id">): Seq {
  return {
    companyId: "co-1",
    docType: "invoice",
    name: "Faktury",
    prefix: "",
    separator: "-",
    pattern: "yyyy-n",
    year: 2026,
    nextNumber: 1,
    padding: 4,
    isDefault: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

const scope = { companyId: "co-1", docType: "invoice" as const, year: 2026 };

describe("číslování dokladů — výběr řady", () => {
  it("vybírá výchozí řadu pro firmu + typ + rok deterministicky", () => {
    const rows = [
      seq({ id: "c", createdAt: "2026-03-01T00:00:00.000Z" }),
      seq({ id: "b", isDefault: true, createdAt: "2026-02-01T00:00:00.000Z" }),
      seq({ id: "a", isDefault: true, createdAt: "2026-02-01T00:00:00.000Z" }),
      seq({ id: "other-year", isDefault: true, year: 2025, createdAt: "2025-01-01T00:00:00.000Z" }),
      seq({ id: "other-type", isDefault: true, docType: "proforma" }),
      seq({ id: "other-co", isDefault: true, companyId: "co-2" }),
    ];
    // isDefault desc, createdAt asc, id asc → "a" (shodné createdAt, menší id)
    expect(pickDefaultSequence(rows, scope)?.id).toBe("a");
    // Pořadí vstupu nemá vliv
    expect(pickDefaultSequence([...rows].reverse(), scope)?.id).toBe("a");
  });

  it("bez výchozí řady bere nejstarší, pak podle id", () => {
    const rows = [
      seq({ id: "z", createdAt: "2026-01-02T00:00:00.000Z" }),
      seq({ id: "y", createdAt: "2026-01-01T00:00:00.000Z" }),
      seq({ id: "x", createdAt: "2026-01-01T00:00:00.000Z" }),
    ];
    expect(pickDefaultSequence(rows, scope)?.id).toBe("x");
    expect([...rows].sort(compareSequencesForDefault).map((r) => r.id)).toEqual(["x", "y", "z"]);
  });

  it("nikdy nepoužije řadu jiného roku — vrací null", () => {
    const rows = [seq({ id: "old", year: 2025, isDefault: true })];
    expect(pickDefaultSequence(rows, scope)).toBeNull();
  });

  it("vzor pro nový rok je nejnovější výchozí řada daného typu", () => {
    const rows = [
      seq({ id: "y24", year: 2024, isDefault: true, prefix: "OLD" }),
      seq({ id: "y25-alt", year: 2025, prefix: "ALT", createdAt: "2025-01-01T00:00:00.000Z" }),
      seq({ id: "y25", year: 2025, isDefault: true, prefix: "FV", createdAt: "2025-06-01T00:00:00.000Z" }),
      seq({ id: "pf", year: 2027, docType: "proforma", isDefault: true }),
    ];
    const tpl = pickTemplateSequence(rows, scope);
    expect(tpl?.id).toBe("y25");

    const values = buildNewSequenceValues(tpl, scope, "new-id", "now");
    expect(values).toMatchObject({
      id: "new-id",
      companyId: "co-1",
      docType: "invoice",
      prefix: "FV",
      year: 2026,
      nextNumber: 1,
      padding: 4,
      isDefault: true,
    });
  });

  it("bez vzoru použije výchozí prefix typu dokladu", () => {
    const values = buildNewSequenceValues(null, { ...scope, docType: "proforma" }, "id", "now");
    expect(values.prefix).toBe("Z-");
    expect(values.padding).toBe(4);
    expect(values.separator).toBe("-");
  });
});

describe("číslování dokladů — explicitně zvolená řada", () => {
  it("přijme řadu se shodnou firmou, typem a rokem", () => {
    expect(checkRequestedSequence(seq({ id: "ok" }), scope)).toBeNull();
  });

  it("odmítne neexistující nebo cizí řadu", () => {
    expect(checkRequestedSequence(undefined, scope)).toMatch(/neexistuje/);
    expect(checkRequestedSequence(seq({ id: "x", companyId: "co-2" }), scope)).toMatch(/neexistuje/);
  });

  it("odmítne řadu jiného typu dokladu", () => {
    expect(checkRequestedSequence(seq({ id: "x", docType: "quote" }), scope)).toMatch(
      /jiný typ dokladu/,
    );
  });

  it("odmítne řadu jiného roku", () => {
    expect(checkRequestedSequence(seq({ id: "x", year: 2025 }), scope)).toMatch(/rok 2025/);
  });
});

describe("číslování dokladů — rozpoznání čísla z řady", () => {
  const s = { prefix: "FV", year: 2026, padding: 4, separator: "-", pattern: "yyyy-n" };

  it("vrací pořadové číslo pro číslo ve formátu řady", () => {
    expect(parseSeriesNumber(s, "FV2026-0007")).toBe(7);
    expect(parseSeriesNumber(s, "FV2026-12345")).toBe(12345);
  });

  it("ručně zadané číslo mimo formát řady → null", () => {
    expect(parseSeriesNumber(s, "FV2025-0007")).toBeNull();
    expect(parseSeriesNumber(s, "XX2026-0007")).toBeNull();
    expect(parseSeriesNumber(s, "FV2026-7")).toBeNull(); // jiné odsazení
    expect(parseSeriesNumber(s, "FV2026-0000")).toBeNull();
    expect(parseSeriesNumber(s, "FV2026-00a7")).toBeNull();
    expect(parseSeriesNumber(s, "FV2026-")).toBeNull();
  });

  it.each([
    ["yy-n", "", "260029"],
    ["n-yyyy", "/", "0029/2026"],
    ["n-yy", "/", "0029/26"],
    ["n", "", "0029"],
  ])("skladba %s: zobrazení a rozklad čísla si odpovídají", (pattern, separator, body) => {
    const f = { prefix: "FV-", year: 2026, padding: 4, separator, pattern };
    expect(formatSequenceNumber(f, 29)).toBe(`FV-${body}`);
    expect(parseSeriesNumber(f, `FV-${body}`)).toBe(29);
    expect(parseSeriesNumber(f, "FV-")).toBeNull();
  });

  it("řada bez roku v čísle pokračuje i v novém roce a pro starší rok", () => {
    const rows = [
      seq({ id: "a", prefix: "FV-", pattern: "n", nextNumber: 30, isDefault: true }),
      seq({ id: "old", prefix: "FV-", pattern: "n", year: 2025, nextNumber: 13, isDefault: true }),
    ];
    for (const year of [2025, 2026, 2027]) {
      expect(previewNextNumber(rows, { ...scope, year }).number).toBe("FV-0030");
    }
  });

  it("náhled čísla odpovídá výchozí řadě, případně nové řadě pro rok", () => {
    const rows = [
      seq({ id: "a", prefix: "FV", nextNumber: 12, isDefault: true }),
      seq({ id: "old", prefix: "FV", year: 2025, nextNumber: 90, isDefault: true }),
    ];
    expect(previewNextNumber(rows, scope)).toMatchObject({
      sequence: { id: "a" },
      number: "FV2026-0012",
    });
    expect(previewNextNumber(rows, { ...scope, year: 2027 })).toEqual({
      sequence: null,
      number: "FV2027-0001",
    });
    expect(previewNextNumber([], { ...scope, docType: "credit_note" }).number).toBe("D-2026-0001");
  });
});

describe("číslování dokladů — pomocné funkce", () => {
  it("ověřuje skutečné kalendářní datum", () => {
    expect(isRealIsoDate("2026-02-28")).toBe(true);
    expect(isRealIsoDate("2028-02-29")).toBe(true);
    expect(isRealIsoDate("2026-02-29")).toBe(false);
    expect(isRealIsoDate("2026-13-01")).toBe(false);
    expect(isRealIsoDate("2026-1-01")).toBe(false);
    expect(issueYearFromDate("2025-12-31")).toBe(2025);
    expect(() => issueYearFromDate("2026-02-30")).toThrow(NumberingError);
  });

  it("rozpozná unique violation i zabalenou v cause", () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(isUniqueViolation({ cause: { code: "23505" } })).toBe(true);
    expect(isUniqueViolation({ code: "23503" })).toBe(false);
    expect(isUniqueViolation(new Error("x"))).toBe(false);
  });
});
