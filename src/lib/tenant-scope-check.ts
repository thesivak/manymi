import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * Statická kontrola izolace firem (tenantů): každý dotaz na tabulku se sloupcem `company_id`
 * (select … from, update, delete) musí mít ve `where` podmínku na `companyId`. Výjimku
 * (např. dotaz podle uživatele, nebo záznam už ověřený přes nadřízený doklad) je nutné
 * výslovně označit komentářem `tenant-scope: <důvod>` na řádku dotazu nebo těsně nad ním.
 */
export interface TenantScopeViolation {
  file: string;
  line: number;
  table: string;
  kind: "select" | "update" | "delete";
}

/** `eq(invoices.id, inv.id)`: id z již načteného řádku, ne syrová hodnota z požadavku. */
const ROW_ID_WHERE = /^(and\()?eq\(\w+\.id,\w+\.id\)/;

export function tenantTables(schemaSource: string): Set<string> {
  const sf = ts.createSourceFile("schema.ts", schemaSource, ts.ScriptTarget.Latest, true);
  const tables = new Set<string>();
  sf.forEachChild((node) => {
    if (!ts.isVariableStatement(node)) return;
    for (const decl of node.declarationList.declarations) {
      const init = decl.initializer;
      if (!init || !ts.isCallExpression(init) || init.expression.getText(sf) !== "pgTable") continue;
      const columns = init.arguments[1];
      if (columns && /\bcompanyId\s*:/.test(columns.getText(sf)) && ts.isIdentifier(decl.name)) {
        tables.add(decl.name.text);
      }
    }
  });
  return tables;
}

/** Nejvyšší výraz řetězu volání (`db.select().from(x).where(...).orderBy(...)`). */
function chainTop(node: ts.Node): ts.Node {
  let current = node;
  while (
    current.parent &&
    ((ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current) ||
      (ts.isCallExpression(current.parent) && current.parent.expression === current))
  ) {
    current = current.parent;
  }
  return current;
}

function whereTexts(top: ts.Node, sf: ts.SourceFile): string[] {
  const texts: string[] = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "where"
    ) {
      texts.push(n.arguments.map((a) => a.getText(sf)).join(","));
    }
    if (ts.isCallExpression(n) || ts.isPropertyAccessExpression(n)) n.forEachChild(visit);
  };
  visit(top);
  return texts;
}

function hasWaiver(sf: ts.SourceFile, node: ts.Node): boolean {
  // Komentář `tenant-scope:` na řádku, kde dotaz začíná, nebo v komentářích těsně nad ním.
  const lines = sf.text.split("\n");
  const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
  if (/tenant-scope:/.test(lines[line] ?? "")) return true;
  for (let i = line - 1; i >= 0; i--) {
    const text = (lines[i] ?? "").trim();
    if (!/^(\/\/|\/\*|\*)/.test(text)) break;
    if (/tenant-scope:/.test(text)) return true;
  }
  return false;
}

export function findTenantScopeViolations(
  file: string,
  source: string,
  tables: Set<string>,
): TenantScopeViolation[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const out: TenantScopeViolation[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.arguments.length >= 1 &&
      ts.isIdentifier(node.arguments[0]) &&
      tables.has(node.arguments[0].text)
    ) {
      const method = node.expression.name.text;
      const kind =
        method === "from" ? "select" : method === "update" ? "update" : method === "delete" ? "delete" : null;
      if (kind) {
        const top = chainTop(node);
        const wheres = whereTexts(top, sf);
        const scoped =
          wheres.some((w) => /\bcompanyId\b|\bbyCompany\(/.test(w)) ||
          // Změna řádku, který handler už načetl (a tím ověřil) pod firmou: eq(t.id, radek.id).
          (kind !== "select" && wheres.some((w) => ROW_ID_WHERE.test(w.replace(/\s+/g, ""))));
        if (!scoped && !hasWaiver(sf, node)) {
          out.push({
            file,
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            table: node.arguments[0].text,
            kind,
          });
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return out;
}

export function scanTenantScope(rootDir: string): TenantScopeViolation[] {
  const tables = tenantTables(fs.readFileSync(path.join(rootDir, "src/db/schema.ts"), "utf8"));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "__tests__" && entry.name !== "node_modules") walk(full);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        files.push(full);
      }
    }
  };
  walk(path.join(rootDir, "src"));
  return files.flatMap((f) =>
    findTenantScopeViolations(path.relative(rootDir, f), fs.readFileSync(f, "utf8"), tables),
  );
}
