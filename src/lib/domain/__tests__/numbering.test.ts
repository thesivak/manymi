import { describe, expect, it } from "vitest";
import {
  buildNewSequenceValues,
  checkRequestedSequence,
  compareSequencesForDefault,
  isUniqueViolation,
  issueYearFromDate,
  NumberingError,
  parseSeriesNumber,
  pickDefaultSequence,
  pickTemplateSequence,
  previewNextNumber,
  hasLeakedTemplateSyntax,
  documentNumberProblem,
  malformedSequenceProblem,
  sequenceFormatProblem,
} from "../numbering";
import { extractVariableSymbol, formatInvoiceNumber, isRealIsoDate } from "../czech";

type Seq = Parameters<typeof pickDefaultSequence>[0][number];

function seq(partial: Partial<Seq> & Pick<Seq, "id">): Seq {
  return {
    companyId: "co-1",
    docType: "invoice",
    name: "Faktury",
    prefix: "",
    separator: "-",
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

  it("bez vzoru použije výchozí prefix typu dokladu a formát RRRRNNNN bez pomlčky", () => {
    const values = buildNewSequenceValues(null, { ...scope, docType: "proforma" }, "id", "now");
    expect(values.prefix).toBe("Z");
    expect(values.padding).toBe(4);
    expect(values.separator).toBe("");
  });

  it("výchozí řada daňových dokladů k platbě má tvar DD20260001", () => {
    const taxScope = { ...scope, docType: "tax_document" as const };
    const values = buildNewSequenceValues(null, taxScope, "id", "now");
    expect(values).toMatchObject({ prefix: "DD", separator: "", padding: 4 });
    expect(previewNextNumber([], taxScope).number).toBe("DD20260001");
    expect(previewNextNumber([], scope).number).toBe("20260001");
  });

  it("poškozenou importovanou řadu (nerozvinutá maska) nekopíruje do nového roku", () => {
    const broken = seq({ id: "b", year: 2025, isDefault: true, prefix: "B{", separator: "}{" });
    const values = buildNewSequenceValues(broken, { ...scope, docType: "tax_document" }, "id", "now");
    expect(values.prefix).toBe("DD");
    expect(values.separator).toBe("");
  });
});

describe("číslování dokladů — nerozvinutá maska v řadě (B{2026}{0003)", () => {
  // Import ze 30. 11. 2026 (před opravou parseru) uložil masku iDokladu „B{RRRR}{CCCC}“
  // jako prefix „B{“ a oddělovač „}{“ — a z toho vzniklo číslo „B{2026}{0003“.
  const broken = { prefix: "B{", separator: "}{", year: 2026, padding: 4 };

  it("reprodukuje chybné číslo ze zachycených hodnot řady", () => {
    expect(formatInvoiceNumber(broken.prefix, 2026, 3, 4, broken.separator)).toBe("B{2026}{0003");
  });

  it("řadu se složenými závorkami pozná jako poškozenou", () => {
    expect(hasLeakedTemplateSyntax(broken)).toBe(true);
    expect(hasLeakedTemplateSyntax({ prefix: "{", separator: "}{" })).toBe(true);
    expect(hasLeakedTemplateSyntax({ prefix: "B", separator: "" })).toBe(false);
    expect(hasLeakedTemplateSyntax({ prefix: "", separator: "-" })).toBe(false);
  });

  it("konečné číslo se složenými závorkami se nesmí vydat", () => {
    expect(documentNumberProblem("B{2026}{0003")).toMatch(/nerozvinutou masku/);
    expect(documentNumberProblem("  ")).toMatch(/prázdné/);
    expect(documentNumberProblem("B20260003")).toBeNull();
    expect(documentNumberProblem("FV-2026/7")).toBeNull();
    expect(malformedSequenceProblem({ name: "Řada", ...broken })).toMatch(/poškozený formát/);
    expect(malformedSequenceProblem({ name: "Řada", prefix: "B", separator: "" })).toBeNull();
  });

  it("nastavení řady přijme prázdný i textový oddělovač, odmítne závorky a číslice", () => {
    expect(sequenceFormatProblem({ prefix: "B", separator: "" })).toBeNull();
    expect(sequenceFormatProblem({ prefix: "FV", separator: "-" })).toBeNull();
    expect(sequenceFormatProblem({ prefix: "", separator: "-FV-" })).toBeNull();
    expect(sequenceFormatProblem({ prefix: "B{", separator: "" })).toMatch(/Prefix/);
    expect(sequenceFormatProblem({ prefix: "B", separator: "}{" })).toMatch(/Oddělovač/);
    expect(sequenceFormatProblem({ prefix: "B", separator: "9" })).toMatch(/číslice/);
  });

  it("opravená řada vydá B20260003 se stejným VS 20260003", () => {
    const fixed = { prefix: "B", separator: "", year: 2026, padding: 4 };
    const number = formatInvoiceNumber(fixed.prefix, 2026, 3, fixed.padding, fixed.separator);
    expect(number).toBe("B20260003");
    expect(extractVariableSymbol(number)).toBe("20260003");
    expect(extractVariableSymbol("B{2026}{0003")).toBe("20260003");
    expect(parseSeriesNumber(fixed, "B20260003")).toBe(3);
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
  const s = { prefix: "FV", year: 2026, padding: 4, separator: "-" };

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
    expect(previewNextNumber([], { ...scope, docType: "credit_note" }).number).toBe("D20260001");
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
