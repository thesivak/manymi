import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { contacts, invoiceItems, invoices, type Company, type Invoice } from "@/db/schema";
import { addDaysIso, isRealIsoDate } from "@/lib/domain/czech";
import { updateOrIssueDraft } from "@/lib/domain/documents";
import { formatCzk, resolveStoredCzkMinor, type PriceType, type SalesDocType } from "@/lib/domain/money";
import type { LineTaxCategory } from "@/lib/domain/tax";
import { describeVatClassifications, SALES_VAT_CLASSIFICATIONS } from "@/lib/domain/vat-classification";
import {
  bankCurrencyMismatch,
  chooseDocumentBankAccount,
  effectiveBankAccountSource,
  findAccountForSnapshot,
  trustedBankAccountSource,
  type StoredBankAccountSource,
} from "@/lib/domain/bank-account-choice";
import { loadSettlementNote } from "@/lib/domain/settlement-note";
import { asDocumentLanguage, DOCUMENT_LANGUAGES } from "@/lib/domain/document-language";
import { normalizeCurrencyCode, unsupportedCurrencyMessage } from "@/lib/domain/currencies";
import {
  BANK_ACCOUNT_ARG_DESCRIPTION,
  BANK_ACCOUNT_PRIORITY_TEXT,
  bankAccountSummary,
  findCompanyBankAccount,
  loadCompanyBankAccounts,
  optionalBankAccountArg,
  type BankAccountSelection,
} from "./bank-accounts";
import { parseLanguageArg } from "./contacts";
import { parseSalesVatClassification } from "./vat-classification";
import type { McpToolContext, McpToolDef } from "./server";

const DOC_TYPES = [
  "invoice",
  "proforma",
  "tax_document",
  "credit_note",
  "debit_note",
  "quote",
  "sales_receipt",
] as const satisfies readonly SalesDocType[];

const MAX_NOTE_CHARS = 5000;
const MAX_DESCRIPTION_CHARS = 1000;

