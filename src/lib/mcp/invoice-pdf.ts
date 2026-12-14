import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { invoices, type Company } from "@/db/schema";
import type { SalesDocType } from "@/lib/domain/money";
import { buildStoredInvoicePdf, safeInvoiceFileStem } from "@/lib/pdf/invoice-pdf-loader";
import { MAX_MCP_PDF_BYTES } from "./body";
import type { McpToolDef } from "./server";

/** Obsah výsledku MCP nástroje: text, nebo vložený binární zdroj (MCP embedded resource). */
export type McpContent =
  | { type: "text"; text: string }
  | { type: "resource"; text?: never; resource: { uri: string; mimeType: string; blob: string } };

/** Výsledek nástroje, který místo jednoho JSON textu vrací vlastní obsah (např. PDF). */
export class McpContentResult {
  constructor(readonly content: McpContent[]) {}
}

const PDF_DOC_TYPES = [
  "invoice",
  "proforma",
  "tax_document",
  "credit_note",
  "debit_note",
  "quote",
  "sales_receipt",
] as const satisfies readonly SalesDocType[];

export const INVOICE_PDF_TOOL: McpToolDef = {
  name: "get_invoice_pdf",
  description:
    "Vrátí PDF vydaného dokladu firmy (faktura, zálohová faktura, daňový doklad k přijaté platbě, dobropis, vrubopis, nabídka, prodejka) " +
    "jako vložený zdroj (type resource, mimeType application/pdf, blob = PDF v base64) a metadata v JSON " +
    "(id, number, docType, status, issueDate, duzp, total, currency, filename, sizeBytes). " +
    "PDF je stejné jako stažené z aplikace nebo přiložené k e-mailu. " +
    "Zadejte právě jedno z id nebo number (u čísla sdíleného více typy dokladů přidejte docType). " +
    "Koncepty se vrací stejně jako v aplikaci, tj. s vodotiskem KONCEPT a status draft; stornované doklady s vodotiskem STORNOVÁNO a status cancelled — " +
    "pro archiv vystavených dokladů filtrujte podle status (issued). Nejvyšší velikost PDF je 3 MB.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "ID dokladu (z list_invoices / get_invoice)." },
      number: { type: "string", description: "Číslo dokladu (např. 2026-0017)." },
      docType: {
        type: "string",
        enum: [...PDF_DOC_TYPES],
        description: "Volitelný typ dokladu pro jednoznačné vyhledání podle čísla.",
      },
    },
    additionalProperties: false,
  },
};

function optionalText(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new Error(`Argument ${key} musí být text.`);
  const trimmed = v.trim();
  if (!trimmed) throw new Error(`Argument ${key} nesmí být prázdný.`);
  return trimmed;
}

export async function getInvoicePdf(
  company: Pick<Company, "id">,
  args: Record<string, unknown>,
): Promise<McpContentResult> {
  const allowed = new Set(["id", "number", "docType"]);
  const unknown = Object.keys(args).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`Neznámý argument: ${unknown.join(", ")}. Povolené: id, number, docType.`);
  }
  const id = optionalText(args, "id");
  const number = optionalText(args, "number");
  if ((id ? 1 : 0) + (number ? 1 : 0) !== 1) {
    throw new Error("Zadejte právě jedno z id nebo number.");
  }
  let docType: SalesDocType | undefined;
  if (args.docType !== undefined) {
    if (typeof args.docType !== "string" || !(PDF_DOC_TYPES as readonly string[]).includes(args.docType)) {
      throw new Error(`Neplatný docType. Povolené: ${PDF_DOC_TYPES.join(", ")}.`);
    }
    docType = args.docType as SalesDocType;
  }

  const matches = await db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, company.id),
        id ? eq(invoices.id, id) : eq(invoices.number, number!),
        ...(docType ? [eq(invoices.docType, docType)] : []),
      ),
    );
  // Doklad jiné firmy hlásíme stejně jako neexistující (bez prozrazení, že existuje).
  if (matches.length === 0) throw new Error("Doklad nebyl nalezen.");
  if (matches.length > 1) {
    throw new Error(
      `Číslo ${number} odpovídá více dokladům (${matches.map((m) => m.docType).join(", ")}). Zadejte id nebo docType.`,
    );
  }
  const inv = matches[0]!;

  const pdf = await buildStoredInvoicePdf(company.id, inv);
  if (pdf.byteLength > MAX_MCP_PDF_BYTES) {
    throw new Error(
      `PDF dokladu ${inv.number} má ${(pdf.byteLength / 1024 / 1024).toFixed(1)} MB, přes MCP lze vrátit nejvýše ${MAX_MCP_PDF_BYTES / 1024 / 1024} MB. Stáhněte ho prosím z aplikace.`,
    );
  }

  const filename = `${safeInvoiceFileStem(inv.number, `doklad-${inv.id}`)}.pdf`;
  const metadata = {
    id: inv.id,
    number: inv.number,
    docType: inv.docType,
    status: inv.status,
    issueDate: inv.issueDate,
    duzp: inv.duzp,
    total: inv.totalMinor / 100,
    currency: inv.currency,
    filename,
    mimeType: "application/pdf",
    sizeBytes: pdf.byteLength,
  };
  return new McpContentResult([
    { type: "text", text: JSON.stringify(metadata, null, 2) },
    {
      type: "resource",
      resource: {
        uri: `manymi://invoices/${encodeURIComponent(inv.id)}/${encodeURIComponent(filename)}`,
        mimeType: "application/pdf",
        blob: pdf.toString("base64"),
      },
    },
  ]);
}
