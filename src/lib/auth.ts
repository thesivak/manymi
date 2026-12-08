import crypto from "node:crypto";
import { isExpiredImpersonation } from "./superadmin-config";
import { cache } from "react";
import { headers } from "next/headers";
import { eq, and, asc, sql } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  companies,
  companyInvitations,
  companyMemberships,
  legalAcceptances,
  numberSequences,
  userPreferences,
  type Company,
} from "@/db/schema";
import { auth, SESSION_LIFETIME } from "./better-auth";
import { hasAccess } from "./access-db";
import { LEGAL_DOCUMENTS_VERSION } from "./legal/config";
import { isInvitationExpired, isKnownRole } from "./permissions";

export interface AuthContext {
  userId: string;
  userEmail: string;
  userName: string;
  activeCompany: Company;
  companies: Company[];
  role: string;
  /** Impersonace superadmina: nic se nezapisuje (pozvánky, výchozí firma, preference, export). */
  impersonating: boolean;
}

const INVITE_CHECK_TTL_MS = 60 * 1000; // 1 min throttle for pending-invite scan

const globalAuthCache = globalThis as unknown as {
  __manymiInviteChecks?: Map<string, number>;
};

function getInviteCheckCache(): Map<string, number> {
  if (!globalAuthCache.__manymiInviteChecks) {
    globalAuthCache.__manymiInviteChecks = new Map();
  }
  return globalAuthCache.__manymiInviteChecks;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  image: string | null;
  /** Session vznikla impersonací superadmina (jen pro čtení, bez vedlejších zápisů). */
  impersonating: boolean;
}

function parseCookieHeaderValue(cookieHeader: string, targetName: string): string | null {
  let index = 0;
  while (index < cookieHeader.length) {
    const eqIdx = cookieHeader.indexOf("=", index);
    if (eqIdx === -1) break;
    let endIdx = cookieHeader.indexOf(";", index);
    if (endIdx === -1) endIdx = cookieHeader.length;
    else if (endIdx < eqIdx) {
      index = cookieHeader.lastIndexOf(";", eqIdx - 1) + 1;
      continue;
    }
    const key = cookieHeader.slice(index, eqIdx).trim();
    if (key === targetName) {
      let val = cookieHeader.slice(eqIdx + 1, endIdx).trim();
      if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
        val = val.slice(1, -1);
      }
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
    index = endIdx + 1;
  }
  return null;
}

/**
 * Čistě čtecí ověření Better Auth session bez jakýchkoli zápisů do DB
 * (neprodlužuje platnost ani nemaže expirovanou session).
 */
async function loadSessionReadOnly(h: Headers) {
  const cookieHeader = h.get("cookie");
  if (!cookieHeader) return null;
  const authCtx = await auth.$context;
  const raw = parseCookieHeaderValue(cookieHeader, authCtx.authCookies.sessionToken.name);
  if (!raw) return null;
  const dotIdx = raw.lastIndexOf(".");
  if (dotIdx < 1) return null;
  const token = raw.slice(0, dotIdx);
  const signature = raw.slice(dotIdx + 1);
  if (signature.length !== 44 || !signature.endsWith("=")) return null;
  const expected = crypto.createHmac("sha256", authCtx.secret).update(token).digest("base64");
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  const found = await authCtx.internalAdapter.findSession(token);
  if (!found) return null;
  const expiresAt = new Date(found.session.expiresAt).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    return null;
  }
  return found;
}

/**
 * Načte session bez prodloužení; prodloužení (rolling session) povolí jen u běžné session,
 * a to až když je na řadě. Impersonovaná session se nikdy neprodlužuje.
 */
export async function loadSessionNoImpersonationRefresh(h: Headers, readOnly = false) {
  if (readOnly) {
    return loadSessionReadOnly(h);
  }
  const session = await auth.api.getSession({ headers: h, query: { disableRefresh: true } });
  if (!session) return null;
  const s = session.session as { impersonatedBy?: string | null; expiresAt?: Date | string };
  if (s.impersonatedBy) return session;
  const expiresAt = s.expiresAt ? new Date(s.expiresAt).getTime() : 0;
  const { expiresIn, updateAge } = SESSION_LIFETIME;
  if (expiresAt - expiresIn * 1000 + updateAge * 1000 <= Date.now()) {
    return (await auth.api.getSession({ headers: h })) ?? session;
  }
  return session;
}

/**
 * Session aktuálního požadavku, načtená z databáze jen jednou: layout, stránka i helpery
 * superadmina (impersonace) ji sdílejí místo vlastních dotazů.
 */
export const getRequestSession = cache(async (readOnly = false) => {
  if (!readOnly) {
    await ensureDatabaseReady();
  }
  return loadSessionNoImpersonationRefresh(await headers(), readOnly);
});

