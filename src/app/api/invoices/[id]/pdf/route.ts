import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { invoicePdfTokenFromAuthorization, verifyInvoicePdfToken } from "@/lib/invoice-pdf-link";
import { buildStoredInvoicePdf, safeInvoiceFileStem } from "@/lib/pdf/invoice-pdf-loader";
import { streamBuffer } from "@/lib/pdf/stream-buffer";

const TOKEN_RESPONSE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
};

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const url = new URL(req.url);

  // Token v URL nepřijímáme: query string i cesta končí v provozních logách platformy.
  if (url.searchParams.has("token")) {
    return NextResponse.json(
      {
        error:
          "Token se v URL nepřijímá. Pošlete ho v hlavičce Authorization: Bearer <token> (viz download.headers z get_invoice_pdf).",
      },
      { status: 400, headers: TOKEN_RESPONSE_HEADERS },
    );
  }

  // Podepsaný přístup (MCP get_invoice_pdf): firmu určuje výhradně token, cookie se nečte.
  const token = invoicePdfTokenFromAuthorization(req.headers.get("authorization"));
  let companyId: string;
  if (token !== null) {
    const verified = verifyInvoicePdfToken(token, id);
    if (!verified) {
      return NextResponse.json(
        { error: "Odkaz ke stažení PDF je neplatný nebo vypršel. Vyžádejte si nový přes get_invoice_pdf." },
        { status: 403, headers: TOKEN_RESPONSE_HEADERS },
      );
    }
    companyId = verified.companyId;
  } else {
    const ctx = await getAuthContext();
    if (!ctx) {
      return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
    }
    companyId = ctx.activeCompany.id;
  }

  const [inv] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
  if (!inv) {
    return NextResponse.json(
      { error: "Faktura nenalezena." },
      { status: 404, headers: token !== null ? TOKEN_RESPONSE_HEADERS : undefined },
    );
  }

  const pdfBuffer = await buildStoredInvoicePdf(companyId, inv);

  const download = url.searchParams.get("download") === "1";
  const safeName = safeInvoiceFileStem(inv.number);

  // Streamovaná odpověď: nevztahuje se na ni limit 4,5 MB nestreamovaných odpovědí Vercelu.
  return new NextResponse(streamBuffer(new Uint8Array(pdfBuffer)), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="faktura-${safeName}.pdf"`,
      "Cache-Control": "no-store",
      ...(token !== null ? TOKEN_RESPONSE_HEADERS : {}),
    },
  });
}
