import { and, count, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { db, ensureDatabaseReady, SCHEMA_VERSION } from "@/db";
import {
  adminAuditLog,
  apiKeys,
  authSessions,
  authUsers,
  companies,
  invoices,
  oauthClients,
  oauthConsents,
  waitlistEntries,
} from "@/db/schema";
import { getAllowedEmails, isRegistrationOpen } from "@/lib/access";
import { isGoogleSignInEnabled } from "@/lib/better-auth";
import { LEGAL_DOCUMENTS_VERSION } from "@/lib/legal/config";
import { getEmailProviderInfo } from "@/lib/mailer";
import { APP_URL, SITE_URL } from "@/lib/site-urls";
import pkg from "../../package.json";

// Data pro superadmin administraci (/admin). Jen agregace a přehled účtů — žádná
// fakturační data jednotlivých firem.

const DAY = 24 * 60 * 60 * 1000;
const since = (days: number) => new Date(Date.now() - days * DAY);

function monthStartIso(): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit" })
    .formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")?.value;
  const m = parts.find((p) => p.type === "month")?.value;
  return `${y}-${m}-01`;
}

async function activeUsers(days: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(distinct ${authSessions.userId})::int` })
    .from(authSessions)
    .where(and(gte(authSessions.updatedAt, since(days)), isNull(authSessions.impersonatedBy)));
  return row?.n ?? 0;
}

export async function getAdminOverview() {
  await ensureDatabaseReady();
  const monthStart = monthStartIso();

  const [
    [users],
    [usersNew7],
    [usersNew30],
    active1,
    active7,
    active30,
    [companiesCount],
    [invoicesCount],
    [issuedMonth],
    [aiConnections],
    [oauthClientCount],
    [apiKeysActive],
    [waitlistTotal],
    [waitlistWaiting],
    [waitlistInvited],
  ] = await Promise.all([
    db.select({ n: count() }).from(authUsers),
    db.select({ n: count() }).from(authUsers).where(gte(authUsers.createdAt, since(7))),
    db.select({ n: count() }).from(authUsers).where(gte(authUsers.createdAt, since(30))),
    activeUsers(1),
    activeUsers(7),
    activeUsers(30),
    db.select({ n: count() }).from(companies),
    // tenant-scope: globální počty pro superadmina, bez dat jednotlivých firem
    db.select({ n: count() }).from(invoices),
    // tenant-scope: globální součet pro superadmina, bez dat jednotlivých firem
    db
      .select({
        n: count(),
        czkMinor: sql<number>`coalesce(sum(round(${invoices.totalMinor}::numeric * ${invoices.exchangeRateMilli} / 1000)), 0)::bigint`,
      })
      .from(invoices)
      .where(and(eq(invoices.status, "issued"), eq(invoices.docType, "invoice"), gte(invoices.issueDate, monthStart))),
    db.select({ n: count() }).from(oauthConsents),
    db.select({ n: count() }).from(oauthClients),
    // tenant-scope: globální počty pro superadmina, bez dat jednotlivých firem
    db.select({ n: count() }).from(apiKeys).where(isNull(apiKeys.revokedAt)),
    db.select({ n: count() }).from(waitlistEntries),
    db.select({ n: count() }).from(waitlistEntries).where(isNull(waitlistEntries.invitedAt)),
    db.select({ n: count() }).from(waitlistEntries).where(sql`${waitlistEntries.invitedAt} is not null`),
  ]);

  const email = getEmailProviderInfo();
  const allowed = getAllowedEmails();

  return {
    app: {
      version: pkg.version,
      betterAuth: "1.7.23",
      node: process.version,
      schemaVersion: SCHEMA_VERSION,
      legalVersion: LEGAL_DOCUMENTS_VERSION,
      region: process.env.VERCEL_REGION ?? "lokálně",
      deployment: process.env.VERCEL_DEPLOYMENT_ID ?? process.env.VERCEL_URL ?? "lokálně",
      environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "",
      siteUrl: SITE_URL,
      appUrl: APP_URL,
      email: email.configured ? email.providerLabel : "nenastaveno",
      googleSignIn: isGoogleSignInEnabled(),
      registration: isRegistrationOpen() ? "otevřená všem" : `uzavřená (${allowed.length} e-mailů v ALLOWED_EMAILS + pozvaní)`,
    },
    stats: {
      users: users.n,
      usersNew7: usersNew7.n,
      usersNew30: usersNew30.n,
      active1,
      active7,
      active30,
      companies: companiesCount.n,
      invoices: invoicesCount.n,
      issuedThisMonth: issuedMonth.n,
      issuedThisMonthCzkMinor: Number(issuedMonth.czkMinor ?? 0),
      aiConnections: aiConnections.n,
      oauthClients: oauthClientCount.n,
      apiKeysActive: apiKeysActive.n,
      waitlistTotal: waitlistTotal.n,
      waitlistWaiting: waitlistWaiting.n,
      waitlistInvited: waitlistInvited.n,
    },
  };
}

export interface AdminUserRow {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
  lastActiveAt: string | null;
  companies: number;
  aiConnections: number;
  legalAccepted: boolean;
  banned: boolean;
}

export async function listAdminUsers(limit = 200): Promise<AdminUserRow[]> {
  await ensureDatabaseReady();
  const rows = await db
    .select({
      id: authUsers.id,
      name: authUsers.name,
      email: authUsers.email,
      emailVerified: authUsers.emailVerified,
      createdAt: authUsers.createdAt,
      banned: authUsers.banned,
      // Korelované poddotazy musí odkazovat na "auth_users"."id" plně kvalifikovaně.
      lastActiveAt: sql<Date | null>`(select max(s.updated_at) from auth_sessions s where s.user_id = "auth_users"."id" and s.impersonated_by is null)`,
      companies: sql<number>`(select count(*)::int from company_memberships m where m.clerk_user_id = "auth_users"."id")`,
      aiConnections: sql<number>`(select count(*)::int from oauth_consents c where c.user_id = "auth_users"."id")`,
      legalAccepted: sql<boolean>`exists(select 1 from legal_acceptances l where l.user_id = "auth_users"."id" and l.documents_version = ${LEGAL_DOCUMENTS_VERSION})`,
    })
    .from(authUsers)
    .orderBy(desc(authUsers.createdAt))
    .limit(limit);

  return rows.map((r) => ({
    ...r,
    createdAt: new Date(r.createdAt).toISOString(),
    lastActiveAt: r.lastActiveAt ? new Date(r.lastActiveAt).toISOString() : null,
    banned: Boolean(r.banned),
  }));
}

export async function listAdminAudit(limit = 30) {
  await ensureDatabaseReady();
  return db.select().from(adminAuditLog).orderBy(desc(adminAuditLog.createdAt)).limit(limit);
}
