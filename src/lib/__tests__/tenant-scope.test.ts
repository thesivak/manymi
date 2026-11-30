import path from "node:path";
import { describe, expect, it } from "vitest";
import { findTenantScopeViolations, scanTenantScope, tenantTables } from "../tenant-scope-check";

const ROOT = path.resolve(__dirname, "../../..");

describe("izolace firem (tenant scope)", () => {
  it("každý dotaz na firemní tabulku filtruje companyId, nebo má zdůvodněnou výjimku", () => {
    const violations = scanTenantScope(ROOT).map((v) => `${v.file}:${v.line} ${v.kind} ${v.table}`);
    // Přidejte do where `eq(tabulka.companyId, ctx.activeCompany.id)`; jen když dotaz
    // firmu záměrně nefiltruje (např. podle uživatele), označte ho `// tenant-scope: důvod`.
    expect(violations).toEqual([]);
  });

  const schema = `
    export const invoices = pgTable("invoices", { id: text("id"), companyId: text("company_id") });
    export const users = pgTable("users", { id: text("id") });
  `;
  const tables = tenantTables(schema);

  it("pozná firemní tabulky podle sloupce companyId", () => {
    expect([...tables]).toEqual(["invoices"]);
  });

  it("odhalí dotaz bez filtru firmy a uzná filtr, výjimku i update načteného řádku", () => {
    const src = `
      async function f(id: string, inv: { id: string }) {
        await db.select().from(invoices).where(eq(invoices.id, id));
        await db.select().from(invoices).where(and(eq(invoices.id, id), eq(invoices.companyId, c)));
        // tenant-scope: test výjimky
        await db.select().from(invoices).where(eq(invoices.id, id));
        await db.update(invoices).set({ a: 1 }).where(eq(invoices.id, inv.id));
        await db.update(invoices).set({ a: 1 }).where(eq(invoices.id, id));
        await db.delete(invoices).where(eq(invoices.id, id));
        await db.select().from(users).where(eq(users.id, id));
      }
    `;
    const found = findTenantScopeViolations("x.ts", src, tables).map((v) => `${v.line} ${v.kind}`);
    expect(found).toEqual(["3 select", "8 update", "9 delete"]);
  });
});
