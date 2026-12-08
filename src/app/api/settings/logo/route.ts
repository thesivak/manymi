import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { companies, companyLogos } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { companyLogoUrl, validateLogoBytes } from "@/lib/company-logo";
import { requireOwner } from "@/lib/permissions";

const OWNER_MESSAGE = "Logo firmy může měnit pouze vlastník.";

/** Obrázek loga. `?company=` umožní zobrazit logo kterékoli z firem uživatele (výchozí je aktivní). */
export async function GET(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const requested = new URL(req.url).searchParams.get("company") || ctx.activeCompany.id;
  const company = ctx.companies.find((c) => c.id === requested);
  if (!company) return NextResponse.json({ error: "Logo nenalezeno." }, { status: 404 });

  const [row] = await db
    .select({ mimeType: companyLogos.mimeType, contentBase64: companyLogos.contentBase64 })
    .from(companyLogos)
    .where(eq(companyLogos.companyId, company.id));
  if (!row) return NextResponse.json({ error: "Logo nenalezeno." }, { status: 404 });

  return new NextResponse(new Uint8Array(Buffer.from(row.contentBase64, "base64")), {
    status: 200,
    headers: {
      "Content-Type": row.mimeType,
      // URL nese verzi (`v`), takže soukromé dlouhé cachování je bezpečné.
      "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireOwner(ctx, OWNER_MESSAGE);
  if (forbidden) return forbidden;

  const formData = await req.formData().catch(() => null);
  const file = formData?.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Nebyl přiložen žádný soubor." }, { status: 400 });
  }
  const buf = Buffer.from(await file.arrayBuffer());
  const check = validateLogoBytes(buf);
  if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 });

  const companyId = ctx.activeCompany.id;
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx
      .insert(companyLogos)
      .values({
        companyId,
        mimeType: check.mimeType,
        sizeBytes: buf.length,
        contentBase64: buf.toString("base64"),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: companyLogos.companyId,
        set: {
          mimeType: check.mimeType,
          sizeBytes: buf.length,
          contentBase64: buf.toString("base64"),
          updatedAt: now,
        },
      });
    await tx
      .update(companies)
      .set({ logoUpdatedAt: now, updatedAt: now })
      .where(eq(companies.id, companyId));
  });

  return NextResponse.json(
    { logoUrl: companyLogoUrl({ id: companyId, logoUpdatedAt: now }) },
    { status: 201 },
  );
}

export async function DELETE() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireOwner(ctx, OWNER_MESSAGE);
  if (forbidden) return forbidden;

  const companyId = ctx.activeCompany.id;
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx.delete(companyLogos).where(eq(companyLogos.companyId, companyId));
    await tx
      .update(companies)
      .set({ logoUpdatedAt: null, updatedAt: now })
      .where(eq(companies.id, companyId));
  });

  return NextResponse.json({ logoUrl: null });
}
