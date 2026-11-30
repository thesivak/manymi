import { NextResponse } from "next/server";
import { isImpersonating } from "@/lib/superadmin";
import { z } from "zod";
import { hasAccess } from "@/lib/access-db";
import { hasAcceptedCurrentLegalDocuments } from "@/lib/auth";
import { auth } from "@/lib/better-auth";
import { setOAuthCompanySelection } from "@/lib/oauth/company-selection";

// Výběr firmy v OAuth toku připojení AI asistenta (stránka /oauth/firma).
// Ukládá se k aktuální session, aktivní firmu v aplikaci nemění.

const Body = z.object({ companyId: z.string().min(1) });

export async function POST(req: Request) {
  if (await isImpersonating(req.headers)) {
    return NextResponse.json({ error: "Během impersonace tuto akci nelze provést za uživatele." }, { status: 403 });
  }
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  if (!(await hasAccess(session.user.email)) || !(await hasAcceptedCurrentLegalDocuments(session.user.id))) {
    return NextResponse.json({ error: "Účet zatím nemá přístup." }, { status: 403 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Chybí ID firmy." }, { status: 400 });
  const ok = await setOAuthCompanySelection({
    sessionId: session.session.id,
    userId: session.user.id,
    companyId: parsed.data.companyId,
  });
  if (!ok) return NextResponse.json({ error: "K této firmě nemáte přístup." }, { status: 403 });
  return NextResponse.json({ ok: true });
}
