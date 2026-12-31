import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { contacts, type Company, type Contact } from "@/db/schema";
import { lookupAresByIco } from "@/lib/domain/ares";
import { ContactDefaultsError, resolveContactDefaults, updateContactRow } from "@/lib/domain/contact-defaults";
import { dicKey, icoKey, resolveContact } from "@/lib/domain/contact-identity";
import { normalizeDic, validateDic } from "@/lib/domain/czech";
import { DOCUMENT_LANGUAGES, asDocumentLanguage, type DocumentLanguage } from "@/lib/domain/document-language";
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
  language: {
    type: ["string", "null"],
    enum: [...DOCUMENT_LANGUAGES, null],
    description: "Výchozí jazyk dokladů odběratele: cs (čeština) nebo en (angličtina). null = čeština.",
  },
  defaultDueDays: { type: ["integer", "null"], minimum: 0, maximum: 365, description: "Výchozí splatnost ve dnech (null = podle firmy)." },
  defaultCurrency: {
    type: ["string", "null"],
    description: "Výchozí měna dokladů pro odběratele (CZK nebo měna kurzovního lístku ČNB, např. EUR). null nebo prázdné = bez výchozí měny.",
  },
  defaultBankAccount: {
    type: ["string", "null"],
    description:
      "Výchozí účet firmy, na který odběratel platí: id, číslo účtu nebo IBAN z list_bank_accounts. Je-li zadaná i výchozí měna, musí být účet v ní; bez ní určuje měnu nových dokladů měna účtu. null nebo prázdné = bez výchozího účtu.",
  },
} as const;

const DEFAULTS_NOTE =
  "create_invoice pro tento kontakt (contactId, nebo shoda IČO / DIČ) bez currency a bankAccount použije výchozí měnu (jinak měnu výchozího účtu) a účet kontaktu, bez language jazyk kontaktu; na dokladu je lze vždy přepsat.";

export const CONTACT_TOOLS: McpToolDef[] = [
  {
    name: "create_contact",
    description:
      "Založí odběratele v adresáři firmy včetně volitelné výchozí měny (defaultCurrency), výchozího účtu firmy (defaultBankAccount) a jazyka dokladů (language). " +
      "S českým IČO bez názvu se údaje načtou z ARES. Odběratele se stejným IČO nebo DIČ odmítne (použijte update_contact). " +
      DEFAULTS_NOTE,
    inputSchema: { type: "object", properties: FIELD_PROPS, additionalProperties: false },
  },
  {
    name: "update_contact",
    description:
      "Upraví odběratele v adresáři firmy (contactId z list_contacts). Mění se jen zadaná pole, včetně výchozí měny (defaultCurrency), výchozího účtu firmy (defaultBankAccount) a jazyka dokladů (language); null je vymaže. " +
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
  language?: DocumentLanguage | null;
}

/** Argument `language` (create_invoice, update_invoice_draft, kontakty): přesně cs nebo en. */
export function parseLanguageArg(raw: unknown): DocumentLanguage {
  const lang = typeof raw === "string" ? asDocumentLanguage(raw) : null;
  if (!lang) throw new Error(`Neplatný argument language. Povolené: ${DOCUMENT_LANGUAGES.join(", ")}.`);
  return lang;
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
  if (args.language !== undefined) {
    out.language = args.language === null ? null : parseLanguageArg(args.language);
  }
  for (const key of ["defaultCurrency", "defaultBankAccount"] as const) {
    const v = args[key];
    if (v === undefined) continue;
    if (v !== null && typeof v !== "string") throw new Error(`Argument ${key} musí být text nebo null.`);
    out[key] = v === null || !v.trim() ? null : v.trim();
  }
  return out;
}

async function resolveDefaults(company: Pick<Company, "id">, p: ParsedContactArgs) {
  let defaultBankAccountId: string | null | undefined;
  if (p.defaultBankAccount !== undefined) {
    defaultBankAccountId =
      p.defaultBankAccount === null ? null : (await findCompanyBankAccount(company, p.defaultBankAccount)).id;
  }
  try {
    return await resolveContactDefaults(company.id, { defaultCurrency: p.defaultCurrency, defaultBankAccountId });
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
    language: asDocumentLanguage(c.defaultLanguage),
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
    defaultLanguage: p.language ?? null,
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

  const defaultBankAccountId =
    typeof p.defaultBankAccount === "string"
      ? (await findCompanyBankAccount(company, p.defaultBankAccount)).id
      : p.defaultBankAccount;
  let row: Contact | null;
  try {
    row = await updateContactRow(company.id, contactId, {
      ...p.text,
      ...(p.vatPayer !== undefined ? { vatPayer: p.vatPayer } : {}),
      ...(p.defaultDueDays !== undefined ? { defaultDueDays: p.defaultDueDays } : {}),
      ...(p.defaultCurrency !== undefined ? { defaultCurrency: p.defaultCurrency } : {}),
      ...(defaultBankAccountId !== undefined ? { defaultBankAccountId } : {}),
      ...(p.language !== undefined ? { defaultLanguage: p.language } : {}),
    });
  } catch (err) {
    if (err instanceof ContactDefaultsError) throw new Error(err.message);
    throw err;
  }
  if (!row) throw new Error("Kontakt nebyl nalezen.");
  return { ok: true, changed: changes, contact: await contactSummary(company, row) };
}

/**
 * Kontakt pro nový doklad podle společného pravidla `resolveContact` (stejné v doméně i editoru).
 * Cizí contactId, rozpor údajů i víc možných kontaktů je chyba; bez shody null (doklad bez vazby).
 */
export async function resolveInvoiceContact(
  company: Pick<Company, "id">,
  params: { contactId?: string; name?: string; ico?: string; dic?: string },
): Promise<{ contact: Contact | null; match: "explicit" | "ico" | "dic" | "none" }> {
  if (!params.contactId && !icoKey(params.ico) && !dicKey(params.dic)) return { contact: null, match: "none" };
  const rows = await db.select().from(contacts).where(eq(contacts.companyId, company.id));
  if (params.contactId && !rows.some((c) => c.id === params.contactId)) {
    throw new Error("Kontakt (contactId) nebyl v adresáři firmy nalezen. Zjistěte ho přes list_contacts.");
  }
  const found = resolveContact(rows, { name: params.name, ico: params.ico, dic: params.dic }, params.contactId);
  switch (found.kind) {
    case "match":
      return { contact: found.contact, match: found.by };
    case "none":
      return { contact: null, match: "none" };
    case "ambiguous":
      throw new Error(`${found.message} Zadejte contactId jednoho z nich.`);
    case "conflict":
      throw new Error(
        params.contactId
          ? `${found.message} Pošlete buď contactId, nebo údaje jiného odběratele, ne obojí v rozporu.`
          : `${found.message} Opravte IČO / DIČ, nebo upravte kontakt v adresáři (update_contact).`,
      );
  }
}

/** Obsluha nástroje s kontakty, nebo undefined (jen vlastní názvy, ne zděděné jako `toString`). */
export function contactToolHandler(
  name: string,
): ((company: Company, args: Record<string, unknown>) => Promise<unknown>) | undefined {
  switch (name) {
    case "create_contact":
      return createContact;
    case "update_contact":
      return updateContact;
    default:
      return undefined;
  }
}
