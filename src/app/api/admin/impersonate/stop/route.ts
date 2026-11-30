import { NextResponse } from "next/server";
import { auth } from "@/lib/better-auth";
import { getImpersonation, recordAdminAction } from "@/lib/superadmin";
import { db } from "@/db";
import { authUsers } from "@/db/schema";
import { eq } from "drizzle-orm";

export async function POST(req: Request) {
  const imp = await getImpersonation(req.headers);
  if (!imp) return NextResponse.json({ error: "Žádná impersonace neprobíhá." }, { status: 400 });
  const [admin] = await db.select({ email: authUsers.email }).from(authUsers).where(eq(authUsers.id, imp.adminUserId));
  await recordAdminAction({
    adminUserId: imp.adminUserId,
    adminEmail: admin?.email ?? "",
    action: "impersonate_stop",
    targetUserId: imp.targetUserId,
    targetEmail: imp.targetEmail,
    headers: req.headers,
  });
  return auth.api.stopImpersonating({ headers: req.headers, asResponse: true });
}
