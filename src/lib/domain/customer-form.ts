import type { PartySnapshot } from "@/lib/pdf/invoice-pdf";
import { contactIdentityConflict, resolveContact, type ContactIdentity, type PartyIdentity } from "./contact-identity";
import { validateIco } from "./czech";

/**
 * Údaje odběratele ve formuláři dokladu při změně jeho totožnosti (IČO, DIČ, název, ARES). E-mail
 * jedné firmy nesmí zůstat u jiné: posílá se na něj faktura i automatické upomínky. Čisté funkce.
 */
export interface CustomerContact extends ContactIdentity {
  ico: string;
  dic: string;
  name: string;
  vatPayer: boolean;
  street: string;
  city: string;
  zip: string;
  country: string;
  email: string;
}

/** Čí údaje (hlavně e-mail) formulář drží. Null = zatím ničí, ručně psané bez totožnosti. */
export interface CustomerOwner extends PartyIdentity {
  /** Kontakt, ze kterého údaje pocházejí; chybí u ručního zadání, ARES a uloženého dokladu. */
  contactId?: string;
  email: string;
}

export interface CustomerForm {
  customer: PartySnapshot;
  owner: CustomerOwner | null;
}

const identity = (p: PartyIdentity) => ({ name: p.name, ico: p.ico, dic: p.dic });

export function customerFromContact(c: CustomerContact): CustomerForm {
  const customer: PartySnapshot = {
    name: c.name, ico: c.ico, dic: c.dic, vatPayer: c.vatPayer,
    street: c.street, city: c.city, zip: c.zip, country: c.country, email: c.email,
  };
  return { customer, owner: { ...identity(c), contactId: c.id, email: c.email } };
}

/** Výchozí stav formuláře (uložený doklad, šablona, předvybraný kontakt, prázdný formulář). */
export function initialCustomerOwner(customer: PartySnapshot, contactId?: string): CustomerOwner | null {
  if (!customer.name.trim() && !customer.ico.trim() && !customer.dic.trim()) return null;
  return { ...identity(customer), ...(contactId ? { contactId } : {}), email: customer.email ?? "" };
}

/** Patří údaje ve formuláři stejnému subjektu, jaký je teď zadaný? */
function belongsTo(owner: CustomerOwner | null, party: PartyIdentity, contacts: CustomerContact[]): boolean {
  if (!owner) return true;
  return contactIdentityConflict({ id: owner.contactId ?? "", ...identity(owner) }, party, contacts) === null;
}

/**
 * Ruční změna IČO nebo DIČ:
 * - jednoznačně patří jinému kontaktu: převezme se celý jeho záznam,
 * - patří jinému, neznámému subjektu: e-mail (a DIČ předchozí firmy) se vyprázdní,
 * - vrátila se původní totožnost: její e-mail (a DIČ) se obnoví.
 */
export function changeCustomerIdentifiers(
  form: CustomerForm,
  patch: Partial<Pick<PartySnapshot, "ico" | "dic" | "vatPayer" | "country">>,
  contacts: CustomerContact[],
): CustomerForm {
  const { customer, owner } = form;
  const party: PartySnapshot = { ...customer, ...patch };
  const icoChanged = patch.ico !== undefined;
  const wasOwn = belongsTo(owner, customer, contacts);
  // DIČ vymazané při přechodu na jiné IČO se pro návrat k původnímu IČO bere, jako by tam bylo.
  const restored =
    !wasOwn && icoChanged && party.ico.trim() && !party.dic && owner?.dic ? { ...party, dic: owner.dic } : party;
  const own = belongsTo(owner, restored, contacts);

  // Nové IČO s DIČ předchozí firmy: DIČ už k zadanému subjektu nepatří.
  const staleDic = !own && icoChanged && Boolean(party.dic) && party.dic === owner?.dic;
  const current = own ? restored : staleDic ? { ...party, dic: "" } : party;

  const match = resolveContact(contacts, { ico: current.ico, dic: current.dic });
  if (match.kind === "match" && match.contact.id !== owner?.contactId && !(own && owner && (owner.ico || owner.dic))) {
    const next = customerFromContact(match.contact);
    // Identifikátory zůstanou, jak je uživatel píše; ručně psané údaje téhož odběratele mají přednost.
    const typed = own && !contactIdentityConflict(match.contact, { name: current.name }) ? current : null;
    const merged: PartySnapshot = {
      ...next.customer,
      ico: current.ico || next.customer.ico,
      dic: current.dic || next.customer.dic,
      name: typed?.name.trim() || next.customer.name,
      street: typed?.street || next.customer.street,
      city: typed?.city || next.customer.city,
      zip: typed?.zip || next.customer.zip,
      email: typed?.email || next.customer.email,
    };
    return { customer: merged, owner: { ...next.owner!, email: merged.email ?? "" } };
  }
  if (!own) return { customer: { ...current, email: "" }, owner };
  const result = wasOwn ? current : { ...current, email: owner?.email ?? current.email };
  // Ručně psaný odběratel dostal platné IČO: údaje od této chvíle patří jemu.
  const claimed = !owner?.ico && !owner?.contactId && validateIco(current.ico).valid;
  return { customer: result, owner: claimed ? initialCustomerOwner(result) : owner };
}

