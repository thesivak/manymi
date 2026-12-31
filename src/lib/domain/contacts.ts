import crypto from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { contacts } from "@/db/schema";
import { normalizeDic } from "./czech";
import type { DbTransaction } from "./numbering";

export interface ContactParty {
  name: string;
  ico: string;
  dic: string;
  vatPayer: boolean;
  street: string;
  city: string;
  zip: string;
  country: string;
  email: string;
}

/**
 * Najde kontakt firmy podle IČO, jinak ho založí do adresáře. S `matchDicOrName` hledá
 * u protistrany bez IČO i podle DIČ / VAT ID a přesného názvu, aby se zahraniční
 * dodavatel nezakládal s každým dokladem znovu.
 */
export async function findOrCreateContact(
  tx: DbTransaction,
  params: { companyId: string; party: ContactParty; now: string; matchDicOrName?: boolean },
): Promise<string> {
  const { companyId, party } = params;
  if (party.ico) {
    const [byIco] = await tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.companyId, companyId), eq(contacts.ico, party.ico)))
      .orderBy(asc(contacts.createdAt), asc(contacts.id))
      .limit(1);
    if (byIco) return byIco.id;
  } else if (params.matchDicOrName) {
    const rows = await tx
      .select({ id: contacts.id, name: contacts.name, dic: contacts.dic })
      .from(contacts)
      .where(eq(contacts.companyId, companyId))
      .orderBy(asc(contacts.createdAt), asc(contacts.id));
    const dic = normalizeDic(party.dic);
    const name = party.name.toLowerCase();
    const match =
      (dic && rows.find((c) => normalizeDic(c.dic) === dic)) ||
      rows.find((c) => c.name.trim().toLowerCase() === name && (!dic || !c.dic.trim()));
    if (match) return match.id;
  }

  return insertContact(tx, params);
}

/** Založí odběratele z dokladu do adresáře (volající už ověřil, že v něm není). */
export async function insertContact(
  tx: DbTransaction,
  { companyId, party, now }: { companyId: string; party: ContactParty; now: string },
): Promise<string> {
  const id = crypto.randomUUID();
  await tx.insert(contacts).values({
    ...party,
    id,
    companyId,
    phone: "",
    web: "",
    defaultDueDays: null,
    note: "",
    aresVerifiedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}
