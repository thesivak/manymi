import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { buildStoredInvoicePdf, safeInvoiceFileStem } from "@/lib/pdf/invoice-pdf-loader";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  const { id } = await context.params;
  const [inv] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.companyId, ctx.activeCompany.id)));
  if (!inv) {
    return NextResponse.json({ error: "Faktura nenalezena." }, { status: 404 });
  }

  const pdfBuffer = await buildStoredInvoicePdf(ctx.activeCompany.id, inv);

  const url = new URL(req.url);
  const download = url.searchParams.get("download") === "1";
  const safeName = safeInvoiceFileStem(inv.number);

  return new NextResponse(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="faktura-${safeName}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
}
