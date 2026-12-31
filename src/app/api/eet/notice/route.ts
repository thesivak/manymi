import { NextResponse } from "next/server";
import { db } from "@/db";
import { userPreferences } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";

/** Skryje upozornění na EET v Přehledu natrvalo pro přihlášeného uživatele (i účetní, jde o osobní volbu). */
export async function DELETE() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  if (ctx.impersonating) return NextResponse.json({ error: "Během impersonace nelze nic měnit." }, { status: 403 });
  const now = new Date().toISOString();
  await db
    .insert(userPreferences)
    .values({ userId: ctx.userId, activeCompanyId: ctx.activeCompany.id, eetNoticeDismissedAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: userPreferences.userId,
      set: { eetNoticeDismissedAt: now, updatedAt: now },
    });
  return NextResponse.json({ ok: true });
}