export const UPDATE_INVOICE_DRAFT_TOOL: McpToolDef = {
  name: "update_invoice_draft",
  description:
    "Upraví KONCEPT vydaného dokladu (faktura, záloha, nabídka, prodejka, dobropis…). Vystavené ani stornované doklady upravit nejde (chyba; oprava = opravný doklad v aplikaci). " +
    "Doklad se určí podle invoiceId, nebo number (+ docType). Mění se jen zadaná pole, ostatní zůstávají: " +
    "currency (CZK nebo měna kurzovního lístku ČNB; kurz ČNB k DUZP se načte znovu, ceny položek zůstanou číselně stejné, jen v nové měně; " +
    "účet vybraný automaticky se vybere znovu v pořadí " +
    BANK_ACCOUNT_PRIORITY_TEXT +
    ", účet zvolený výslovně (v aplikaci nebo přes bankAccount) zůstane, dokud ho nezměníte), " +
    "bankAccount (id / číslo účtu / IBAN účtu firmy, viz list_bank_accounts), variableSymbol (max. 10 číslic, prázdný = při vystavení se odvodí z čísla; " +
    "u EUR se QR platba tvoří podle EPC/SEPA, které pole pro VS nemá, proto obsahuje číslo dokladu v textu platby), constantSymbol (max. 4 číslice), specificSymbol (max. 10 číslic), " +
    "language (cs / en: jazyk PDF a zákonných textů dokladu; částky, měna, účet, symboly ani texty položek se nezmění), " +
    "orderNumber, noteBefore, noteAfter, internalNote, dueDate (YYYY-MM-DD) nebo dueDays (od data vystavení), discountPercent, showQr " +
    "a items: úpravy existujících položek podle id (z get_invoice, doporučeno) nebo index (0 = první) — description, quantity, unit, unitPrice (v měně dokladu), vatClassification (členění DPH, null = podle režimu). " +
    "Volitelné expectedUpdatedAt (z get_invoice) odmítne úpravu, pokud se koncept mezitím změnil. " +
    "Záporné množství nebo cena jsou povolené jen na dobropisu (ne obojí na jedné položce). Doklad navázaný na zálohu nebo opravovaný doklad musí zůstat v jeho měně. " +
    "Úprava bez změny měny a DUZP ponechá uložený kurz. Úprava, která nemění výpočet (texty, účet, symboly, splatnost), ponechá uložené částky a položky a jen obnoví QR platbu; " +
    "jinak se součty, DPH, přepočet do Kč a QR přepočítají stejnou logikou jako při uložení konceptu v aplikaci. Popis dokladu převzatý z první položky se změní s ní. " +
    "Změna se zapíše do auditní stopy dokladu (včetně původních a nových platebních údajů a ID API klíče). Doklad zůstane konceptem (nic se nevystaví ani neodešle).",
  inputSchema: {
    type: "object",
    properties: {
      invoiceId: { type: "string", description: "ID konceptu (z list_invoices / get_invoice / create_invoice)." },
      number: { type: "string", description: "Číslo konceptu (např. KONCEPT-F404D1AB)." },
      docType: { type: "string", enum: [...DOC_TYPES], description: "Volitelný typ dokladu pro vyhledání podle čísla." },
      expectedUpdatedAt: {
        type: "string",
        description: "updatedAt konceptu z get_invoice; když se koncept mezitím změnil, úprava se odmítne.",
      },
      currency: {
        type: "string",
        description: "Nová měna dokladu (CZK nebo měna kurzovního lístku ČNB, např. EUR). Přepočte kurz, součty a QR.",
      },
      bankAccount: { type: "string", description: BANK_ACCOUNT_ARG_DESCRIPTION },
      language: { type: "string", enum: [...DOCUMENT_LANGUAGES], description: "Jazyk dokladu: cs nebo en." },
      variableSymbol: { type: "string", description: "Variabilní symbol, 0–10 číslic." },
      constantSymbol: { type: "string", description: "Konstantní symbol, 0–4 číslice." },
      specificSymbol: { type: "string", description: "Specifický symbol, 0–10 číslic." },
      orderNumber: { type: "string", description: "Číslo objednávky." },
      noteBefore: { type: "string", description: "Úvodní text nad položkami. Větu o vyúčtování zálohy (settlementNote) doplňuje aplikace zvlášť." },
      noteAfter: { type: "string", description: "Text pod položkami." },
      internalNote: { type: "string", description: "Interní poznámka (netiskne se)." },
      dueDate: { type: "string", format: "date", description: "Datum splatnosti YYYY-MM-DD (nejdříve datum vystavení)." },
      dueDays: { type: "integer", minimum: 0, maximum: 365, description: "Splatnost ve dnech od data vystavení (místo dueDate)." },
      discountPercent: { type: "integer", minimum: 0, maximum: 100, description: "Sleva na celý doklad v %." },
      showQr: { type: "boolean", description: "Tisknout QR platbu (SPAYD / SEPA QR)." },
      items: {
        type: "array",
        minItems: 1,
        description: "Úpravy existujících položek. Neuvedené položky ani pole se nemění.",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "ID položky z get_invoice (stabilní, doporučeno)." },
            index: { type: "integer", minimum: 0, description: "Pořadí položky od 0 (jako v get_invoice), místo id." },
            description: { type: "string" },
            quantity: { type: "number", description: "Množství (kladné; záporné smí být jen na dobropisu)." },
            unit: { type: "string", description: "Měrná jednotka (ks, hod, den…)." },
            unitPrice: { type: "number", description: "Jednotková cena v měně dokladu (stejný typ ceny bez/s DPH jako položka); nezáporná, záporná smí být jen na dobropisu." },
            vatClassification: {
              type: ["string", "null"],
              enum: [...SALES_VAT_CLASSIFICATIONS.map((c) => c.code), null],
              description: `Členění DPH (jen plátce a identifikovaná osoba); null = určit při vystavení podle režimu. Kódy: ${describeVatClassifications("sale")}.`,
            },
          },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  },
};

