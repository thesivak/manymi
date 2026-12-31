import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { contacts, invoiceItems, invoices, type Company, type Invoice } from "@/db/schema";
import { addDaysIso, isRealIsoDate } from "@/lib/domain/czech";
import { updateOrIssueDraft } from "@/lib/domain/documents";
import { formatCzk, resolveStoredCzkMinor, type PriceType, type SalesDocType } from "@/lib/domain/money";
import type { LineTaxCategory } from "@/lib/domain/tax";
import { normalizeCurrencyCode } from "@/lib/domain/bank-account-choice";
import {
  BANK_ACCOUNT_ARG_DESCRIPTION,
  BANK_ACCOUNT_PRIORITY_TEXT,
  bankAccountSummary,
  optionalBankAccountArg,
  resolveDocumentBankAccount,
  type BankAccountSelection,
} from "./bank-accounts";
import type { McpToolDef } from "./server";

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
    "currency (ISO 4217; kurz ČNB k DUZP se načte znovu, ceny položek zůstanou číselně stejné, jen v nové měně; bez bankAccount se účet vybere znovu v pořadí " +
    BANK_ACCOUNT_PRIORITY_TEXT +
    "), bankAccount (id / číslo účtu / IBAN účtu firmy, viz list_bank_accounts), variableSymbol (max. 10 číslic, prázdný = při vystavení se odvodí z čísla), constantSymbol (max. 4 číslice), specificSymbol (max. 10 číslic), " +
    "orderNumber, noteBefore, noteAfter, internalNote, dueDate (YYYY-MM-DD) nebo dueDays (od data vystavení), discountPercent, showQr " +
    "a items: úpravy existujících položek podle index (0 = první, pořadí jako v get_invoice) — description, quantity, unit, unitPrice (v měně dokladu). " +
    "Součty, DPH, přepočet do Kč a QR platba se přepočítají stejnou logikou jako při uložení konceptu v aplikaci. Doklad zůstane konceptem (nic se nevystaví ani neodešle).",
  inputSchema: {
    type: "object",
    properties: {
      invoiceId: { type: "string", description: "ID konceptu (z list_invoices / get_invoice / create_invoice)." },
      number: { type: "string", description: "Číslo konceptu (např. KONCEPT-F404D1AB)." },
      docType: { type: "string", enum: [...DOC_TYPES], description: "Volitelný typ dokladu pro vyhledání podle čísla." },
      currency: { type: "string", description: "Nová měna dokladu (ISO 4217, např. EUR). Přepočte kurz, součty a QR." },
      bankAccount: { type: "string", description: BANK_ACCOUNT_ARG_DESCRIPTION },
      variableSymbol: { type: "string", description: "Variabilní symbol, 0–10 číslic." },
      constantSymbol: { type: "string", description: "Konstantní symbol, 0–4 číslice." },
      specificSymbol: { type: "string", description: "Specifický symbol, 0–10 číslic." },
      orderNumber: { type: "string", description: "Číslo objednávky." },
      noteBefore: { type: "string", description: "Úvodní text nad položkami." },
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
          required: ["index"],
          properties: {
            index: { type: "integer", minimum: 0, description: "Pořadí položky od 0 (jako v get_invoice)." },
            description: { type: "string" },
            quantity: { type: "number", description: "Množství (nenulové)." },
            unit: { type: "string", description: "Měrná jednotka (ks, hod, den…)." },
            unitPrice: { type: "number", description: "Jednotková cena v měně dokladu (stejný typ ceny bez/s DPH jako položka)." },
          },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  },
};

const LOOKUP_KEYS = ["invoiceId", "number", "docType"] as const;
const CHANGE_KEYS = [
  "currency",
  "bankAccount",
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
const ITEM_KEYS = new Set(["index", "description", "quantity", "unit", "unitPrice"]);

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
  index: number;
  description?: string;
  quantityMilli?: number;
  unit?: string;
  unitPriceMinor?: number;
}

