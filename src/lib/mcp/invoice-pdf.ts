import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { invoices, type Company } from "@/db/schema";
import type { SalesDocType } from "@/lib/domain/money";
import {
  INVOICE_PDF_LINK_TTL_SECONDS,
  invoicePdfDownload,
  invoicePdfLinksEnabled,
  type InvoicePdfDownload,
} from "@/lib/invoice-pdf-link";
import { buildStoredInvoicePdf, safeInvoiceFileStem } from "@/lib/pdf/invoice-pdf-loader";
import { MAX_MCP_RESPONSE_BYTES, mcpToolResponseBytes } from "./body";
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
    "(id, number, docType, status, issueDate, duzp, total, currency, filename, sizeBytes) " +
    `a download: krátkodobý přístup ke stažení bez přihlášení, platný ${INVOICE_PDF_LINK_TTL_SECONDS / 60} minut (download.expiresAt) a jen pro tento doklad firmy. ` +
    "Programově: GET download.url s hlavičkami download.headers (Authorization: Bearer …), hotový příkaz je v download.curl " +
    "(např. pro přiložení PDF k e-mailu); pro člověka v prohlížeči download.browserUrl. Token se do URL nedává, aby neskončil v logech. " +
    "PDF je stejné jako stažené z aplikace nebo přiložené k e-mailu. " +
    "Zadejte právě jedno z id nebo number (u čísla sdíleného více typy dokladů přidejte docType). " +
    "Koncepty se vrací stejně jako v aplikaci, tj. s vodotiskem KONCEPT a status draft; stornované doklady s vodotiskem STORNOVÁNO a status cancelled — " +
    "pro archiv vystavených dokladů filtrujte podle status (issued). Celá odpověď smí mít nejvýše 4 MB, tj. PDF zhruba do 2,9 MB; " +
    "větší PDF se nevloží (pdfEmbedded: false) a stáhne se přes download (stažení je streamované, bez tohoto limitu).",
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
  const filename = `${safeInvoiceFileStem(inv.number, `doklad-${inv.id}`)}.pdf`;
  const download = invoicePdfLinksEnabled()
    ? invoicePdfDownload({ companyId: company.id, invoiceId: inv.id, filename })
    : null;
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
    download,
  };
  return new McpContentResult(
    invoicePdfContent({
      metadata,
      uri: `manymi://invoices/${encodeURIComponent(inv.id)}/${encodeURIComponent(filename)}`,
      pdfBase64: pdf.toString("base64"),
      label: `PDF dokladu ${inv.number}`,
    }),
  );
}

/**
 * Obsah odpovědi get_invoice_pdf: metadata + vložené PDF. Když by odpověď přesáhla rozpočet,
 * vrátí jen metadata s odkazem ke stažení (má-li ho), jinak srozumitelnou chybu.
 */
export function invoicePdfContent(params: {
  metadata: Record<string, unknown> & { download: InvoicePdfDownload | null };
  uri: string;
  pdfBase64: string;
  label: string;
  budget?: number;
}): McpContent[] {
  const budget = params.budget ?? MAX_MCP_RESPONSE_BYTES;
  const content: McpContent[] = [
    { type: "text", text: JSON.stringify({ ...params.metadata, pdfEmbedded: true }, null, 2) },
    { type: "resource", resource: { uri: params.uri, mimeType: "application/pdf", blob: params.pdfBase64 } },
  ];
  if (params.metadata.download && mcpToolResponseBytes(content) > budget) {
    const linkOnly: McpContent[] = [
      {
        type: "text",
        text: JSON.stringify(
          {
            ...params.metadata,
            pdfEmbedded: false,
            note: "PDF je pro vložení do odpovědi MCP příliš velké. Stáhněte ho přes download (GET download.url s download.headers, nebo download.curl).",
          },
          null,
          2,
        ),
      },
    ];
    assertWithinMcpResponseBudget(linkOnly, params.label, budget);
    return linkOnly;
  }
  assertWithinMcpResponseBudget(content, params.label, budget);
  return content;
}

/** Odmítne obsah, se kterým by odpověď /api/mcp přesáhla rozpočet (limit Vercelu 4,5 MB). */
export function assertWithinMcpResponseBudget(
  content: McpContent[],
  label: string,
  budget = MAX_MCP_RESPONSE_BYTES,
): void {
  const bytes = mcpToolResponseBytes(content);
  if (bytes > budget) {
    const mb = (n: number) => (n / 1_000_000).toLocaleString("cs-CZ", { maximumFractionDigits: 1 });
    throw new Error(
      `${label} je pro MCP příliš velké: odpověď by měla ${mb(bytes)} MB, nejvýše lze ${mb(budget)} MB. Stáhněte ho prosím z aplikace.`,
    );
  }
}