const LOOKUP_KEYS = ["invoiceId", "number", "docType", "expectedUpdatedAt"] as const;
const CHANGE_KEYS = [
  "currency",
  "bankAccount",
  "language",
  "variableSymbol",
  "constantSymbol",
  "specificSymbol",
  "orderNumber",
  "noteBefore",
  "noteAfter",
  "internalNote",
  "dueDate",
  "dueDays",
  "discountPercent",
  "showQr",
  "items",
] as const;
const ITEM_KEYS = new Set(["id", "index", "description", "quantity", "unit", "unitPrice", "vatClassification"]);

function text(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new Error(`Argument ${key} musí být text.`);
  if (v.length > max) throw new Error(`Argument ${key} smí mít nejvýše ${max} znaků.`);
  return v;
}

function digits(args: Record<string, unknown>, key: string, maxDigits: number): string | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new Error(`Argument ${key} musí být text s číslicemi.`);
  const trimmed = v.trim();
  if (!new RegExp(`^\\d{0,${maxDigits}}$`).test(trimmed)) {
    throw new Error(`Argument ${key} smí obsahovat jen číslice, nejvýše ${maxDigits}.`);
  }
  return trimmed;
}

interface ItemPatch {
  ref: { id: string } | { index: number };
  description?: string;
  quantityMilli?: number;
  unit?: string;
  unitPriceMinor?: number;
  vatClassification?: string | null;
}

function parseItemPatches(company: Company, raw: unknown): ItemPatch[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("Argument items musí být neprázdné pole úprav položek ({ index, … }).");
  }
  const seen = new Set<string>();
  return raw.map((entry, n) => {
    const label = `items[${n}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${label} musí být objekt.`);
    const it = entry as Record<string, unknown>;
    const unknown = Object.keys(it).filter((k) => !ITEM_KEYS.has(k));
    if (unknown.length > 0) {
      throw new Error(`${label}: neznámé pole ${unknown.join(", ")}. Povolené: ${[...ITEM_KEYS].join(", ")}.`);
    }
    if ((it.id !== undefined) === (it.index !== undefined)) {
      throw new Error(`${label}: zadejte právě jedno z id (doporučeno) nebo index.`);
    }
    let ref: ItemPatch["ref"];
    if (it.id !== undefined) {
      if (typeof it.id !== "string" || !it.id.trim()) throw new Error(`${label}: id musí být neprázdný text.`);
      ref = { id: it.id.trim() };
    } else {
      if (typeof it.index !== "number" || !Number.isInteger(it.index) || it.index < 0) {
        throw new Error(`${label}: index musí být celé číslo od 0.`);
      }
      ref = { index: it.index };
    }
    const key = "id" in ref ? `id:${ref.id}` : `index:${ref.index}`;
    if (seen.has(key)) throw new Error(`${label}: stejná položka je zadaná vícekrát.`);
    seen.add(key);
    const patch: ItemPatch = { ref };
    if (it.description !== undefined) {
      if (typeof it.description !== "string" || !it.description.trim()) {
        throw new Error(`${label}: description musí být neprázdný text.`);
      }
      if (it.description.length > MAX_DESCRIPTION_CHARS) {
        throw new Error(`${label}: description smí mít nejvýše ${MAX_DESCRIPTION_CHARS} znaků.`);
      }
      patch.description = it.description.trim();
    }
    if (it.quantity !== undefined) {
      if (typeof it.quantity !== "number" || !Number.isFinite(it.quantity)) {
        throw new Error(`${label}: quantity musí být číslo.`);
      }
      const milli = Math.round(it.quantity * 1000);
      // Znaménko podle typu dokladu (záporné jen dobropis) hlídá doména společně s aplikací.
      if (milli === 0) throw new Error(`${label}: quantity nesmí být nula.`);
      if (!Number.isSafeInteger(milli) || Math.abs(it.quantity * 1000 - milli) > 1e-6) {
        throw new Error(`${label}: quantity smí mít nejvýše 3 desetinná místa.`);
      }
      patch.quantityMilli = milli;
    }
    if (it.unit !== undefined) {
      if (typeof it.unit !== "string" || !it.unit.trim()) throw new Error(`${label}: unit musí být neprázdný text.`);
      patch.unit = it.unit.trim();
    }
    if (it.unitPrice !== undefined) {
      if (typeof it.unitPrice !== "number" || !Number.isFinite(it.unitPrice)) {
        throw new Error(`${label}: unitPrice musí být číslo.`);
      }
      const minor = Math.round(it.unitPrice * 100);
      if (!Number.isSafeInteger(minor) || Math.abs(it.unitPrice * 100 - minor) > 1e-6) {
        throw new Error(`${label}: unitPrice smí mít nejvýše 2 desetinná místa.`);
      }
      patch.unitPriceMinor = minor;
    }
    if (it.vatClassification !== undefined) {
      patch.vatClassification = parseSalesVatClassification(company, it.vatClassification, label);
    }
    if (Object.keys(patch).length === 1) {
      throw new Error(`${label}: zadejte alespoň jedno z description, quantity, unit, unitPrice, vatClassification.`);
    }
    return patch;
  });
}

