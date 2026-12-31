import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { contacts, type Company, type Contact } from "@/db/schema";
import { lookupAresByIco } from "@/lib/domain/ares";
import { ContactDefaultsError, resolveContactDefaults } from "@/lib/domain/contact-defaults";
import { validateDic } from "@/lib/domain/czech";
import { bankAccountSummary, findCompanyBankAccount, loadCompanyBankAccounts } from "./bank-accounts";
import type { McpToolDef } from "./server";

const TEXT_FIELDS = ["name", "ico", "dic", "street", "city", "zip", "country", "email", "phone", "web", "note"] as const;
type TextField = (typeof TEXT_FIELDS)[number];

const FIELD_PROPS = {
  name: { type: "string", description: "Název firmy nebo jméno odběratele." },
  ico: { type: "string", description: "IČO (u české firmy 8 číslic)." },
  dic: { type: "string", description: "DIČ / VAT ID (např. CZ12345678, BE0552588214)." },
  vatPayer: { type: "boolean", description: "Plátce DPH." },
  street: { type: "string" },
  city: { type: "string" },
  zip: { type: "string" },
  country: { type: "string", description: "Země (výchozí Česká republika)." },
  email: { type: "string" },
  phone: { type: "string" },
  web: { type: "string" },
  note: { type: "string" },
  defaultDueDays: { type: ["integer", "null"], minimum: 0, maximum: 365, description: "Výchozí splatnost ve dnech (null = podle firmy)." },
  defaultCurrency: {
    type: ["string", "null"],
    description: "Výchozí měna dokladů pro odběratele (CZK nebo měna kurzovního lístku ČNB, např. EUR). null nebo prázdné = bez výchozí měny.",
  },
  defaultBankAccount: {
    type: ["string", "null"],
    description:
      "Výchozí účet firmy, na který odběratel platí: id, číslo účtu nebo IBAN z list_bank_accounts. Je-li zadaná i výchozí měna, musí být účet v ní. null nebo prázdné = bez výchozího účtu.",
  },
} as const;

const DEFAULTS_NOTE =
  "create_invoice pro tento kontakt (contactId, nebo shoda IČO / DIČ) bez currency a bankAccount použije výchozí měnu a účet kontaktu; na dokladu je lze vždy přepsat.";

export const CONTACT_TOOLS: McpToolDef[] = [
  {
    name: "create_contact",
    description:
      "Založí odběratele v adresáři firmy včetně volitelné výchozí měny (defaultCurrency) a výchozího účtu firmy (defaultBankAccount). " +
      "S českým IČO bez názvu se údaje načtou z ARES. Odběratele se stejným IČO nebo DIČ odmítne (použijte update_contact). " +
      DEFAULTS_NOTE,
    inputSchema: { type: "object", properties: FIELD_PROPS, additionalProperties: false },
  },
  {
    name: "update_contact",
    description:
      "Upraví odběratele v adresáři firmy (contactId z list_contacts). Mění se jen zadaná pole, včetně výchozí měny (defaultCurrency) a výchozího účtu firmy (defaultBankAccount); null je vymaže. " +
      "Už vystavené doklady se nemění. " +
      DEFAULTS_NOTE,
    inputSchema: {
      type: "object",
      required: ["contactId"],
      properties: { contactId: { type: "string", description: "ID kontaktu z list_contacts." }, ...FIELD_PROPS },
      additionalProperties: false,
    },
  },
];

interface ParsedContactArgs {
  text: Partial<Record<TextField, string>>;
  vatPayer?: boolean;
  defaultDueDays?: number | null;
  defaultCurrency?: string | null;
  defaultBankAccount?: string | null;
}

function parseContactArgs(args: Record<string, unknown>, extraKeys: string[]): ParsedContactArgs {
  const allowed = new Set<string>([...Object.keys(FIELD_PROPS), ...extraKeys]);
  const unknown = Object.keys(args).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`Neznámý argument: ${unknown.join(", ")}. Povolené: ${[...allowed].join(", ")}.`);
  }
  const out: ParsedContactArgs = { text: {} };
  for (const key of TEXT_FIELDS) {
    const v = args[key];
    if (v === undefined) continue;
    if (typeof v !== "string") throw new Error(`Argument ${key} musí být text.`);
    if (v.length > 2000) throw new Error(`Argument ${key} je příliš dlouhý.`);
    out.text[key] = v.trim();
  }
  if (out.text.name !== undefined && !out.text.name) throw new Error("Vyplňte název odběratele (name).");
  if (out.text.dic && !validateDic(out.text.dic)) {
    throw new Error("Neplatný formát DIČ (např. CZ12345678 nebo DE123456789).");
  }
  if (args.vatPayer !== undefined) {
    if (typeof args.vatPayer !== "boolean") throw new Error("Argument vatPayer musí být true nebo false.");
    out.vatPayer = args.vatPayer;
  }
  if (args.defaultDueDays !== undefined) {
    const v = args.defaultDueDays;
    if (v !== null && (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 365)) {
      throw new Error("Výchozí splatnost musí být celé číslo 0 až 365 dní (nebo null).");
    }
    out.defaultDueDays = v as number | null;
  }
  for (const key of ["defaultCurrency", "defaultBankAccount"] as const) {
    const v = args[key];
    if (v === undefined) continue;
    if (v !== null && typeof v !== "string") throw new Error(`Argument ${key} musí být text nebo null.`);
    out[key] = v === null || !v.trim() ? null : v.trim();
  }
  return out;
}