function parseItemPatches(raw: unknown): ItemPatch[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("Argument items musí být neprázdné pole úprav položek ({ index, … }).");
  }
  const seen = new Set<number>();
  return raw.map((entry, n) => {
    const label = `items[${n}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${label} musí být objekt.`);
    const it = entry as Record<string, unknown>;
    const unknown = Object.keys(it).filter((k) => !ITEM_KEYS.has(k));
    if (unknown.length > 0) {
      throw new Error(`${label}: neznámé pole ${unknown.join(", ")}. Povolené: ${[...ITEM_KEYS].join(", ")}.`);
    }
    if (typeof it.index !== "number" || !Number.isInteger(it.index) || it.index < 0) {
      throw new Error(`${label}: index musí být celé číslo od 0.`);
    }
    if (seen.has(it.index)) throw new Error(`${label}: položka s index ${it.index} je zadaná vícekrát.`);
    seen.add(it.index);
    const patch: ItemPatch = { index: it.index };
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
    if (Object.keys(patch).length === 1) {
      throw new Error(`${label}: zadejte alespoň jedno z description, quantity, unit, unitPrice.`);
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

export async function updateInvoiceDraft(company: Company, args: Record<string, unknown>) {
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
    if (!cur) throw new Error("Argument currency musí být třípísmenný kód ISO 4217 (např. CZK, EUR).");
    currencyArg = cur;
  }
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
  const itemPatches = parseItemPatches(args.items);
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

  const currentCurrency = existing.currency.trim().toUpperCase();
  const currencyChanged = currencyArg !== undefined && currencyArg !== currentCurrency;
  if (currencyChanged && (existing.relatedDocumentId || existing.proformaDeductionMinor > 0)) {
    throw new Error(
      `Doklad ${existing.number} je navázaný na zálohu nebo původní doklad a musí zůstat v měně ${currentCurrency}.`,
    );
  }

  // Účet: výslovný bankAccount; při změně měny bez něj nový výběr (výchozí odběratele > měna > výchozí).
  let bankAccountId: string | undefined;
  let chosenBank: ReturnType<typeof bankAccountSummary> | undefined;
  let bankAccountSelection: BankAccountSelection | undefined;
  if (bankRef !== undefined || currencyChanged) {
    let contactDefaultBankAccountId: string | null = null;
    if (bankRef === undefined && existing.contactId) {
      const [contact] = await db
        .select({ defaultBankAccountId: contacts.defaultBankAccountId })
        .from(contacts)
        .where(and(eq(contacts.id, existing.contactId), eq(contacts.companyId, company.id)));
      contactDefaultBankAccountId = contact?.defaultBankAccountId ?? null;
    }
    const picked = await resolveDocumentBankAccount(company, bankRef, {
      currency: currencyArg ?? currentCurrency,
      contactDefaultBankAccountId,
    });
    bankAccountSelection = picked.selection;
    if (picked.account) {
      bankAccountId = picked.account.id;
      chosenBank = bankAccountSummary(picked.account);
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
    for (const p of itemPatches) {
      if (p.index >= stored.length) {
        throw new Error(
          `Položka s index ${p.index} neexistuje (koncept má ${stored.length} ${stored.length === 1 ? "položku" : "položky"}, index 0–${stored.length - 1}).`,
        );
      }
    }
    const byIndex = new Map(itemPatches.map((p) => [p.index, p]));
    items = stored.map((it, i) => {
      const p = byIndex.get(i);
      return {
        description: p?.description ?? it.description,
        quantityMilli: p?.quantityMilli ?? it.quantityMilli,
        unit: p?.unit ?? it.unit,
        unitPriceMinor: p?.unitPriceMinor ?? it.unitPriceMinor,
        priceType: (it.priceType === "with_vat" ? "with_vat" : "without_vat") as PriceType,
        catalogItemId: it.catalogItemId,
        vatRate: it.vatRate,
        taxCategory: (it.taxCategory as LineTaxCategory) || undefined,
        pdpCode: it.pdpCode,
      };
    });
  }

  // Stejná doménová funkce jako uložení konceptu v aplikaci (PATCH /api/invoices/:id):
  // přepočet součtů, DPH, kurzu a QR, kontrola účtu firmy a souběžné změny.
  const updated = await updateOrIssueDraft({
    company,
    existing,
    actorLabel: "mcp",
    action: "update",
    // Nová měna: kurz ČNB k DUZP se načte znovu (doména), CZK = 1:1.
    ...(currencyChanged
      ? { currency: currencyArg, exchangeRateSource: currencyArg === "CZK" ? "czk" : "cnb" }
      : {}),
    bankAccountId,
    variableSymbol,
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
    ...draftSummary(inv!, rows, changed, chosenBank, updated.warnings),
    ...(bankAccountSelection ? { bankAccountSelection } : {}),
  };
}

function draftSummary(
  inv: Invoice,
  rows: Array<typeof invoiceItems.$inferSelect>,
  changed: readonly string[],
  chosenBank: ReturnType<typeof bankAccountSummary> | undefined,
  warnings: string[],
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
    noteAfter: inv.noteAfter,
    internalNote: inv.internalNote,
    currency: inv.currency,
    exchangeRate: inv.exchangeRate,
    exchangeRateAmount: inv.exchangeRateAmount,
    exchangeRateDate: inv.exchangeRateDate,
    bank: JSON.parse(inv.bankSnapshotJson),
    ...(chosenBank ? { bankAccount: chosenBank } : {}),
    items: rows.map((it, index) => ({
      index,
      description: it.description,
      quantity: it.quantityMilli / 1000,
      unit: it.unit,
      unitPrice: it.unitPriceMinor / 100,
      vatRate: it.vatRate,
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