async function findDocument(company: Pick<Company, "id">, args: Record<string, unknown>): Promise<Invoice> {
  const invoiceId = args.invoiceId;
  const number = args.number;
  if (invoiceId !== undefined && typeof invoiceId !== "string") throw new Error("Argument invoiceId musí být text.");
  if (number !== undefined && typeof number !== "string") throw new Error("Argument number musí být text.");
  const id = typeof invoiceId === "string" ? invoiceId.trim() : "";
  const num = typeof number === "string" ? number.trim() : "";
  if ((id ? 1 : 0) + (num ? 1 : 0) !== 1) throw new Error("Zadejte právě jedno z invoiceId nebo number.");
  let docType: SalesDocType | undefined;
  if (args.docType !== undefined) {
    if (typeof args.docType !== "string" || !(DOC_TYPES as readonly string[]).includes(args.docType)) {
      throw new Error(`Neplatný docType. Povolené: ${DOC_TYPES.join(", ")}.`);
    }
    docType = args.docType as SalesDocType;
  }
  const matches = await db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, company.id),
        id ? eq(invoices.id, id) : eq(invoices.number, num),
        ...(docType ? [eq(invoices.docType, docType)] : []),
      ),
    );
  // Doklad jiné firmy hlásíme stejně jako neexistující.
  if (matches.length === 0) throw new Error("Doklad nebyl nalezen.");
  if (matches.length > 1) {
    throw new Error(
      `Číslo ${num} odpovídá více dokladům (${matches.map((m) => m.docType).join(", ")}). Zadejte invoiceId nebo docType.`,
    );
  }
  return matches[0]!;
}

