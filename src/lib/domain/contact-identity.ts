import { normalizeDic } from "./czech";

/**
 * Shoda totožnosti odběratele na dokladu s kontaktem z adresáře. Čisté funkce bez DB, sdílí je
 * doména (vytvoření i úprava dokladu), MCP a editor, aby doklad nikdy nenesl identifikátory
 * jednoho subjektu a vazbu (e-mail, měnu, účet) jiného.
 */
export interface PartyIdentity {
  name?: string | null;
  ico?: string | null;
  dic?: string | null;
}

export interface ContactIdentity extends PartyIdentity {
  id: string;
}

/** IČO bez mezer; kratší číselné doplněné nulami zleva na 8 míst. */
export function icoKey(raw: string | null | undefined): string {
  const v = (raw ?? "").replace(/\s+/g, "");
  return /^\d{1,8}$/.test(v) ? v.padStart(8, "0") : v.toUpperCase();
}

export function dicKey(raw: string | null | undefined): string {
  return normalizeDic(raw ?? "");
}

/** Název bez velikosti písmen, diakritiky a interpunkce („Novák s. r. o.“ = „NOVAK s.r.o.“). */
function nameKey(raw: string | null | undefined): string {
  const v = (raw ?? "").trim().toLowerCase();
  return v.normalize("NFD").replace(/[^\p{L}\p{N}]+/gu, "") || v;
}

export function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  return nameKey(a) === nameKey(b);
}

/** Stejné IČO i DIČ (po normalizaci), tj. úprava nezměnila totožnost odběratele. */
export function sameIdentifiers(a: PartyIdentity, b: PartyIdentity): boolean {
  return icoKey(a.ico) === icoKey(b.ico) && dicKey(a.dic) === dicKey(b.dic);
}

/** Stejný subjekt na dokladu: stejné identifikátory; bez IČO i DIČ rozhoduje název. */
export function samePartyIdentity(a: PartyIdentity, b: PartyIdentity): boolean {
  if (!sameIdentifiers(a, b)) return false;
  return Boolean(icoKey(a.ico) || dicKey(a.dic)) || nameKey(a.name) === nameKey(b.name);
}

/** Dva záznamy adresáře téhož subjektu (duplicitní kontakt, pobočka): sdílí IČO nebo DIČ. */
function sameSubject(a: PartyIdentity, b: PartyIdentity): boolean {
  const ico = icoKey(a.ico);
  const dic = dicKey(a.dic);
  return Boolean((ico && ico === icoKey(b.ico)) || (dic && dic === dicKey(b.dic)));
}

const describe = (c: ContactIdentity) => `${c.name || "bez názvu"} (contactId ${c.id})`;

/** IČO patří jednomu kontaktu a DIČ jinému subjektu z adresáře. Jinak null. */
export function identifiersConflict(party: PartyIdentity, directory: ContactIdentity[]): string | null {
  const ico = icoKey(party.ico);
  const dic = dicKey(party.dic);
  if (!ico || !dic) return null;
  const byIco = directory.filter((c) => icoKey(c.ico) === ico);
  const byDic = directory.filter((c) => dicKey(c.dic) === dic);
  if (byIco.length === 0 || byDic.length === 0) return null;
  if (byIco.some((a) => byDic.some((b) => a.id === b.id || sameSubject(a, b)))) return null;
  return `IČO ${ico} patří kontaktu ${describe(byIco[0]!)}, ale DIČ ${dic} kontaktu ${describe(byDic[0]!)}.`;
}

/**
 * Rozpor údajů odběratele s navázaným kontaktem, jinak null:
 * - jiné IČO nebo DIČ, než má kontakt,
 * - IČO / DIČ, které kontakt nemá, ale patří jinému kontaktu v adresáři,
 * - žádný společný identifikátor a jiný název (i když identifikátor nemá ani jeden).
 */
