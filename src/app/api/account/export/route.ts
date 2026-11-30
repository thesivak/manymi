import { NextResponse } from "next/server";
import { buildCompanyExportZip } from "@/lib/account";
import { getAuthContext } from "@/lib/auth";
import { isImpersonating } from "@/lib/superadmin";

export async function GET(req: Request) {
  // Kompletní export osobních údajů stahuje jen uživatel sám, ne superadmin při impersonaci.
  if (await isImpersonating(req.headers)) {
    return NextResponse.json({ error: "Během impersonace export dat stáhnout nelze." }, { status: 403 });
  }
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  if (ctx.role !== "owner") {
    return NextResponse.json(
      { error: "Kompletní export dat může stáhnout jen vlastník firmy." },
      { status: 403 },
    );
  }

  const zip = await buildCompanyExportZip(ctx.activeCompany.id);
  const slug = (ctx.activeCompany.ico || ctx.activeCompany.id.slice(0, 8)).replace(/[^\w-]/g, "");
  const date = new Date().toISOString().slice(0, 10);
  return new NextResponse(Buffer.from(zip), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="manymi-export-${slug}-${date}.zip"`,
      "Cache-Control": "private, no-store",
    },
  });
}