export async function updateInvoiceDraft(
  company: Company,
  args: Record<string, unknown>,
  context: McpToolContext = {},
) {
  const allowed = new Set<string>([...LOOKUP_KEYS, ...CHANGE_KEYS]);
  const unknown = Object.keys(args).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`Neznámý argument: ${unknown.join(", ")}. Povolené: ${[...allowed].join(", ")}.`);
  }

  // Validace všech vstupů ještě před dotazem do DB.
  const bankRef = optionalBankAccountArg(args);
  let currencyArg: string | undefined;
  if (args.currency !== undefined) {
    const cur = typeof args.currency === "string" ? normalizeCurrencyCode(args.currency) : null;
    if (!cur) throw new Error(unsupportedCurrencyMessage(typeof args.currency === "string" ? args.currency : ""));
    currencyArg = cur;
  }
  if (args.expectedUpdatedAt !== undefined && (typeof args.expectedUpdatedAt !== "string" || !args.expectedUpdatedAt.trim())) {
    throw new Error("Argument expectedUpdatedAt musí být neprázdný text (updatedAt z get_invoice).");
  }
  const language = args.language === undefined ? undefined : parseLanguageArg(args.language);
  const variableSymbol = digits(args, "variableSymbol", 10);
  const constantSymbol = digits(args, "constantSymbol", 4);
  const specificSymbol = digits(args, "specificSymbol", 10);
  const orderNumberRaw = text(args, "orderNumber", 100);
  const noteBefore = text(args, "noteBefore", MAX_NOTE_CHARS);
  const noteAfter = text(args, "noteAfter", MAX_NOTE_CHARS);
  const internalNote = text(args, "internalNote", MAX_NOTE_CHARS);
  if (args.dueDate !== undefined && args.dueDays !== undefined) {
    throw new Error("Zadejte buď dueDate, nebo dueDays — ne obojí.");
  }
  if (args.dueDate !== undefined && (typeof args.dueDate !== "string" || !isRealIsoDate(args.dueDate))) {
    throw new Error("Argument dueDate musí být platné datum ve tvaru YYYY-MM-DD.");
  }
  if (
    args.dueDays !== undefined &&
    (typeof args.dueDays !== "number" || !Number.isInteger(args.dueDays) || args.dueDays < 0 || args.dueDays > 365)
  ) {
    throw new Error("Argument dueDays musí být celé číslo v rozsahu 0–365.");
  }
  if (
    args.discountPercent !== undefined &&
    (typeof args.discountPercent !== "number" ||
      !Number.isInteger(args.discountPercent) ||
      args.discountPercent < 0 ||
      args.discountPercent > 100)
  ) {
    throw new Error("Argument discountPercent musí být celé číslo v rozsahu 0–100.");
  }
  if (args.showQr !== undefined && typeof args.showQr !== "boolean") {
    throw new Error("Argument showQr musí být true nebo false.");
  }
  const itemPatches = parseItemPatches(company, args.items);
  const changed = CHANGE_KEYS.filter((k) => args[k] !== undefined);
  if (changed.length === 0) {
    throw new Error(`Zadejte alespoň jednu změnu: ${CHANGE_KEYS.join(", ")}.`);
  }

  const existing = await findDocument(company, args);
  if (existing.status !== "draft") {
    const state = existing.status === "cancelled" ? "stornovaný" : "vystavený";
    throw new Error(
      `Doklad ${existing.number} je ${state} (status ${existing.status}), upravit lze jen koncept. Vystavený doklad se opravuje opravným daňovým dokladem (dobropis / vrubopis) v aplikaci.`,
    );
  }
  if (typeof args.expectedUpdatedAt === "string" && args.expectedUpdatedAt.trim() !== existing.updatedAt) {
    throw new Error(
      `Koncept ${existing.number} se mezitím změnil (updatedAt ${existing.updatedAt}). Načtěte ho znovu přes get_invoice a úpravu zopakujte.`,
    );
  }

  const currentCurrency = existing.currency.trim().toUpperCase();
  const currencyChanged = currencyArg !== undefined && currencyArg !== currentCurrency;

  // Účet: výslovný bankAccount vyhrává. Při změně měny bez něj se znovu vybere jen účet zvolený
  // automaticky (stejné pravidlo jako editor v aplikaci); výslovně zvolený účet zůstává.
  let bankAccountId: string | undefined;
  let bankAccountSource: StoredBankAccountSource | undefined;
  let chosenBank: ReturnType<typeof bankAccountSummary> | undefined;
  let bankAccountSelection: BankAccountSelection | "kept" | undefined;
  const warnings: string[] = [];
  if (bankRef !== undefined) {
    const account = await findCompanyBankAccount(company, bankRef);
    bankAccountId = account.id;
    bankAccountSource = "explicit";
    bankAccountSelection = "explicit";
    chosenBank = bankAccountSummary(account);
    const mismatch = bankCurrencyMismatch(account, "explicit", currencyArg ?? currentCurrency);
    if (mismatch) warnings.push(mismatch);
  } else if (currencyChanged) {
    let contactDefaultBankAccountId: string | null = null;
    if (existing.contactId) {
      const [contact] = await db
        .select({ defaultBankAccountId: contacts.defaultBankAccountId })
        .from(contacts)
        .where(and(eq(contacts.id, existing.contactId), eq(contacts.companyId, company.id)));
      contactDefaultBankAccountId = contact?.defaultBankAccountId ?? null;
    }
    const accounts = await loadCompanyBankAccounts(company.id);
    const current = findAccountForSnapshot(accounts, JSON.parse(existing.bankSnapshotJson || "{}"));
    const source = effectiveBankAccountSource(accounts, {
      stored: trustedBankAccountSource(existing),
      currentAccountId: current?.id,
      currency: currentCurrency,
      contactDefaultBankAccountId,
    });
    if (source === "explicit") {
      bankAccountSelection = "kept";
      const mismatch = current ? bankCurrencyMismatch(current, "explicit", currencyArg ?? currentCurrency) : null;
      if (mismatch) warnings.push(`${mismatch} Zůstává beze změny, jiný účet nastavíte parametrem bankAccount.`);
    } else {
      const picked = chooseDocumentBankAccount(accounts, {
        currency: currencyArg ?? currentCurrency,
        contactDefaultBankAccountId,
      });
      bankAccountSelection = picked.selection;
      if (picked.account) {
        bankAccountId = picked.account.id;
        bankAccountSource = picked.selection === "none" ? undefined : (picked.selection as StoredBankAccountSource);
        chosenBank = bankAccountSummary(picked.account);
        const mismatch = bankCurrencyMismatch(picked.account, picked.selection, currencyArg ?? currentCurrency);
        if (mismatch) warnings.push(mismatch);
      }
    }
  }

  let dueDate: string | undefined;
  if (typeof args.dueDate === "string") dueDate = args.dueDate;
  if (typeof args.dueDays === "number") dueDate = addDaysIso(existing.issueDate, args.dueDays);
  if (dueDate && dueDate < existing.issueDate) {
    throw new Error(`Datum splatnosti ${dueDate} nesmí být dříve než datum vystavení ${existing.issueDate}.`);
  }

  let items: Parameters<typeof updateOrIssueDraft>[0]["items"];
  if (itemPatches) {
    const stored = await db
      .select()
      .from(invoiceItems)
      .where(eq(invoiceItems.invoiceId, existing.id))
      .orderBy(asc(invoiceItems.position));
    const byItemId = new Map<string, ItemPatch>();
    for (const p of itemPatches) {
      if ("index" in p.ref) {
        if (p.ref.index >= stored.length) {
          throw new Error(
            `Položka s index ${p.ref.index} neexistuje (koncept má ${stored.length} ${stored.length === 1 ? "položku" : "položky"}, index 0–${stored.length - 1}).`,
          );
        }
        const target = stored[p.ref.index]!;
        if (byItemId.has(target.id)) throw new Error(`Položka ${target.id} je zadaná vícekrát (přes id i index).`);
        byItemId.set(target.id, p);
      } else {
        const id = p.ref.id;
        if (!stored.some((it) => it.id === id)) {
          throw new Error(`Položka s id ${id} na konceptu není. Aktuální položky vrátí get_invoice.`);
        }
        if (byItemId.has(id)) throw new Error(`Položka ${id} je zadaná vícekrát (přes id i index).`);
        byItemId.set(id, p);
      }
    }
    items = stored.map((it) => {
      const p = byItemId.get(it.id);
      return {
        id: it.id,
        description: p?.description ?? it.description,
        quantityMilli: p?.quantityMilli ?? it.quantityMilli,
        unit: p?.unit ?? it.unit,
        unitPriceMinor: p?.unitPriceMinor ?? it.unitPriceMinor,
        priceType: (it.priceType === "with_vat" ? "with_vat" : "without_vat") as PriceType,
        catalogItemId: it.catalogItemId,
        vatRate: it.vatRate,
        taxCategory: (it.taxCategory as LineTaxCategory) || undefined,
        pdpCode: it.pdpCode,
        vatClassification: p?.vatClassification !== undefined ? p.vatClassification : it.vatClassification,
      };
    });
  }

  // Stejná doménová funkce jako uložení konceptu v aplikaci (PATCH /api/invoices/:id):
  // přepočet součtů, DPH, kurzu a QR, kontrola účtu firmy a souběžné změny.
  const updated = await updateOrIssueDraft({
    company,
    existing,
    expectedUpdatedAt: typeof args.expectedUpdatedAt === "string" ? args.expectedUpdatedAt.trim() : undefined,
    actorLabel: "mcp",
    actorApiKeyId: context.apiKeyId ?? null,
    action: "update",
    // Nová měna: kurz ČNB k DUZP se načte znovu (doména), CZK = 1:1.
    ...(currencyChanged
      ? { currency: currencyArg, exchangeRateSource: currencyArg === "CZK" ? "czk" : "cnb" }
      : {}),
    bankAccountId,
    bankAccountSource,
    printLanguage: language,
    variableSymbol,
    variableSymbolSource: variableSymbol !== undefined ? "explicit" : undefined,
    constantSymbol,
    specificSymbol,
    orderNumber: orderNumberRaw?.trim(),
    noteBefore,
    noteAfter,
    internalNote,
    dueDate,
    discountPercent: args.discountPercent as number | undefined,
    showQr: args.showQr as boolean | undefined,
    items,
  });

  const [inv] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, updated.id), eq(invoices.companyId, company.id)));
  const rows = await db
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, updated.id))
    .orderBy(asc(invoiceItems.position));
  return {
    ...draftSummary(inv!, rows, changed, chosenBank, [...warnings, ...updated.warnings], await loadSettlementNote(db, inv!)),
    ...(bankAccountSelection ? { bankAccountSelection } : {}),
  };
}