export function contactIdentityConflict(
  contact: ContactIdentity,
  party: PartyIdentity,
  directory: ContactIdentity[] = [],
): string | null {
  const ico = icoKey(party.ico);
  const dic = dicKey(party.dic);
  const contactIco = icoKey(contact.ico);
  const contactDic = dicKey(contact.dic);
  if (ico && contactIco && ico !== contactIco) {
    return `IČO ${ico} nepatří ke kontaktu ${contact.name} (contactId ${contact.id}, IČO ${contactIco}).`;
  }
  if (dic && contactDic && dic !== contactDic) {
    return `DIČ ${dic} nepatří ke kontaktu ${contact.name} (contactId ${contact.id}, DIČ ${contactDic}).`;
  }
  const others = directory.filter((c) => c.id !== contact.id && !sameSubject(c, contact));
  const icoOwner = ico && !contactIco ? others.find((c) => icoKey(c.ico) === ico) : undefined;
  if (icoOwner) {
    return `IČO ${ico} nepatří ke kontaktu ${contact.name} (contactId ${contact.id}), má ho kontakt ${describe(icoOwner)}.`;
  }
  const dicOwner = dic && !contactDic ? others.find((c) => dicKey(c.dic) === dic) : undefined;
  if (dicOwner) {
    return `DIČ ${dic} nepatří ke kontaktu ${contact.name} (contactId ${contact.id}), má ho kontakt ${describe(dicOwner)}.`;
  }
  const matched = (ico && ico === contactIco) || (dic && dic === contactDic);
  const name = nameKey(party.name);
  if (!matched && name && name !== nameKey(contact.name)) {
    return `Odběratel ${(party.name ?? "").trim()} neodpovídá kontaktu ${contact.name} (contactId ${contact.id}).`;
  }
  return null;
}

export type ContactResolution<T extends ContactIdentity> =
  | { kind: "match"; contact: T; by: "explicit" | "ico" | "dic" }
  | { kind: "none" }
  /** Údajům odpovídá víc kontaktů; volající musí kontakt určit výslovně. */
  | { kind: "ambiguous"; message: string }
  | { kind: "conflict"; message: string };

/**
 * Kontakt pro odběratele na dokladu. Jediné pravidlo pro doménu (POST i MCP) a editor, výsledek
 * určuje vazbu i výchozí měnu a účet:
 *
 *   výslovný kontakt (nesmí údajům odporovat) > shoda IČO i DIČ > jediný kontakt se stejným IČO nebo
 *   DIČ, který údajům neodporuje.
 *
 * Víc možných kontaktů se nerozhoduje podle stáří ani pořadí, název sám o sobě kontakt neurčí.
 */
export function resolveContact<T extends ContactIdentity>(
  directory: T[],
  party: PartyIdentity,
  contactId?: string | null,
): ContactResolution<T> {
  const explicit = contactId ? directory.find((c) => c.id === contactId) : undefined;
  const explicitConflict = explicit ? contactIdentityConflict(explicit, party, directory) : null;
  const conflict = explicitConflict ?? identifiersConflict(party, directory);
  if (conflict) return { kind: "conflict", message: conflict };
  if (explicit) return { kind: "match", contact: explicit, by: "explicit" };

  const ico = icoKey(party.ico);
  const dic = dicKey(party.dic);
  const sameIco = (c: T) => Boolean(ico) && icoKey(c.ico) === ico;
  const sameDic = (c: T) => Boolean(dic) && dicKey(c.dic) === dic;
  const candidates = directory.filter((c) => sameIco(c) || sameDic(c));
  if (candidates.length === 0) return { kind: "none" };
  const exact = candidates.filter((c) => sameIco(c) && sameDic(c));
  const matches =
    exact.length > 0 ? exact : candidates.filter((c) => !contactIdentityConflict(c, party, directory));
  if (matches.length === 1) {
    return { kind: "match", contact: matches[0]!, by: sameIco(matches[0]!) ? "ico" : "dic" };
  }
  if (matches.length === 0) {
    return { kind: "conflict", message: contactIdentityConflict(candidates[0]!, party, directory)! };
  }
  return {
    kind: "ambiguous",
    message: `Odběrateli odpovídá v adresáři víc kontaktů: ${matches.map(describe).join(", ")}.`,
  };
}