const normalizeDic = (v: string) => v.replace(/[\s\-./]+/g, "").toUpperCase();

async function resolveDefaults(company: Pick<Company, "id">, p: ParsedContactArgs, existing?: Contact) {
  let defaultBankAccountId: string | null | undefined;
  if (p.defaultBankAccount !== undefined) {
    defaultBankAccountId =
      p.defaultBankAccount === null ? null : (await findCompanyBankAccount(company, p.defaultBankAccount)).id;
  }
  try {
    return await resolveContactDefaults(
      company.id,
      { defaultCurrency: p.defaultCurrency, defaultBankAccountId },
      existing,
    );
  } catch (err) {
    if (err instanceof ContactDefaultsError) throw new Error(err.message);
    throw err;
  }
}

export async function contactSummary(company: Pick<Company, "id">, c: Contact) {
  const accounts = c.defaultBankAccountId ? await loadCompanyBankAccounts(company.id) : [];
  const acc = accounts.find((a) => a.id === c.defaultBankAccountId);
  return {
    id: c.id,
    name: c.name,
    ico: c.ico,
    dic: c.dic,
    vatPayer: c.vatPayer,
    street: c.street,
    city: c.city,
    zip: c.zip,
    country: c.country,
    email: c.email,
    phone: c.phone,
    defaultDueDays: c.defaultDueDays,
    defaultCurrency: c.defaultCurrency,
    defaultBankAccountId: c.defaultBankAccountId,
    defaultBankAccount: acc ? bankAccountSummary(acc) : null,
  };
}

export async function createContact(company: Company, args: Record<string, unknown>) {
  const p = parseContactArgs(args, []);
  const t = { ...p.text };
  if (!t.name && t.ico) {
    const ares = await lookupAresByIco(t.ico);
    t.name = ares.name;
    t.ico = ares.ico;
    t.dic ||= ares.dic;
    t.street ??= ares.street;
    t.city ??= ares.city;
    t.zip ??= ares.zip;
    t.country ??= ares.country;
    p.vatPayer ??= ares.vatPayer;
  }
  if (!t.name) throw new Error("Zadejte name, nebo české IČO (údaje se načtou z ARES).");

  const existing = await db.select().from(contacts).where(eq(contacts.companyId, company.id));
  const dup = existing.find(
    (c) => (t.ico && c.ico && c.ico === t.ico) || (t.dic && c.dic && normalizeDic(c.dic) === normalizeDic(t.dic)),
  );
  if (dup) {
    throw new Error(`Odběratel ${dup.name} se stejným IČO / DIČ už v adresáři je (contactId ${dup.id}). Upravte ho přes update_contact.`);
  }

  const defaults = await resolveDefaults(company, p);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await db.insert(contacts).values({
    id,
    companyId: company.id,
    name: t.name,
    ico: t.ico ?? "",
    dic: t.dic ?? "",
    vatPayer: p.vatPayer ?? Boolean(t.dic),
    street: t.street ?? "",
    city: t.city ?? "",
    zip: t.zip ?? "",
    country: t.country || "Česká republika",
    email: t.email ?? "",
    phone: t.phone ?? "",
    web: t.web ?? "",
    note: t.note ?? "",
    defaultDueDays: p.defaultDueDays ?? null,
    defaultCurrency: defaults.defaultCurrency ?? null,
    defaultBankAccountId: defaults.defaultBankAccountId ?? null,
    createdAt: now,
    updatedAt: now,
  });
  const [row] = await db.select().from(contacts).where(and(eq(contacts.id, id), eq(contacts.companyId, company.id)));
  return { ok: true, contact: await contactSummary(company, row!) };
}

