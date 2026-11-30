import { and, desc, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { companies, oauthAccessTokens, oauthClients, oauthConsents, oauthRefreshTokens } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";

// Připojení AI asistenti (OAuth souhlasy) přihlášeného uživatele. Každý souhlas
// patří jedné firmě (reference_id). Odpojení platí okamžitě: MCP endpoint ověřuje
// existenci souhlasu u každého požadavku a obnovovací tokeny se zneplatní.

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const rows = await db
    .select({
      id: oauthConsents.id,
      clientName: oauthClients.name,
      clientUri: oauthClients.uri,
      companyName: companies.name,
      scopes: oauthConsents.scopes,
      createdAt: oauthConsents.createdAt,
    })
    .from(oauthConsents)
    .innerJoin(oauthClients, eq(oauthConsents.clientId, oauthClients.clientId))
    .leftJoin(companies, eq(oauthConsents.referenceId, companies.id))
    .where(eq(oauthConsents.userId, ctx.userId))
    .orderBy(desc(oauthConsents.createdAt));

  return NextResponse.json({
    data: rows.map((r) => ({
      ...r,
      clientName: r.clientName?.trim() || "Neznámá aplikace",
      canWrite: r.scopes.includes("manymi:write"),
    })),
  });
}

export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chybí ID připojení." }, { status: 400 });

  const [consent] = await db
    .select()
    .from(oauthConsents)
    .where(and(eq(oauthConsents.id, id), eq(oauthConsents.userId, ctx.userId)));
  if (!consent) return NextResponse.json({ error: "Připojení nenalezeno." }, { status: 404 });

  await db.transaction(async (tx) => {
    const tokenFilter = [
      eq(oauthRefreshTokens.clientId, consent.clientId),
      eq(oauthRefreshTokens.userId, ctx.userId),
      isNull(oauthRefreshTokens.revoked),
    ];
    await tx
      .update(oauthRefreshTokens)
      .set({ revoked: new Date() })
      .where(
        and(
          ...tokenFilter,
          consent.referenceId ? eq(oauthRefreshTokens.referenceId, consent.referenceId) : isNull(oauthRefreshTokens.referenceId),
        ),
      );
    await tx
      .update(oauthAccessTokens)
      .set({ revoked: new Date() })
      .where(
        and(
          eq(oauthAccessTokens.clientId, consent.clientId),
          eq(oauthAccessTokens.userId, ctx.userId),
          isNull(oauthAccessTokens.revoked),
        ),
      );
    // Všechny souhlasy stejné trojice klient–uživatel–firma (i případné duplicity ze souběhu).
    await tx
      .delete(oauthConsents)
      .where(
        and(
          eq(oauthConsents.clientId, consent.clientId),
          eq(oauthConsents.userId, ctx.userId),
          consent.referenceId ? eq(oauthConsents.referenceId, consent.referenceId) : isNull(oauthConsents.referenceId),
        ),
      );
  });

  return NextResponse.json({ ok: true });
}