/** Ověřená session z EU databáze (Better Auth), deduplikovaná v rámci požadavku. */
export const getSessionUser = cache(async (readOnly = false): Promise<SessionUser | null> => {
  const session = await getRequestSession(readOnly);
  if (!session?.user) return null;
  // Impersonace po 30 minutách neplatí, i kdyby si session prodloužila platnost.
  if (isExpiredImpersonation(session.session as { impersonatedBy?: string | null; createdAt?: Date })) return null;
  const email = session.user.email ?? "";
  const name = session.user.name?.trim() || email.split("@")[0] || "Uživatel";
  const impersonating = Boolean((session.session as { impersonatedBy?: string | null }).impersonatedBy);
  return { id: session.user.id, email, name, image: session.user.image ?? null, impersonating };
});

export const hasAcceptedCurrentLegalDocuments = cache(
  async (userId: string, readOnly = false): Promise<boolean> => {
    if (!readOnly) {
      await ensureDatabaseReady();
    }
    const rows = await db
      .select({ id: legalAcceptances.id })
      .from(legalAcceptances)
      .where(
        and(
          eq(legalAcceptances.userId, userId),
          eq(legalAcceptances.documentsVersion, LEGAL_DOCUMENTS_VERSION),
        ),
      )
      .limit(1);
    return rows.length > 0;
  },
);