/** Ruční změna názvu. Kontakt bez IČO a DIČ určuje jen název: jiný název = jiný odběratel. */
export function changeCustomerName(form: CustomerForm, name: string, contacts: CustomerContact[]): CustomerForm {
  const { customer, owner } = form;
  const next = { ...customer, name };
  if (!owner) return { customer: next, owner };
  // U ručně zadaného odběratele jde o opravu názvu téže firmy.
  if (!owner.contactId) return { customer: next, owner: belongsTo(owner, customer, contacts) ? { ...owner, name } : owner };
  const wasOwn = belongsTo(owner, customer, contacts);
  const own = belongsTo(owner, next, contacts);
  if (wasOwn === own) return { customer: next, owner };
  return { customer: { ...next, email: own ? owner.email : "" }, owner };
}

/** Ručně zadaný e-mail patří právě zadanému odběrateli. */
export function changeCustomerEmail(form: CustomerForm, email: string, contacts: CustomerContact[]): CustomerForm {
  const { customer, owner } = form;
  const next = { ...customer, email };
  const contactId = belongsTo(owner, customer, contacts) ? owner?.contactId : undefined;
  return { customer: next, owner: initialCustomerOwner(next, contactId) };
}

export interface AresParty {
  ico: string;
  name?: string;
  dic?: string;
  vatPayer?: boolean;
  street?: string;
  city?: string;
  zip?: string;
  country?: string;
}

/**
 * Údaje z ARES. U stejného odběratele zůstanou údaje, které ARES nemá (e-mail, chybějící adresa);
 * u jiného se nepřevezme nic a e-mail je z jeho kontaktu, jinak prázdný.
 */
export function applyAresParty(form: CustomerForm, ares: AresParty, contacts: CustomerContact[]): CustomerForm {
  const { customer, owner } = form;
  const party = { name: ares.name || "", ico: ares.ico, dic: ares.dic || "" };
  const own = belongsTo(owner, party, contacts);
  const kept = own ? customer : null;
  const match = resolveContact(contacts, party);
  const contact = match.kind === "match" ? match.contact : undefined;
  // Obnovený e-mail: totožnost se cestou změnila a vrátila (viz changeCustomerIdentifiers).
  const ownEmail = own ? (owner && !belongsTo(owner, customer, contacts) ? owner.email : (customer.email ?? "")) : "";
  const email = own && (owner || ownEmail) ? ownEmail : (contact?.email ?? "");
  return {
    customer: {
      ico: ares.ico,
      name: ares.name || kept?.name || contact?.name || "",
      dic: ares.dic || "",
      vatPayer: Boolean(ares.vatPayer),
      street: ares.street || kept?.street || "",
      city: ares.city || kept?.city || "",
      zip: ares.zip || kept?.zip || "",
      country: ares.country || "Česká republika",
      email,
    },
    owner: { ...party, name: ares.name || kept?.name, ...(own && owner?.contactId ? { contactId: owner.contactId } : contact ? { contactId: contact.id } : {}), email },
  };
}
