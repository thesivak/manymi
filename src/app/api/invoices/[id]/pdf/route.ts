import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { verifyInvoicePdfToken } from "@/lib/invoice-pdf-link";
import { buildStoredInvoicePdf, safeInvoiceFileStem } from "@/lib/pdf/invoice-pdf-loader";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const url = new URL(req.url);
  const token = url.searchParams.get("token");

  // Podepsaný odkaz (MCP get_invoice_pdf): firmu určuje výhradně token, cookie se nečte.
  let companyId: string;
  if (token !== null) {
    const verified = verifyInvoicePdfToken(token, id);
    if (!verified) {
      return NextResponse.json(
        { error: "Odkaz ke stažení PDF je neplatný nebo vypršel. Vyžádejte si nový přes get_invoice_pdf." },
        { status: 403, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } },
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
    return NextResponse.json({ error: "Faktura nenalezena." }, { status: 404 });
  }

  const pdfBuffer = await buildStoredInvoicePdf(companyId, inv);

  const download = url.searchParams.get("download") === "1";
  const safeName = safeInvoiceFileStem(inv.number);

  return new NextResponse(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="faktura-${safeName}.pdf"`,
      "Cache-Control": "no-store",
      ...(token !== null ? { "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" } : {}),
    },
  });
}
