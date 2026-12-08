import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { bankAccounts, contacts, numberSequences } from "@/db/schema";

/**
 * Role v rámci firmy. Cokoliv mimo tento seznam se považuje za neznámou roli
 * a nesmí se z ní odvozovat žádné oprávnění.
 */
export const KNOWN_ROLES = ["owner", "accountant"] as const;
export type CompanyRole = (typeof KNOWN_ROLES)[number];

export function isKnownRole(role: unknown): role is CompanyRole {
  return typeof role === "string" && (KNOWN_ROLES as readonly string[]).includes(role);
}

export function isOwnerRole(role: unknown): boolean {
  return role === "owner";
}

/** Roli může udělit (pozvat s ní) pouze vlastník, a to jen roli známou. */
export function canGrantRole(granterRole: unknown, targetRole: unknown): boolean {
  return isOwnerRole(granterRole) && isKnownRole(targetRole);
}

export const OWNER_ONLY_MESSAGE = "Tuto akci může provést pouze vlastník firmy.";
export const ACCOUNTANT_READONLY_MESSAGE =
  "Účetní má přístup pouze pro čtení a export dokladů. Úpravy a vystavování může provádět pouze vlastník firmy.";

/** Vrátí 403 odpověď, pokud volající není vlastníkem aktivní firmy; jinak null. */
export function requireOwner(
  ctx: { role: string },
  message: string = OWNER_ONLY_MESSAGE,
): NextResponse | null {
  if (isOwnerRole(ctx.role)) return null;
  return NextResponse.json({ error: message }, { status: 403 });
}

/** Zápisová ochrana pro operativní endpointy: role `accountant` je pouze pro čtení a export. */
export function requireWriteAccess(
  ctx: { role: string },
  message: string = ACCOUNTANT_READONLY_MESSAGE,
): NextResponse | null {
  return requireOwner(ctx, message);
}

/**
 * Platnost pozvánky. Tabulka company_invitations nemá sloupec expires_at,
 * proto se platnost odvozuje od created_at.
 */
export const INVITATION_TTL_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isInvitationExpired(createdAt: string, now: Date = new Date()): boolean {
  const created = Date.parse(createdAt);
  if (Number.isNaN(created)) return true;
  return now.getTime() - created > INVITATION_TTL_DAYS * DAY_MS;
}

/** Normalizuje volitelné ID z těla požadavku: neprázdný řetězec, jinak null. */
export function normalizeRefId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export type CompanyRefKind = "contact" | "bankAccount" | "sequence";
export type CompanyRefs = Partial<Record<CompanyRefKind, string | null | undefined>>;

/** Ověří, zda řádek daného typu s tímto ID existuje a patří firmě. */
export type CompanyRefLookup = (
  kind: CompanyRefKind,
  id: string,
  companyId: string,
) => Promise<boolean>;

const REF_ERROR_MESSAGES: Record<CompanyRefKind, string> = {
  contact: "Vybraný kontakt neexistuje nebo nepatří k této firmě.",
  bankAccount: "Vybraný bankovní účet neexistuje nebo nepatří k této firmě.",
  sequence: "Vybraná číselná řada neexistuje nebo nepatří k této firmě.",
};

export const dbCompanyRefLookup: CompanyRefLookup = async (kind, id, companyId) => {
  if (kind === "contact") {
    const rows = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.id, id), eq(contacts.companyId, companyId)))
      .limit(1);
    return rows.length > 0;
  }
  if (kind === "bankAccount") {
    const rows = await db
      .select({ id: bankAccounts.id })
      .from(bankAccounts)
      .where(and(eq(bankAccounts.id, id), eq(bankAccounts.companyId, companyId)))
      .limit(1);
    return rows.length > 0;
  }
  const rows = await db
    .select({ id: numberSequences.id })
    .from(numberSequences)
    .where(and(eq(numberSequences.id, id), eq(numberSequences.companyId, companyId)))
    .limit(1);
  return rows.length > 0;
};

/**
 * Ověří, že všechna odkazovaná ID (kontakt, bankovní účet, číselná řada) existují
 * a patří firmě `companyId`. Prázdné hodnoty se přeskočí. Vrací 400 odpověď
 * pro první neplatný odkaz, jinak null.
 */
export async function assertCompanyRefs(
  companyId: string,
  refs: CompanyRefs,
  lookup: CompanyRefLookup = dbCompanyRefLookup,
): Promise<NextResponse | null> {
  for (const kind of Object.keys(refs) as CompanyRefKind[]) {
    const id = refs[kind];
    if (!id) continue;
    const ok = await lookup(kind, id, companyId);
    if (!ok) {
      return NextResponse.json({ error: REF_ERROR_MESSAGES[kind] }, { status: 400 });
    }
  }
  return null;
}
