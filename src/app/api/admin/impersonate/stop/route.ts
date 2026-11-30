import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { authUsers } from "@/db/schema";
import { AUTH_COOKIE_PREFIX } from "@/lib/auth-constants";
import { auth } from "@/lib/better-auth";
import { getImpersonation, isImpersonating, recordAdminAction } from "@/lib/superadmin";

export async function POST(req: Request) {
  const imp = await getImpersonation(req.headers);
  if (!imp) {
    // Impersonace vypršela, ale zůstala cookie s původní session: uklidit ji, jinak by
    // middleware dál držel režim jen pro čtení. Vypršelou impersonační session zrušíme.
    const impersonatedLeft = await isImpersonating(req.headers);
    if (impersonatedLeft) {
      // Better Auth chybu mazání session v DB jen zaloguje; proto ověříme, že session opravdu zmizela.
      const revoked = await auth.api
        .signOut({ headers: req.headers })
        .then(async () => !(await isImpersonating(req.headers)))
        .catch(() => false);
      if (!revoked) {
        return NextResponse.json({ error: "Impersonaci se nepodařilo ukončit." }, { status: 500 });
      }
    }
    // Vlastní (novou) session superadmina necháme; session cookie mažeme jen tehdy, když patřila
    // vypršelé impersonaci nebo už žádná platná session není.
    const hasOwnSession = !impersonatedLeft && Boolean(await auth.api.getSession({ headers: req.headers, query: { disableRefresh: true } }).catch(() => null));
    const res = NextResponse.json({ ok: true, cleared: true });
    const stale = new Set([`${AUTH_COOKIE_PREFIX}.admin_session`]);
    if (!hasOwnSession) {
      stale.add(`${AUTH_COOKIE_PREFIX}.session_token`);
      stale.add(`${AUTH_COOKIE_PREFIX}.dont_remember`);
    }
    for (const name of (req.headers.get("cookie") ?? "").split(";").map((c) => c.trim().split("=")[0])) {
      if ([...stale].some((suffix) => name.endsWith(suffix))) {
        res.cookies.set(name, "", { path: "/", maxAge: 0, secure: name.startsWith("__Secure-"), httpOnly: true, sameSite: "lax" });
      }
    }
    return res;
  }
  const res = await auth.api.stopImpersonating({ headers: req.headers, asResponse: true });
  if (res.ok) {
    const [admin] = await db.select({ email: authUsers.email }).from(authUsers).where(eq(authUsers.id, imp.adminUserId));
    await recordAdminAction({
      adminUserId: imp.adminUserId,
      adminEmail: admin?.email ?? "",
      action: "impersonate_stop",
      targetUserId: imp.targetUserId,
      targetEmail: imp.targetEmail,
      headers: req.headers,
    });
  }
  return res;
}