export async function provisionDefaultCompanyForUser(
  userId: string,
  userName: string,
  userEmail: string,
): Promise<Company> {
  await ensureDatabaseReady();

  // Serializace souběžných prvních požadavků přihlášeného uživatele (SSR + paralelní API volání),
  // aby nikdy nevznikly 2–3 duplicitní výchozí firmy.
  return db.transaction(async (tx) => {
    const lockKey = `provision_default_company:${userId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

    // tenant-scope: kontrola, zda už přihlášený uživatel nemá firmu (podle userId)
    const existing = await tx
      .select({ company: companies })
      .from(companyMemberships)
      .innerJoin(companies, eq(companyMemberships.companyId, companies.id))
      .where(eq(companyMemberships.userId, userId))
      .orderBy(asc(companies.createdAt))
      .limit(1);
    if (existing[0]?.company) {
      return existing[0].company;
    }

    const now = new Date().toISOString();
    const year = new Date().getFullYear();
    const companyId = crypto.randomUUID();
    const companyName = userName ? `${userName}` : "Moje firma";

    await tx.insert(companies).values({
      id: companyId,
      name: companyName,
      ico: "",
      dic: "",
      vatPayer: true,
      vatPeriod: "monthly",
      street: "",
      city: "",
      zip: "",
      country: "Česká republika",
      email: userEmail,
      phone: "",
      web: "",
      registryNote: "",
      defaultDueDays: 14,
      defaultVatRate: 21,
      defaultCurrency: "CZK",
      defaultRounding: false,
      defaultNoteBefore: "",
      defaultNoteAfter: "Děkujeme za spolupráci.",
      annualPlanMinor: 250000000,
      createdAt: now,
      updatedAt: now,
    });

    await tx.insert(companyMemberships).values({
      id: crypto.randomUUID(),
      companyId,
      userId,
      role: "owner",
      createdAt: now,
    });
    await tx.insert(numberSequences).values({
      id: crypto.randomUUID(),
      companyId,
      docType: "invoice",
      name: "Vydané faktury",
      prefix: "",
      year,
      nextNumber: 1,
      padding: 4,
      isDefault: true,
      createdAt: now,
    });
    await tx
      .insert(userPreferences)
      .values({
        userId,
        activeCompanyId: companyId,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: { activeCompanyId: companyId, updatedAt: now },
      });

    const [created] = await tx
      .select()
      .from(companies)
      .where(eq(companies.id, companyId));
    return created;
  });
}

async function computeAuthContextImpl(readOnly: boolean): Promise<AuthContext | null> {
  const sessionUser = await getSessionUser(readOnly);
  if (!sessionUser) return null;

  const { id: userId, email: userEmail, name: userName, impersonating } = sessionUser;
  // Druhá vrstva „jen pro čtení“: zápis z impersonované session odmítne každé API.
  if (impersonating) {
    const method = (await headers()).get("x-manymi-method") ?? "GET";
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) return null;
  }
  const skipWrites = readOnly || impersonating;
  // Throttle pending-invitation scan to at most once per 60s per warm user
  const inviteCache = getInviteCheckCache();
  const lastInviteCheck = inviteCache.get(userId) ?? 0;
  // Během impersonace ani v read-only režimu se pozvánky za uživatele nepřijímají.
  const shouldCheckInvites =
    !skipWrites && Boolean(userEmail) && Date.now() - lastInviteCheck > INVITE_CHECK_TTL_MS;

  const loadMemberships = () =>
    // tenant-scope: firmy přihlášeného uživatele (podle userId)
    db
      .select({
        company: companies,
        role: companyMemberships.role,
      })
      .from(companyMemberships)
      .innerJoin(companies, eq(companyMemberships.companyId, companies.id))
      .where(eq(companyMemberships.userId, userId))
      .orderBy(asc(companies.createdAt));

  // Všechna čtení najednou (jeden okruh do DB místo pěti za sebou). Jsou to jen čtení;
  // nic z nich se nevrátí ani nezapíše, dokud neprojde kontrola přístupu a souhlasu.
  const [allowed, acceptedLegal, pendingInvites, initialMemberships, prefRows] = await Promise.all([
    hasAccess(userEmail, readOnly),
    // Souhlas s aktuální verzí podmínek a DPA platí i pro API (nejen pro stránky aplikace).
    hasAcceptedCurrentLegalDocuments(userId, readOnly),
    shouldCheckInvites
      // tenant-scope: pozvánky na e-mail přihlášeného uživatele
      ? db
          .select()
          .from(companyInvitations)
          .where(
            and(
              eq(companyInvitations.email, userEmail.toLowerCase()),
              eq(companyInvitations.status, "pending"),
            ),
          )
      : Promise.resolve([]),
    loadMemberships(),
    db.select().from(userPreferences).where(eq(userPreferences.userId, userId)),
  ]);
  if (!allowed || !acceptedLegal) {
    return null;
  }

  let memberships = initialMemberships;
  if (shouldCheckInvites) {
    inviteCache.set(userId, Date.now());
    let acceptedAny = false;
    for (const inv of pendingInvites) {
      // Neplatné (neznámá role) nebo prošlé pozvánky se uzavřou a nikdy nepřijmou.
      const invalidStatus = !isKnownRole(inv.role)
        ? "invalid"
        : isInvitationExpired(inv.createdAt)
          ? "expired"
          : null;
      if (invalidStatus) {
        await db
          .update(companyInvitations)
          .set({ status: invalidStatus })
          .where(
            and(eq(companyInvitations.id, inv.id), eq(companyInvitations.status, "pending")),
          );
        continue;
      }

      // Atomické a jednorázové přijetí: členství vznikne jen tehdy, pokud tento
      // požadavek pozvánku skutečně převedl z "pending" na "accepted".
      // Existující členství (a jeho role) se nemění.
      await db.transaction(async (tx) => {
        const [claimed] = await tx
          .update(companyInvitations)
          .set({ status: "accepted" })
          .where(
            and(eq(companyInvitations.id, inv.id), eq(companyInvitations.status, "pending")),
          )
          .returning({ companyId: companyInvitations.companyId, role: companyInvitations.role });
        if (!claimed || !isKnownRole(claimed.role)) return;
        await tx
          .insert(companyMemberships)
          .values({
            id: crypto.randomUUID(),
            companyId: claimed.companyId,
            userId: userId,
            role: claimed.role,
            createdAt: new Date().toISOString(),
          })
          .onConflictDoNothing();
        acceptedAny = true;
      });
    }
    // Nové členství z pozvánky: firmy načteme znovu (stává se zřídka).
    if (acceptedAny) memberships = await loadMemberships();
  }

  let userCompanies = memberships.map((m) => m.company);
  let roleByCompany = new Map(memberships.map((m) => [m.company.id, m.role]));

  if (userCompanies.length === 0) {
    if (skipWrites) return null;
    const created = await provisionDefaultCompanyForUser(userId, userName, userEmail);
    userCompanies = [created];
    roleByCompany = new Map([[created.id, "owner"]]);
  }

  const pref = prefRows[0];
  const activeCompany =
    userCompanies.find((c) => c.id === pref?.activeCompanyId) ?? userCompanies[0];

  if (!skipWrites && (!pref || pref.activeCompanyId !== activeCompany.id)) {
    const now = new Date().toISOString();
    await db
      .insert(userPreferences)
      .values({
        userId: userId,
        activeCompanyId: activeCompany.id,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: { activeCompanyId: activeCompany.id, updatedAt: now },
      });
  }

  return {
    userId: userId,
    userEmail,
    userName,
    activeCompany,
    companies: userCompanies,
    role: roleByCompany.get(activeCompany.id) ?? "accountant",
    impersonating,
  };
}

// React request-level deduplication: layout.tsx + page.tsx share 1 execution per request
export const getAuthContext = cache(() => computeAuthContextImpl(false));
/** Čistě čtecí autentizace bez vedlejších zápisů do DB (pro idempotentní GET exporty). */
export const getReadOnlyAuthContext = cache(() => computeAuthContextImpl(true));

export async function switchActiveCompany(
  userId: string,
  companyId: string,
): Promise<boolean> {
  await ensureDatabaseReady();
  const [membership] = await db
    .select()
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.userId, userId),
        eq(companyMemberships.companyId, companyId),
      ),
    );
  if (!membership) return false;

  const now = new Date().toISOString();
  await db
    .insert(userPreferences)
    .values({
      userId,
      activeCompanyId: companyId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userPreferences.userId,
      set: { activeCompanyId: companyId, updatedAt: now },
    });
  return true;
}