function draftSummary(
  inv: Invoice,
  rows: Array<typeof invoiceItems.$inferSelect>,
  changed: readonly string[],
  chosenBank: ReturnType<typeof bankAccountSummary> | undefined,
  warnings: string[],
  settlementNote: string,
) {
  const fx = {
    currency: inv.currency,
    exchangeRate: inv.exchangeRate,
    exchangeRateAmount: inv.exchangeRateAmount,
    exchangeRateMilli: inv.exchangeRateMilli,
    exchangeRateSource: inv.exchangeRateSource,
  };
  return {
    ok: true,
    id: inv.id,
    docType: inv.docType,
    number: inv.number,
    status: inv.status,
    language: asDocumentLanguage(inv.printLanguage) ?? "cs",
    updatedAt: inv.updatedAt,
    changed,
    issueDate: inv.issueDate,
    duzp: inv.duzp,
    dueDate: inv.dueDate,
    variableSymbol: inv.variableSymbol,
    constantSymbol: inv.constantSymbol,
    specificSymbol: inv.specificSymbol,
    orderNumber: inv.orderNumber,
    discountPercent: inv.discountPercent,
    showQr: inv.showQr,
    noteBefore: inv.noteBefore,
    ...(settlementNote ? { settlementNote } : {}),
    noteAfter: inv.noteAfter,
    internalNote: inv.internalNote,
    currency: inv.currency,
    exchangeRate: inv.exchangeRate,
    exchangeRateAmount: inv.exchangeRateAmount,
    exchangeRateDate: inv.exchangeRateDate,
    bank: JSON.parse(inv.bankSnapshotJson),
    bankAccountSource: inv.bankAccountSource,
    ...(chosenBank ? { bankAccount: chosenBank } : {}),
    items: rows.map((it, index) => ({
      id: it.id,
      index,
      description: it.description,
      quantity: it.quantityMilli / 1000,
      unit: it.unit,
      unitPrice: it.unitPriceMinor / 100,
      vatRate: it.vatRate,
      vatClassification: it.vatClassification,
      subtotal: it.subtotalMinor / 100,
      total: it.totalMinor / 100,
    })),
    subtotal: inv.subtotalMinor / 100,
    vatTotal: inv.vatTotalMinor / 100,
    total: inv.totalMinor / 100,
    totalCzk: resolveStoredCzkMinor({ ...fx, minor: inv.totalMinor, storedCzkMinor: inv.totalCzkMinor }) / 100,
    formattedTotal: formatCzk(inv.totalMinor, { currency: inv.currency }),
    spaydString: inv.spaydString,
    warnings,
    pdfPath: `/api/invoices/${inv.id}/pdf`,
  };
}
