import { eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { adminAuditLog, authUsers } from "@/db/schema";
import { getRequestSession, loadSessionNoImpersonationRefresh } from "@/lib/auth";
import { auth } from "@/lib/better-auth";
import { isExpiredImpersonation, isSuperadminEmail } from "@/lib/superadmin-config";

export { isSuperadminEmail } from "@/lib/superadmin-config";

type SessionWithAdmin = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>> & {
  session: { impersonatedBy?: string | null };
};

async function currentSession(h?: Headers): Promise<SessionWithAdmin | null> {
  // Bez explicitních hlaviček sdílíme session požadavku (žádný další dotaz do DB).
  const session = h ? await loadSessionNoImpersonationRefresh(h) : await getRequestSession();
  return session as SessionWithAdmin | null;
}

/** Skutečně přihlášený superadmin (ne během impersonace). */
export async function getRealSuperadmin(h?: Headers) {
  const session = await currentSession(h);
  if (!session || session.session.impersonatedBy) return null;
  if (!isSuperadminEmail(session.user.email) || !session.user.emailVerified) return null;
  if ((session.user as { role?: string | null }).role !== "admin") {
    await ensureSuperadminRole(session.user.id, session.user.email);
  }
  return session;
}

/** Probíhající impersonace: koho superadmin převzal. */
export async function getImpersonation(h?: Headers) {
  const session = await currentSession(h);
  const adminId = session?.session.impersonatedBy;
  if (!session || !adminId) return null;
  if (isExpiredImpersonation(session.session as { impersonatedBy?: string | null; createdAt?: Date })) return null;
  return { adminUserId: adminId, targetUserId: session.user.id, targetEmail: session.user.email };
}

/** Platí i pro vypršelou impersonaci — ochrany se nesmí vypnout po 30 minutách. */
export async function isImpersonating(h?: Headers): Promise<boolean> {
  const session = await currentSession(h);
  return Boolean(session?.session.impersonatedBy);
}

/** Plugin admin rozpozná superadmina podle role „admin“; zajistíme ji (jen pro superadmina). */
export async function ensureSuperadminRole(userId: string, email: string) {
  if (!isSuperadminEmail(email)) return; // volá se jen pro ověřenou session (getRealSuperadmin)
  await ensureDatabaseReady();
  await db.update(authUsers).set({ role: "admin" }).where(eq(authUsers.id, userId));
}

export async function recordAdminAction(entry: {
  adminUserId: string;
  adminEmail: string;
  action: "impersonate_start" | "impersonate_stop";
  targetUserId?: string | null;
  targetEmail?: string | null;
  reason?: string | null;
  headers?: Headers;
}) {
  await ensureDatabaseReady();
  const ip =
    entry.headers?.get("x-vercel-forwarded-for") ??
    entry.headers?.get("x-real-ip") ??
    entry.headers?.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null;
  await db.insert(adminAuditLog).values({
    id: crypto.randomUUID(),
    adminUserId: entry.adminUserId,
    adminEmail: entry.adminEmail,
    action: entry.action,
    targetUserId: entry.targetUserId ?? null,
    targetEmail: entry.targetEmail ?? null,
    reason: entry.reason?.slice(0, 500) ?? null,
    ipAddress: ip,
    createdAt: new Date(),
  });
}
