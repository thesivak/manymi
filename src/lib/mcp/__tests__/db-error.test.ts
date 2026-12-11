import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentDomainError } from "@/lib/domain/documents";
import { reportDatabaseError } from "../db-error";

const pgError = (message: string, fields: Record<string, unknown>) => Object.assign(new Error(message), fields);

describe("chyby databáze v MCP", () => {
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("42703: srozumitelná hláška s ID a příčina v logu, bez SQL a parametrů", () => {
    const cause = pgError('column "pattern" does not exist', {
      code: "42703", routine: "errorMissingColumn", query: "select TAJNE_SQL", parameters: ["TAJNY_PARAMETR"],
    });
    const text = reportDatabaseError("create_received_invoice", new DrizzleQueryError("select TAJNE_SQL", ["TAJNY_PARAMETR"], cause));
    const errorId = /^Databázové schéma neodpovídá aplikaci .*Kontaktujte správce Manymi\. \(ID chyby: ([0-9a-f]{8})\)$/.exec(text ?? "")?.[1];
    expect(errorId).toBeDefined();
    expect(logged).toHaveBeenCalledWith("MCP tool database error", expect.objectContaining({
      errorId, code: "42703", message: 'column "pattern" does not exist', routine: "errorMissingColumn",
    }));
    expect(JSON.stringify(logged.mock.calls) + text).not.toMatch(/TAJN/);
  });

  it("hodnota z požadavku v chybě dat se do logu nedostane", () => {
    reportDatabaseError("x", pgError('invalid input syntax for type integer: "TAJ"NE"', { code: "22P02", detail: "TAJNE" }));
    expect(logged.mock.calls[0][1]).toMatchObject({ code: "22P02", message: 'invalid input syntax for type integer: "…"' });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("TAJ");
  });

  it("chyba spojení neprozradí klientovi adresu databáze", () => {
    const text = reportDatabaseError("x", pgError("connect ECONNREFUSED 10.0.0.1:6543", { code: "ECONNREFUSED" }));
    expect(text).toMatch(/^Chyba při vykonání MCP nástroje\. \(ID chyby:/);
  });

  it("doménové chyby nechá být", () => {
    expect(reportDatabaseError("x", new DocumentDomainError("Období je uzavřeno.", 409))).toBeNull();
    expect(logged).not.toHaveBeenCalled();
  });
});
