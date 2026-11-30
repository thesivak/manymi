import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { authUsers } from "@/db/schema";
import { auth } from "@/lib/better-auth";
import { ensureSuperadminRole, getRealSuperadmin, isSuperadminEmail, recordAdminAction } from "@/lib/superadmin";

// Superadmin se přihlásí jako jiný uživatel (podpora). Session platí 30 minut,
// každé převzetí se zapisuje do admin_audit_log.

const Body = z.object({ userId: z.string().min(1), reason: z.string().trim().max(500).optional() });

export async function POST(req: Request) {
  const admin = await getRealSuperadmin(req.headers);
  if (!admin) return NextResponse.json({ error: "Přístup jen pro superadmina." }, { status: 403 });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Chybí uživatel." }, { status: 400 });

  const [target] = await db
    .select({ id: authUsers.id, email: authUsers.email })
    .from(authUsers)
    .where(eq(authUsers.id, parsed.data.userId));
  if (!target) return NextResponse.json({ error: "Uživatel nenalezen." }, { status: 404 });
  if (target.id === admin.user.id || isSuperadminEmail(target.email)) {
    return NextResponse.json({ error: "Sám sebe impersonovat nelze." }, { status: 400 });
  }

  await ensureSuperadminRole(admin.user.id, admin.user.email);
  const res = await auth.api.impersonateUser({ body: { userId: target.id }, headers: req.headers, asResponse: true });
  // Audit jen skutečně zahájené impersonace (HTTP cesta pluginu je vypnutá, jiná cesta není).
  if (res.ok) {
    await recordAdminAction({
      adminUserId: admin.user.id,
      adminEmail: admin.user.email,
      action: "impersonate_start",
      targetUserId: target.id,
      targetEmail: target.email,
      reason: parsed.data.reason,
      headers: req.headers,
    });
  }
  return res;
}