export async function updateContact(company: Company, args: Record<string, unknown>) {
  const p = parseContactArgs(args, ["contactId"]);
  const contactId = typeof args.contactId === "string" ? args.contactId.trim() : "";
  if (!contactId) throw new Error("Zadejte contactId (z list_contacts).");
  const changes = Object.keys(args).filter((k) => k !== "contactId");
  if (changes.length === 0) throw new Error("Zadejte alespoň jedno pole ke změně.");

  const [existing] = await db
    .select()
    .from(contacts)
    .where(and(eq(contacts.id, contactId), eq(contacts.companyId, company.id)));
  if (!existing) throw new Error("Kontakt nebyl nalezen.");

  const defaults = await resolveDefaults(company, p, existing);
  // Změna DIČ ruší dřívější ověření (ADIS / VIES), stejně jako úprava v aplikaci.
  const dicChanged = p.text.dic !== undefined && normalizeDic(p.text.dic) !== normalizeDic(existing.dic);
  await db
    .update(contacts)
    .set({
      ...p.text,
      ...(p.vatPayer !== undefined ? { vatPayer: p.vatPayer } : {}),
      ...(p.defaultDueDays !== undefined ? { defaultDueDays: p.defaultDueDays } : {}),
      ...(defaults.defaultCurrency !== undefined ? { defaultCurrency: defaults.defaultCurrency } : {}),
      ...(defaults.defaultBankAccountId !== undefined ? { defaultBankAccountId: defaults.defaultBankAccountId } : {}),
      ...(dicChanged
        ? {
            adisVerifiedAt: null,
            unreliableVatPayer: false,
            publishedBankAccountsJson: "[]",
            viesVerifiedAt: null,
            viesConsultationNumber: "",
          }
        : {}),
      updatedAt: new Date().toISOString(),
    })
    .where(and(eq(contacts.id, existing.id), eq(contacts.companyId, company.id)));
  const [row] = await db.select().from(contacts).where(and(eq(contacts.id, existing.id), eq(contacts.companyId, company.id)));
  return { ok: true, changed: changes, contact: await contactSummary(company, row!) };
}

/**
 * Kontakt pro nový doklad: výslovné contactId (cizí = chyba), jinak jednoznačná shoda IČO,
 * jinak jednoznačná shoda DIČ. Bez shody null (doklad vznikne bez vazby, jako dosud).
 */
/**
 * Rozpor mezi zadaným IČO / DIČ a kontaktem z adresáře. Doklad by jinak nesl identifikátory jednoho
 * subjektu a e-mail, splatnost, měnu a účet jiného. Prázdná hodnota na kontaktu rozporem není.
 */
function contactIdentityConflict(contact: Contact, params: { ico?: string; dic?: string }): string | null {
  const ico = (params.ico ?? "").trim();
  const dic = normalizeDic(params.dic ?? "");
  if (ico && contact.ico.trim() && contact.ico.trim() !== ico) {
    return `IČO ${ico} nepatří ke kontaktu ${contact.name} (contactId ${contact.id}, IČO ${contact.ico.trim()}).`;
  }
  if (dic && contact.dic && normalizeDic(contact.dic) !== dic) {
    return `DIČ ${dic} nepatří ke kontaktu ${contact.name} (contactId ${contact.id}, DIČ ${normalizeDic(contact.dic)}).`;
  }
  return null;
}

export async function resolveInvoiceContact(
  company: Pick<Company, "id">,
  params: { contactId?: string; ico?: string; dic?: string },
): Promise<{ contact: Contact | null; match: "explicit" | "ico" | "dic" | "none" }> {
  if (params.contactId) {
    const [row] = await db
      .select()
      .from(contacts)
      .where(and(eq(contacts.id, params.contactId), eq(contacts.companyId, company.id)));
    if (!row) throw new Error("Kontakt (contactId) nebyl v adresáři firmy nalezen. Zjistěte ho přes list_contacts.");
    const conflict = contactIdentityConflict(row, params);
    if (conflict) {
      throw new Error(`${conflict} Pošlete buď contactId, nebo údaje jiného odběratele, ne obojí v rozporu.`);
    }
    return { contact: row, match: "explicit" };
  }
  const ico = (params.ico ?? "").trim();
  const dic = normalizeDic(params.dic ?? "");
  if (!ico && !dic) return { contact: null, match: "none" };
  const rows = await db.select().from(contacts).where(eq(contacts.companyId, company.id));
  let found: { contact: Contact; match: "ico" | "dic" } | null = null;
  if (ico) {
    const byIco = rows.filter((c) => c.ico.trim() === ico);
    if (byIco.length === 1) found = { contact: byIco[0]!, match: "ico" };
    else if (byIco.length > 1) return { contact: null, match: "none" };
  }
  if (!found && dic) {
    const byDic = rows.filter((c) => c.dic && normalizeDic(c.dic) === dic);
    if (byDic.length === 1) found = { contact: byDic[0]!, match: "dic" };
  }
  if (!found) return { contact: null, match: "none" };
  const conflict = contactIdentityConflict(found.contact, params);
  if (conflict) {
    throw new Error(`${conflict} Opravte IČO / DIČ, nebo upravte kontakt v adresáři (update_contact).`);
  }
  return found;
}

export const CONTACT_TOOL_HANDLERS: Record<string, (company: Company, args: Record<string, unknown>) => Promise<unknown>> = {
  create_contact: createContact,
  update_contact: updateContact,
};
