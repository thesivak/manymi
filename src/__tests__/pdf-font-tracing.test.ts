import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";

const ROOT = path.resolve(__dirname, "../..");
const APP = path.join(ROOT, "src/app");

/**
 * Funkce, přes které route vyrábí PDF (generátor čte TTF fonty z disku za běhu): přímo,
 * sdíleným loaderem, pravidelnou fakturou s e-mailem, nebo MCP nástrojem get_invoice_pdf.
 */
const PDF_ENTRY = /\b(generateInvoicePdfBuffer|buildStoredInvoicePdf|generateInvoiceFromRecurring|handleMcpJsonRpc)\b/;

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return name === "route.ts" ? [full] : [];
  });
}

/** `src/app/api/invoices/[id]/pdf/route.ts` → `/api/invoices/[id]/pdf` (route groups se vynechají). */
function routePath(file: string): string {
  const rel = path.relative(APP, path.dirname(file)).split(path.sep);
  return `/${rel.filter((seg) => !/^\(.*\)$/.test(seg)).join("/")}`;
}

describe("fonty PDF v trasovaném artefaktu (outputFileTracingIncludes)", () => {
  it("každá route, která generuje PDF, dostane src/assets/fonts", () => {
    const includes = nextConfig.outputFileTracingIncludes ?? {};
    const pdfRoutes = routeFiles(APP)
      .filter((file) => PDF_ENTRY.test(readFileSync(file, "utf8")))
      .map(routePath);
    expect(pdfRoutes).toEqual(expect.arrayContaining(["/api/mcp", "/api/invoices/[id]/actions", "/api/invoices/[id]/pdf"]));
    for (const route of pdfRoutes) {
      expect(includes[route], route).toEqual(["./src/assets/fonts/**/*"]);
    }
  });
});
