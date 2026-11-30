import { NextResponse } from "next/server";
import { isImpersonating } from "@/lib/superadmin";
import { getSessionUser, hasAcceptedCurrentLegalDocuments } from "@/lib/auth";
import { recordLegalAcceptance } from "@/lib/better-auth";
import { LEGAL_DOCUMENTS_VERSION } from "@/lib/legal/config";

export async function POST(req: Request) {
  if (await isImpersonating(req.headers)) {
    return NextResponse.json({ error: "Během impersonace tuto akci nelze provést za uživatele." }, { status: 403 });
  }
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as { version?: string };
  if (body.version !== LEGAL_DOCUMENTS_VERSION) {
    return NextResponse.json(
      { error: "Dokumenty se mezitím změnily. Obnovte prosím stránku." },
      { status: 409 },
    );
  }

  if (!(await hasAcceptedCurrentLegalDocuments(user.id))) {
    await recordLegalAcceptance({
      userId: user.id,
      email: user.email,
      method: "prompt",
      headers: req.headers,
    });
  }
  return NextResponse.json({ ok: true });
}
