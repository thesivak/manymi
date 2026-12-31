import type { PartySnapshot } from "@/lib/pdf/invoice-pdf";
import { contactIdentityConflict, dicKey, icoKey, resolveContact, sameIdentifiers, sameName, type ContactIdentity, type PartyIdentity } from "./contact-identity";
import { validateIco } from "./czech";

/**
 * Údaje odběratele ve formuláři dokladu při změně jeho totožnosti (IČO, DIČ, název, ARES). E-mail
 * jedné firmy nesmí zůstat u jiné: posílá se na něj faktura i automatické upomínky. Čisté funkce.
 *
 * E-mail je vázaný na odběratele, u kterého byl zadán (`CustomerOwner`). Psaní IČO, DIČ ani názvu
 * vazbu nikdy nepřenese: neodpovídají-li údaje vlastníkovi, e-mail se vyprázdní, po návratu obnoví.
 * Nového vlastníka určí jen výběr kontaktu, jednoznačná shoda s kontaktem, ARES nebo ruční zadání
 * či výslovné ponechání e-mailu.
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
  /** E-mail předchozího odběratele odebraný při načtení tohoto; formulář ho nabídne ponechat. */
  removedEmail?: string;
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

/**
 * Patří údaje ve formuláři stejnému subjektu, jaký je teď zadaný? Dopsané IČO nebo DIČ, které
 * vlastník nemá, ho s jiným názvem nepotvrzuje, ani když druhý identifikátor zůstal po něm. Z rejstříku
 * (`verified`) stačí jeden společný identifikátor, tam patří všechny údaje jedné firmě.
 */
function belongsTo(owner: CustomerOwner | null, party: PartyIdentity, contacts: CustomerContact[], verified = false): boolean {
  if (!owner) return true;
  const [ico, dic, ownerIco, ownerDic] = [icoKey(party.ico), dicKey(party.dic), icoKey(owner.ico), dicKey(owner.dic)];
  const shared = Boolean((ico && ico === ownerIco) || (dic && dic === ownerDic));
  const added = Boolean((ico && !ownerIco) || (dic && !ownerDic));
  if (added && owner.name?.trim() && !sameName(party.name, owner.name) && !(verified && shared)) return false;
  return contactIdentityConflict({ id: owner.contactId ?? "", ...identity(owner) }, party, contacts) === null;
}

/**
 * E-mail zadaný dřív než odběratel se naváže na první dopsanou totožnost (opuštění pole), aby ho
 * pozdější změna firmy odebrala. Rozepsané IČO se nepočítá.
 */
export function bindCustomerOwner(form: CustomerForm): CustomerForm {
  if (form.owner || !form.customer.email?.trim()) return form;
  const { ico } = form.customer;
  const partial = /^[\d\s]+$/.test(ico) && !validateIco(ico).valid;
  return { ...form, owner: initialCustomerOwner(partial ? { ...form.customer, ico: "" } : form.customer) };
}

/** E-mail, který formulář odebral, protože patřil jinému odběrateli; prázdný = nic k ponechání. */
export function removedCustomerEmail({ customer, owner }: CustomerForm, contacts: CustomerContact[]): string {
  if (!owner || customer.email?.trim()) return "";
  return (belongsTo(owner, customer, contacts) ? owner.removedEmail : owner.email) ?? "";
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
    return {
      customer: merged,
      owner: { ...next.owner!, email: merged.email ?? "", removedEmail: customer.email || removedCustomerEmail(form, contacts) },
    };
  }
  if (!own) return { customer: { ...current, email: "" }, owner };
  return { customer: wasOwn ? current : { ...current, email: owner?.email ?? current.email }, owner };
}

/** Ruční změna názvu. Odběratele bez společného IČO a DIČ určuje jen název: jiný název = jiný odběratel. */
export function changeCustomerName(form: CustomerForm, name: string, contacts: CustomerContact[]): CustomerForm {
  const { customer, owner } = form;
  const next = { ...customer, name };
  if (!owner) return { customer: next, owner };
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
  const { customer } = form;
  // Bez vlastníka rozhoduje napsaný název; e-mail bez jakékoli totožnosti patří právě načítanému.
  const owner: CustomerOwner | null =
    form.owner ?? (customer.name.trim() ? { name: customer.name, ico: "", dic: "", email: customer.email ?? "" } : null);
  const party = { name: ares.name || "", ico: ares.ico, dic: ares.dic || "" };
  const own = belongsTo(owner, party, contacts, true);
  // Adresa napsaná k témuž odběrateli zůstává, i když e-mail patřil předchozímu.
  const sameParty = own || (sameIdentifiers({ ico: customer.ico }, { ico: ares.ico }) && sameName(customer.name, party.name));
  const kept = sameParty ? customer : null;
  const match = resolveContact(contacts, party);
  const contact = match.kind === "match" ? match.contact : undefined;
  // Obnovený e-mail: totožnost se cestou změnila a vrátila (viz changeCustomerIdentifiers).
  const ownEmail = !own ? "" : belongsTo(owner, customer, contacts) ? (customer.email ?? "") : (owner?.email ?? "");
  const email = ownEmail || (contact && contact.id !== owner?.contactId ? contact.email : "");
  const contactId = own && owner?.contactId ? owner.contactId : contact?.id;
  const removedEmail = email ? "" : customer.email || removedCustomerEmail({ customer, owner }, contacts);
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
    owner: { ...party, name: ares.name || kept?.name, ...(contactId ? { contactId } : {}), email, ...(removedEmail ? { removedEmail } : {}) },
  };
}
