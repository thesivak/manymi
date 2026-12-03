import { czechAccountToIban, extractVariableSymbol, todayIso } from "@/lib/domain/czech";
import { advanceRecurringDate } from "@/lib/domain/recurring";
import {
  mapPaymentMethod,
  normalizeCurrency,
  normalizeDateIso,
  toMilli,
  toMinor,
  type ImportBankAccount,
  type ImportBankTransaction,
  type ImportCashRegister,
  type ImportCashVoucher,
  type ImportCatalogItem,
  type ImportCompany,
  type ImportContact,
  type ImportInvoice,
  type ImportLineItem,
  type ImportPartySnapshot,
  type ImportPayment,
  type ImportPurchase,
  type ImportRecurringInvoice,
  type ImportSequence,
  type ManymiImportBundle,
} from "./bundle";

const IDOKLAD_TOKEN_URL = "https://identity.idoklad.cz/server/connect/token";
const IDOKLAD_API_BASE = "https://api.idoklad.cz/v3";

export interface IdokladApiCredentials {
  clientId: string;
  clientSecret: string;
}

export interface IdokladApiFetchOptions {
  includePurchases?: boolean;
  includeBankStatements?: boolean;
  includeCash?: boolean;
}

// Generic record helper for untyped API payloads
type Rec = Record<string, unknown>;

function str(v: unknown, fallback = ""): string {
  return v == null ? fallback : String(v).trim();
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(v: unknown, fallback = false): boolean {
  if (typeof v === "boolean") return v;
  return fallback;
}

function asRec(v: unknown): Rec {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
}

function asArr(v: unknown): Rec[] {
  return Array.isArray(v) ? (v as Rec[]) : [];
}

type IdokladMaskToken =
  | { kind: "literal"; text: string; unknownToken?: boolean }
  | { kind: "year"; digits: 2 | 4 }
  | { kind: "month" }
  | { kind: "counter"; length: number };

function classifyIdokladMaskToken(body: string): IdokladMaskToken | null {
  if (/^R{4}$/i.test(body)) return { kind: "year", digits: 4 };
  if (/^R{2}$/i.test(body)) return { kind: "year", digits: 2 };
  if (/^M{2}$/i.test(body)) return { kind: "month" };
  if (/^C+$|^N+$/i.test(body)) return { kind: "counter", length: body.length };
  return null;
}

/**
 * Tokenizes an iDoklad mask. Braces are token delimiters ("{RRRR}{CCCC}"), never literal text;
 * text outside braces (e.g. "PR", "Z9", "-", "/") is literal. Unknown braced content is kept as
 * a literal without its braces (and flagged).
 */
function tokenizeBracedIdokladMask(fmt: string): IdokladMaskToken[] {
  const tokens: IdokladMaskToken[] = [];
  const literal = (text: string) => text.replace(/[{}]/g, "");
  const re = /\{([^{}]*)\}?/g;
  let last = 0;
  for (const m of fmt.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) tokens.push({ kind: "literal", text: literal(fmt.slice(last, idx)) });
    const body = m[1].trim();
    tokens.push(
      classifyIdokladMaskToken(body) ?? { kind: "literal", text: literal(body), unknownToken: true },
    );
    last = idx + m[0].length;
  }
  if (last < fmt.length) tokens.push({ kind: "literal", text: literal(fmt.slice(last)) });
  return tokens;
}

/**
 * Finds the counter of a legacy mask. Candidates are the C/N runs after the last year (R) run.
 * A run is "standalone" when it is delimited by non-letters, the mask boundaries, or directly
 * follows the year (optionally via an "MM" month), so letters inside words such as "CN" or "FN"
 * are not mistaken for the counter ("RRRR-CCC-CN" → counter "CCC", suffix "-CN"). The longest
 * standalone run wins; without one, the longest run after the year is used.
 */
function findLegacyCounter(fmt: string): { index: number; length: number } | null {
  const yearRuns = [...fmt.matchAll(/R{2,}/gi)];
  const lastYear = yearRuns[yearRuns.length - 1];
  const yearEnd = lastYear?.index != null ? lastYear.index + lastYear[0].length : 0;

  const candidatesFrom = (from: number) =>
    [...fmt.slice(from).matchAll(/C+|N+/gi)].map((m) => ({
      index: from + (m.index ?? 0),
      length: m[0].length,
    }));
  let candidates = candidatesFrom(yearEnd);
  if (!candidates.length && yearEnd > 0) candidates = candidatesFrom(0);
  if (!candidates.length) return null;

  const isLetter = (ch: string | undefined) => ch != null && /\p{L}/u.test(ch);
  const standalone = candidates.filter(({ index, length }) => {
    const leftOk =
      !isLetter(fmt[index - 1]) ||
      (yearEnd > 0 && /^[^\p{L}]*(?:M{2}[^\p{L}]*)?$/iu.test(fmt.slice(yearEnd, index)));
    return leftOk && !isLetter(fmt[index + length]);
  });
  const pool = standalone.length ? standalone : candidates;
  return pool.reduce((best, c) => (c.length > best.length ? c : best));
}

/**
 * Legacy brace-free masks ("RRRRCCCC", "Z9RRRRCCCC", "FV-RRRR-CCCC", "RRRR-FV-CCCC"): the year is
 * the last R run before the counter (its final four or two letters, so prefixes such as "PR" or
 * "MR" stay literal). Everything between them is literal, except an exact "MM" run, which is the
 * month. Text after the counter is kept as a suffix literal (and flagged by the caller).
 */
function tokenizeLegacyIdokladMask(fmt: string): IdokladMaskToken[] {
  const counter = findLegacyCounter(fmt);
  const head = counter ? fmt.slice(0, counter.index) : fmt;
  const suffix = counter ? fmt.slice(counter.index + counter.length) : "";
  const counterTokens: IdokladMaskToken[] = counter
    ? [{ kind: "counter", length: counter.length }, ...(suffix ? [{ kind: "literal" as const, text: suffix }] : [])]
    : [];

  const runs = [...head.matchAll(/R{2,}/gi)];
  const run = runs[runs.length - 1];
  if (!run || run.index == null) {
    return [{ kind: "literal", text: head }, ...counterTokens];
  }
  const digits: 2 | 4 = run[0].length >= 4 ? 4 : 2;
  const yearStart = run.index + run[0].length - digits;
  const between = head.slice(run.index + run[0].length);
  const month = between.match(/(?<!M)MM(?!M)/i);
  const middle: IdokladMaskToken[] =
    month && month.index != null
      ? [
          { kind: "literal", text: between.slice(0, month.index) },
          { kind: "month" },
          { kind: "literal", text: between.slice(month.index + 2) },
        ]
      : [{ kind: "literal", text: between }];
  return [
    { kind: "literal", text: head.slice(0, yearStart) },
    { kind: "year", digits },
    ...middle,
    ...counterTokens,
  ];
}

/** Joins two literals, collapsing a punctuation character duplicated at the seam ("-" + "-9" → "-9"). */
function joinAroundDroppedToken(left: string, right: string): string {
  const l = left.at(-1);
  if (l && l === right[0] && /[^\p{L}\p{N}]/u.test(l)) return left + right.slice(1);
  return left + right;
}

export interface ParsedIdokladNumberFormat {
  prefix: string;
  separator: string;
  padding: number;
  /** Set when Manymi's `${prefix}${year}${separator}${counter}` cannot reproduce the mask exactly. */
  warning?: string;
}

/**
 * Parses an iDoklad NumberFormat mask into Manymi's { prefix, separator, padding }, where numbers
 * are rendered as `${prefix}${yyyy}${separator}${counter}`.
 *
 * Supported exactly: braced masks ("{RRRR}{CCCC}", "PR{RRRR}{CCC}", "FV-{RRRR}-{CCCC}",
 * "{RRRR}/{CCCC}") and the legacy brace-free form ("RRRRCCCC", "Z9RRRRCCCC", "RRRR-FV-CCCC").
 * Masks Manymi cannot render faithfully (2-digit year, month, no year, text after the counter,
 * counter before the year, unknown tokens) are still mapped as closely as possible, but come
 * back with a `warning` so the importer can ask the user to review that series.
 */
export function parseIdokladNumberFormat(
  formatRaw: string,
  docType: ImportSequence["docType"],
): ParsedIdokladNumberFormat {
  const fmt = formatRaw.trim();
  if (!fmt) {
    const defaultPrefixes: Record<ImportSequence["docType"], string> = {
      invoice: "",
      proforma: "Z",
      tax_document: "DD",
      credit_note: "D",
      quote: "CN",
      sales_receipt: "P",
      received_invoice: "DF",
    };
    return { prefix: defaultPrefixes[docType] ?? "", separator: "", padding: 4 };
  }

  const tokens = /[{}]/.test(fmt) ? tokenizeBracedIdokladMask(fmt) : tokenizeLegacyIdokladMask(fmt);
  const yearIdx = tokens.findIndex((t) => t.kind === "year");
  const counterIdx = tokens.findIndex((t) => t.kind === "counter");
  const year = yearIdx >= 0 ? tokens[yearIdx] : null;
  const counter = counterIdx >= 0 ? tokens[counterIdx] : null;
  const padding =
    counter?.kind === "counter" ? Math.max(1, Math.min(8, counter.length)) : 4;

  // Literal text in [from, to); a dropped month token joins its neighbours without losing text.
  const literalText = (from: number, to: number) => {
    let out = "";
    let afterMonth = false;
    for (const t of tokens.slice(from, to)) {
      if (t.kind === "month") afterMonth = true;
      if (t.kind !== "literal") continue;
      out = afterMonth ? joinAroundDroppedToken(out, t.text) : out + t.text;
      afterMonth = false;
    }
    return out;
  };

  const issues: string[] = [];
  const count = (kind: IdokladMaskToken["kind"]) => tokens.filter((t) => t.kind === kind).length;
  if (!year) issues.push("chybí rok (Manymi rok vždy doplní)");
  if (year?.kind === "year" && year.digits === 2) issues.push("dvoumístný rok (Manymi používá čtyřmístný)");
  if (count("year") > 1) issues.push("rok je v masce víckrát");
  if (count("month") > 0) issues.push("měsíc (Manymi ho v čísle nepodporuje)");
  if (!counter) issues.push("chybí pořadové číslo");
  if (count("counter") > 1) issues.push("pořadové číslo je v masce víckrát");
  if (year && counter && counterIdx < yearIdx) issues.push("pořadové číslo je před rokem");
  if (counter && literalText(counterIdx + 1, tokens.length)) issues.push("text za pořadovým číslem");
  if (tokens.some((t) => t.kind === "literal" && t.unknownToken)) issues.push("neznámý token v {}");
  const warning = issues.length
    ? `Číselná řada s maskou „${fmt}“ nejde v Manymi zobrazit přesně (${issues.join(", ")}); zkontrolujte ji v Nastavení → Číselné řady.`
    : undefined;

  const end = counterIdx >= 0 ? counterIdx : tokens.length;
  const result =
    yearIdx >= 0 && (counterIdx < 0 || yearIdx < counterIdx)
      ? {
          prefix: literalText(0, yearIdx),
          separator: counterIdx >= 0 ? literalText(yearIdx + 1, counterIdx) : "",
          padding,
        }
      : { prefix: literalText(0, end), separator: "", padding };
  return warning ? { ...result, warning } : result;
}

function mapIdokladDocType(
  raw: unknown,
): ImportSequence["docType"] {
  const code = num(raw, -1);
  if (code === 0) return "invoice";
  if (code === 1) return "proforma";
  if (code === 2) return "sales_receipt";
  if (code === 3 || code === 12) return "credit_note";
  if (code === 4) return "tax_document";
  if (code === 5) return "received_invoice";
  if (code === 8 || code === 9) return "quote";
  return "invoice";
}

function mapIdokladPriceType(raw: unknown): "without_vat" | "with_vat" {
  // iDoklad API v3: WithVat = 0, WithoutVat = 1, OnlyBase = 2
  return num(raw, 1) === 0 ? "with_vat" : "without_vat";
}

function mapIdokladVatRateFromType(vatRateType: unknown, explicitVatRate?: unknown): number {
  if (explicitVatRate != null && Number.isFinite(Number(explicitVatRate))) {
    return Math.round(Number(explicitVatRate));
  }
  // iDoklad API v3: Reduced1 = 0 (12%), Basic = 1 (21%), Zero = 2 (0%), Reduced2 = 3 (10%)
  const t = num(vatRateType, 1);
  if (t === 1) return 21;
  if (t === 0) return 12;
  if (t === 3) return 10;
  return 0;
}

function mapIdokladVatMode(params: {
  companyVatPayer: boolean;
  vatRegime?: unknown;
  vatReverseChargeCodeId?: unknown;
  items?: Rec[];
}): "standard" | "reverse_charge" | "non_vat" {
  if (!params.companyVatPayer) return "non_vat";
  if (params.vatReverseChargeCodeId != null && num(params.vatReverseChargeCodeId, 0) > 0) {
    return "reverse_charge";
  }
  // PriceType === 2 (OnlyBase) on items indicates reverse charge / EU zero-rated base-only
  const hasOnlyBase = (params.items ?? []).some((it) => num(it.PriceType, 1) === 2);
  if (hasOnlyBase) return "reverse_charge";
  // VatRegime: 0 = standard, 1 = OSS, 2 = non-vat
  if (num(params.vatRegime, 0) === 2) return "non_vat";
  return "standard";
}

function mapIdokladReportLanguage(raw: unknown): "cs" | "en" {
  // iDoklad: Czech = 1, Slovak = 2, English = 3, German = 4
  const n = num(raw, 1);
  const s = str(raw).toLowerCase();
  if (n === 3 || s === "en" || s.startsWith("eng")) return "en";
  return "cs";
}

function mapIdokladRecurrenceType(raw: unknown): ImportRecurringInvoice["frequency"] {
  // iDoklad API v3: Days = 0, Weeks = 1, Months = 2, Years = 3
  const n = num(raw, 2);
  if (n === 0) return "daily";
  if (n === 1) return "weekly";
  if (n === 3) return "yearly";
  return "monthly";
}

function mapIdokladEndMode(raw: unknown): ImportRecurringInvoice["endMode"] {
  // iDoklad API v3: Never = 0, OnSpecificDate = 1, AfterNumberCreated = 2
  const n = num(raw, 0);
  if (n === 1) return "after_date";
  if (n === 2) return "after_count";
  return "never";
}

function mapIdokladDuzpMode(raw: unknown): ImportRecurringInvoice["duzpMode"] {
  // iDoklad API v3: DayOfIssue = 0, LastDayOfMonth = 1
  return num(raw, 0) === 1 ? "last_day_of_month" : "issue_date";
}

// Address-book contacts whose name is only the generated "Kontakt #<id>" placeholder.
const placeholderNamedContacts = new WeakSet<object>();

function mapIdokladAddressToParty(
  addr: Rec,
  countriesById: Map<number, string>,
  fallback?: Partial<ImportPartySnapshot>,
): ImportPartySnapshot {
  const countryId = num(addr.CountryId, 0);
  const dic = str(addr.VatIdentificationNumber || addr.VatIdentificationNumberSk || fallback?.dic);
  // The document address can carry the contact person (Firstname/Surname) without a CompanyName.
  // The partner's name from the address book must win over that person, otherwise a company
  // customer (e.g. "PROFIL Team s.r.o.") ends up named after its contact person on the document.
  // A generated "Kontakt #<id>" placeholder is a last resort only, below the person.
  const personName = `${str(addr.Firstname)} ${str(addr.Surname)}`.trim();
  const fallbackName = str(fallback?.name);
  const isPlaceholder = fallback != null && placeholderNamedContacts.has(fallback);
  return {
    name:
      str(addr.CompanyName) ||
      str(addr.Name) ||
      (isPlaceholder ? "" : fallbackName) ||
      personName ||
      fallbackName,
    ico: str(addr.IdentificationNumber || fallback?.ico),
    dic,
    vatPayer: Boolean(dic) || Boolean(fallback?.vatPayer),
    street: str(addr.Street || fallback?.street),
    city: str(addr.City || fallback?.city),
    zip: str(addr.PostalCode || fallback?.zip),
    country: str(countriesById.get(countryId) || addr.CountryName || fallback?.country || "Česká republika"),
    email: str(addr.Email || fallback?.email),
    phone: str(addr.Phone || addr.Mobile || fallback?.phone),
    registryNote: str(fallback?.registryNote),
  };
}

function mapIdokladLineItems(rawItems: Rec[]): ImportLineItem[] {
  const result: ImportLineItem[] = [];
  for (const it of rawItems) {
    // Skip ItemType === 1 (rounding line item) and 2 (proforma deduction) as Manymi stores them separately
    const itemType = num(it.ItemType, 0);
    if (itemType === 1 || itemType === 2) continue;

    const prices = asRec(it.Prices);
    const description = str(it.Name || it.Description || "Položka");
    const quantityMilli = toMilli(it.Amount ?? 1, 1000);
    const unit = str(it.Unit || "ks");
    const priceType = mapIdokladPriceType(it.PriceType);
    const vatRate = mapIdokladVatRateFromType(
      it.VatRateType,
      it.HasCustomVatRate ? it.CustomVatRate : it.VatRate,
    );
    const unitPriceMinor = toMinor(prices.UnitPrice ?? it.UnitPrice ?? it.Price ?? 0);
    const subtotalMinor = toMinor(prices.TotalWithoutVat ?? 0);
    const vatMinor = toMinor(prices.TotalVat ?? 0);
    const totalMinor = toMinor(prices.TotalWithVat ?? 0) || subtotalMinor + vatMinor;

    result.push({
      description,
      quantityMilli: quantityMilli || 1000,
      unit,
      unitPriceMinor,
      priceType,
      catalogExternalId: it.PriceListItemId ? `catalog:${it.PriceListItemId}` : null,
      vatRate,
      subtotalMinor,
      vatMinor,
      totalMinor,
    });
  }
  return result;
}

export interface RawIdokladApiDump {
  agenda: Rec;
  currencies: Rec[];
  banks: Rec[];
  countries: Rec[];
  constantSymbols: Rec[];
  paymentOptions: Rec[];
  bankAccounts: Rec[];
  numericSequences: Rec[];
  contacts: Rec[];
  priceListItems: Rec[];
  issuedInvoices: Rec[];
  proformaInvoices: Rec[];
  issuedTaxDocuments: Rec[];
  creditNotes: Rec[];
  salesOrders: Rec[];
  salesReceipts: Rec[];
  recurringInvoices: Rec[];
  issuedPayments: Rec[];
  receivedInvoices: Rec[];
  receivedReceipts: Rec[];
  bankStatements: Rec[];
  cashRegisters: Rec[];
  cashVouchers: Rec[];
  warnings?: string[];
}

/**
 * Pure mapper from raw iDoklad API v3 responses to the canonical `ManymiImportBundle`.
 * Exported directly for unit testing without network calls.
 */
export function mapIdokladApiDataToBundle(dump: RawIdokladApiDump): ManymiImportBundle {
  const warnings = [...(dump.warnings ?? [])];

  const currenciesById = new Map<number, string>();
  for (const c of dump.currencies) {
    const id = num(c.Id, 0);
    if (id) currenciesById.set(id, normalizeCurrency(c.Code ?? c.Symbol ?? "CZK"));
  }
  if (!currenciesById.has(1)) currenciesById.set(1, "CZK");
  if (!currenciesById.has(2)) currenciesById.set(2, "EUR");

  const banksById = new Map<number, { code: string; name: string; swift: string }>();
  for (const b of dump.banks) {
    const id = num(b.Id, 0);
    if (id) {
      banksById.set(id, {
        code: str(b.Code || b.NumberCode),
        name: str(b.Name),
        swift: str(b.Swift),
      });
    }
  }

  const countriesById = new Map<number, string>();
  for (const c of dump.countries) {
    const id = num(c.Id, 0);
    if (id) countriesById.set(id, str(c.Name || c.Code || "Česká republika"));
  }

  const constantSymbolsById = new Map<number, string>();
  for (const cs of dump.constantSymbols) {
    const id = num(cs.Id, 0);
    if (id) constantSymbolsById.set(id, str(cs.Code));
  }

  const paymentOptionsById = new Map<number, string>();
  for (const po of dump.paymentOptions) {
    const id = num(po.Id, 0);
    if (id) paymentOptionsById.set(id, mapPaymentMethod(po.Name || po.Code || id));
  }

  // 1. Company (CurrentAgenda)
  const agenda = dump.agenda;
  const agendaContact = asRec(agenda.Contact);
  const salesSettings = asRec(agenda.SalesSettings);
  const reminderSettings = asRec(agenda.SendReminderSettings);

  const vatRegType = num(agenda.VatRegistrationType, bool(agenda.IsRegisteredForVat, true) ? 1 : 0);
  const vatPayer = vatRegType === 1 || bool(agenda.IsRegisteredForVat, false);
  const vatPeriodCode = num(agenda.VatPeriod, 1);
  const vatPeriod: ImportCompany["vatPeriod"] = !vatPayer
    ? "none"
    : vatPeriodCode === 3
      ? "quarterly"
      : "monthly";

  const company: ImportCompany = {
    externalId: `agenda:${num(agenda.Id, 0)}`,
    name: str(agenda.Name || agendaContact.CompanyName || "Importovaná firma z iDokladu"),
    ico: str(agendaContact.IdentificationNumber),
    dic: str(agendaContact.VatIdentificationNumber || agendaContact.VatIdentificationNumberSk),
    vatPayer,
    vatPeriod,
    street: str(agendaContact.Street),
    city: str(agendaContact.City),
    zip: str(agendaContact.PostalCode),
    country: str(countriesById.get(num(agendaContact.CountryId, 0)) || "Česká republika"),
    email: str(agendaContact.Email),
    phone: str(agendaContact.Phone || agendaContact.Mobile),
    web: str(agendaContact.Www),
    registryNote: str(agenda.RegisterRecord),
    defaultDueDays: Math.max(0, Math.min(365, num(salesSettings.DefaultInvoiceMaturity, 14))),
    defaultVatRate: vatPayer ? mapIdokladVatRateFromType(salesSettings.DefaultVatRate, undefined) : 0,
    defaultCurrency: currenciesById.get(num(agenda.DefaultCurrencyId, 1)) ?? "CZK",
    defaultRounding: num(agenda.RoundingDifference, 0) !== 0,
    defaultPriceType: mapIdokladPriceType(
      salesSettings.DefaultPriceType ?? agenda.PreferredPriceType ?? 1,
    ),
    defaultPrintLang: "cs",
    defaultNoteBefore: str(salesSettings.ItemsTextPrefix),
    defaultNoteAfter: str(salesSettings.ItemsTextSuffix),
    accountantEmail: "",
    reminderEnabled: bool(reminderSettings.IsSendReminder, false),
    reminderDaysAfter: Math.max(0, num(reminderSettings.ReminderDaysAfterMaturity, 7)),
    thankYouEnabled: bool(agenda.IsSendPaymentConfirmation, false),
  };

  const supplierDefaultSnapshot: ImportPartySnapshot = {
    name: company.name,
    ico: company.ico,
    dic: company.dic,
    vatPayer: company.vatPayer,
    street: company.street,
    city: company.city,
    zip: company.zip,
    country: company.country,
    email: company.email,
    phone: company.phone,
    registryNote: company.registryNote,
  };

  // 2. Bank accounts
  const rawBanks =
    dump.bankAccounts.length > 0 ? dump.bankAccounts : asArr(agenda.BankAccounts);
  const bankAccounts: ImportBankAccount[] = rawBanks.map((b, idx) => {
    const bankInfo = banksById.get(num(b.BankId, 0));
    const bankCode = bankInfo?.code ?? "";
    const rawNumber = str(b.AccountNumber);
    const fullNumber =
      rawNumber && bankCode && !rawNumber.includes("/")
        ? `${rawNumber}/${bankCode}`
        : rawNumber;
    const iban = str(b.Iban) || (fullNumber ? czechAccountToIban(fullNumber, bankCode) : "");
    const swift = str(b.Swift) || bankInfo?.swift || "";
    const currency = currenciesById.get(num(b.CurrencyId, 1)) ?? "CZK";
    return {
      externalId: `bank:${num(b.Id, idx + 1)}`,
      label: str(b.Name) || `Účet ${currency}${bankCode ? ` (${bankCode})` : ""}`,
      accountNumber: fullNumber,
      bankCode,
      iban,
      swift,
      currency,
      isDefault: bool(b.IsDefault, idx === 0),
    };
  });
  const bankById = new Map<number, ImportBankAccount>();
  rawBanks.forEach((b, idx) => {
    const id = num(b.Id, 0);
    if (id && bankAccounts[idx]) bankById.set(id, bankAccounts[idx]);
  });
  const defaultBank = bankAccounts.find((b) => b.isDefault) ?? bankAccounts[0];

  // 3. Numeric sequences
  const sequences: ImportSequence[] = dump.numericSequences.map((s, idx) => {
    const docType = mapIdokladDocType(s.DocumentType);
    const parsedFmt = parseIdokladNumberFormat(str(s.NumberFormat), docType);
    if (parsedFmt.warning) warnings.push(`${str(s.Name) || `Řada ${docType}`}: ${parsedFmt.warning}`);
    return {
      externalId: `seq:${num(s.Id, idx + 1)}`,
      docType,
      name: str(s.Name) || `Řada ${docType}`,
      prefix: parsedFmt.prefix,
      separator: parsedFmt.separator,
      year: num(s.Year, new Date().getFullYear()),
      nextNumber: Math.max(1, num(s.LastNumber, 0) + 1),
      padding: parsedFmt.padding,
      isDefault: bool(s.IsDefault, false),
    };
  });

  // 4. Contacts
  const contactsById = new Map<number, ImportContact>();
  const contacts: ImportContact[] = dump.contacts.map((c, idx) => {
    const id = num(c.Id, idx + 1);
    const bankInfo = banksById.get(num(c.BankId, 0));
    const accNum = str(c.AccountNumber);
    const bankAccount =
      accNum && bankInfo?.code && !accNum.includes("/")
        ? `${accNum}/${bankInfo.code}`
        : accNum || str(c.Iban);
    const dic = str(c.VatIdentificationNumber || c.VatIdentificationNumberSk);
    const personParts = [str(c.Title), str(c.Firstname), str(c.Surname)].filter(Boolean);
    const deliveries = asArr(c.DeliveryAddresses);
    const firstDel = deliveries[0];
    const deliveryAddress = firstDel
      ? [str(firstDel.Name), str(firstDel.Street), str(firstDel.PostalCode), str(firstDel.City)]
          .filter(Boolean)
          .join(", ")
      : "";
    const contact: ImportContact = {
      externalId: `contact:${id}`,
      name: str(c.CompanyName || personParts.join(" ") || `Kontakt #${id}`),
      ico: str(c.IdentificationNumber),
      dic,
      vatPayer: Boolean(dic),
      street: str(c.Street),
      city: str(c.City),
      zip: str(c.PostalCode),
      country: str(countriesById.get(num(c.CountryId, 0)) || "Česká republika"),
      email: str(c.Email),
      phone: str(c.Phone || c.Mobile),
      web: str(c.Www),
      contactPerson: personParts.join(" "),
      bankAccount,
      deliveryAddress,
      defaultDueDays: c.DefaultInvoiceMaturity != null ? num(c.DefaultInvoiceMaturity, 14) : null,
      defaultDiscountPercent: Math.max(0, Math.min(100, Math.round(num(c.DiscountPercentage, 0)))),
      note: str(c.Note),
    };
    if (!str(c.CompanyName) && personParts.length === 0) placeholderNamedContacts.add(contact);
    contactsById.set(id, contact);
    return contact;
  });

  // 5. Catalog (PriceListItems)
  const catalogItems: ImportCatalogItem[] = dump.priceListItems.map((p, idx) => {
    const id = num(p.Id, idx + 1);
    return {
      externalId: `catalog:${id}`,
      name: str(p.Name || `Položka #${id}`),
      sku: str(p.Code),
      ean: str(p.BarCode),
      unit: str(p.Unit || "ks"),
      unitPriceMinor: toMinor(p.Price ?? 0),
      priceType: mapIdokladPriceType(p.PriceType),
      vatRate: mapIdokladVatRateFromType(p.VatRateType),
      currency: currenciesById.get(num(p.CurrencyId, 1)) ?? "CZK",
      trackStock: bool(p.IsStockItem, false),
      stockQuantityMilli: toMilli(p.StockBalance ?? 0, 0),
      note: "",
    };
  });

  // 6. Sales documents helper
  const mapSalesDocument = (
    raw: Rec,
    docType: ImportInvoice["docType"],
    extPrefix: string,
  ): ImportInvoice => {
    const id = num(raw.Id, 0);
    const prices = asRec(raw.Prices);
    const rawItems = asArr(raw.Items);
    const items = mapIdokladLineItems(rawItems);
    const issueDate = normalizeDateIso(raw.DateOfIssue);
    const duzp = normalizeDateIso(
      raw.DateOfTaxing ?? raw.DateOfAccountingEvent ?? raw.DateOfIssue,
      issueDate,
    );
    const dueDate = normalizeDateIso(
      raw.DateOfMaturity ?? raw.DateOfExpiration ?? raw.DateOfIssue,
      issueDate,
    );

    const partnerId = num(raw.PartnerId, 0);
    const partnerContact = partnerId ? contactsById.get(partnerId) : undefined;
    const partnerAddr = asRec(raw.PartnerAddress);
    const customer = mapIdokladAddressToParty(partnerAddr, countriesById, partnerContact);

    const myAddr = asRec(raw.MyAddress);
    const supplier =
      Object.keys(myAddr).length > 0
        ? mapIdokladAddressToParty(myAddr, countriesById, supplierDefaultSnapshot)
        : supplierDefaultSnapshot;

    const bankRec = bankById.get(num(raw.BankAccountId, 0)) ?? defaultBank;
    const bankSnapshot = {
      label: bankRec?.label ?? "",
      accountNumber: str(myAddr.AccountNumber) || bankRec?.accountNumber || "",
      iban: str(myAddr.Iban) || bankRec?.iban || "",
      swift: str(myAddr.Swift) || bankRec?.swift || "",
    };

    const currency = currenciesById.get(num(raw.CurrencyId, 1)) ?? "CZK";
    const exRate = num(raw.ExchangeRate, 1);
    const exAmount = num(raw.ExchangeRateAmount, 1) || 1;
    const exchangeRateMilli =
      currency === "CZK" || exRate <= 0
        ? 1000
        : Math.max(1, Math.round((exRate / exAmount) * 1000));

    const subtotalMinor = toMinor(prices.TotalWithoutVat ?? 0);
    const vatTotalMinor = toMinor(prices.TotalVat ?? 0);
    const totalMinor = toMinor(prices.TotalWithVat ?? 0) || subtotalMinor + vatTotalMinor;
    const roundingItem = rawItems.find((it) => num(it.ItemType, 0) === 1);
    const roundingMinor = roundingItem
      ? toMinor(asRec(roundingItem.Prices).TotalWithVat ?? roundingItem.UnitPrice ?? 0)
      : totalMinor - (subtotalMinor + vatTotalMinor);

    const deductionItem = rawItems.find((it) => num(it.ItemType, 0) === 2);
    const proformaDeductionMinor = deductionItem
      ? Math.abs(toMinor(asRec(deductionItem.Prices).TotalWithVat ?? 0))
      : 0;

    // Paid amount (iDoklad uses PaymentStatus=1 for Paid, or Prices.TotalPaid)
    const paymentStatus = num(raw.PaymentStatus, 0);
    let paidMinor = toMinor(prices.TotalPaid ?? 0);
    if (paidMinor === 0 && paymentStatus === 1) paidMinor = totalMinor;
    if ((docType === "sales_receipt" || docType === "tax_document") && paidMinor === 0) {
      paidMinor = totalMinor;
    }
    const paidAtRaw = str(raw.DateOfPayment);
    const paidAt =
      paidAtRaw && !paidAtRaw.startsWith("0001") && !paidAtRaw.startsWith("1753")
        ? normalizeDateIso(paidAtRaw)
        : paidMinor >= totalMinor && totalMinor > 0
          ? issueDate
          : null;

    const tags = asArr(raw.Tags)
      .map((t) => str(t.Name ?? t))
      .filter(Boolean);

    const vatMode = mapIdokladVatMode({
      companyVatPayer: company.vatPayer,
      vatRegime: raw.VatRegime,
      vatReverseChargeCodeId: raw.VatReverseChargeCodeId,
      items: rawItems,
    });

    // Quote status for SalesOrders (0=New/Open, 1=Approved/Accepted, 2=Rejected, 3=Invoiced/Converted)
    let quoteStatus: ImportInvoice["quoteStatus"] = "open";
    if (docType === "quote") {
      const st = num(raw.State, 0);
      if (st === 1) quoteStatus = "accepted";
      else if (st === 2) quoteStatus = "rejected";
      else if (st === 3) quoteStatus = "converted";
    }

    const docNumber = str(raw.DocumentNumber) || `${extPrefix.toUpperCase()}-${id}`;
    const vs = str(raw.VariableSymbol) || extractVariableSymbol(docNumber);

    let relatedExternalId: string | null = null;
    if (docType === "tax_document" && raw.ProformaInvoiceId) {
      relatedExternalId = `proforma:${raw.ProformaInvoiceId}`;
    } else if (docType === "credit_note" && raw.CorrectedDocumentId) {
      relatedExternalId = `invoice:${raw.CorrectedDocumentId}`;
    } else if (docType === "invoice" && raw.SalesOrderId) {
      relatedExternalId = `quote:${raw.SalesOrderId}`;
    } else if (docType === "invoice" && Array.isArray(raw.ProformaInvoices) && raw.ProformaInvoices.length > 0) {
      const firstProf = asRec(raw.ProformaInvoices[0]);
      if (firstProf.Id) relatedExternalId = `proforma:${firstProf.Id}`;
    }

    return {
      externalId: `${extPrefix}:${id}`,
      docType,
      number: docNumber,
      status: "issued",
      quoteStatus,
      description: str(raw.Description || items[0]?.description || docNumber),
      issueDate,
      duzp,
      dueDate,
      paymentMethod:
        paymentOptionsById.get(num(raw.PaymentOptionId, 0)) ??
        mapPaymentMethod(raw.PaymentOptionId),
      variableSymbol: vs,
      constantSymbol:
        constantSymbolsById.get(num(raw.ConstantSymbolId, 0)) ??
        str(raw.ConstantSymbol) ??
        "0308",
      orderNumber: str(raw.OrderNumber),
      discountPercent: Math.max(0, Math.min(100, Math.round(num(raw.DiscountPercentage, 0)))),
      currency,
      exchangeRateMilli,
      printLanguage: mapIdokladReportLanguage(raw.ReportLanguage),
      priceType: items[0]?.priceType ?? company.defaultPriceType,
      vatMode,
      roundToWhole: roundingMinor !== 0,
      showQr: Boolean(bankSnapshot.iban),
      noteBefore: str(raw.ItemsTextPrefix),
      noteAfter: str(raw.ItemsTextSuffix || raw.Note),
      tags,
      contactExternalId: partnerId ? `contact:${partnerId}` : null,
      sequenceExternalId: raw.NumericSequenceId ? `seq:${raw.NumericSequenceId}` : null,
      relatedExternalId,
      recurringExternalId: raw.RecurringInvoiceId ? `recurring:${raw.RecurringInvoiceId}` : null,
      proformaDeductionMinor,
      exportedAt: num(raw.Exported, 0) > 0 ? new Date().toISOString() : null,
      supplier,
      customer,
      bank: bankSnapshot,
      subtotalMinor,
      vatTotalMinor,
      roundingMinor,
      totalMinor,
      paidMinor,
      paidAt,
      items:
        items.length > 0
          ? items
          : [
              {
                description: str(raw.Description || docNumber),
                quantityMilli: 1000,
                unit: "ks",
                unitPriceMinor: subtotalMinor || totalMinor,
                priceType: company.defaultPriceType,
                catalogExternalId: null,
                vatRate: vatMode === "standard" ? company.defaultVatRate : 0,
                subtotalMinor,
                vatMinor: vatTotalMinor,
                totalMinor,
              },
            ],
    };
  };

  const invoices: ImportInvoice[] = [
    ...dump.issuedInvoices.map((r) => mapSalesDocument(r, "invoice", "invoice")),
    ...dump.proformaInvoices.map((r) => mapSalesDocument(r, "proforma", "proforma")),
    ...dump.issuedTaxDocuments.map((r) => mapSalesDocument(r, "tax_document", "tax_document")),
    ...dump.creditNotes.map((r) => mapSalesDocument(r, "credit_note", "credit_note")),
    ...dump.salesOrders.map((r) => mapSalesDocument(r, "quote", "quote")),
    ...dump.salesReceipts.map((r) => mapSalesDocument(r, "sales_receipt", "sales_receipt")),
  ];

  // 7. Recurring Invoices (exact 1:1 from iDoklad RecurringSetting + InvoiceTemplate)
  const recurringInvoices: ImportRecurringInvoice[] = dump.recurringInvoices.map((raw, idx) => {
    const id = num(raw.Id, idx + 1);
    const tpl = asRec(raw.InvoiceTemplate);
    const set = asRec(raw.RecurringSetting);
    const partner = asRec(tpl.Partner);
    const partnerId = num(partner.Id ?? tpl.PartnerId, 0);
    const partnerContact = partnerId ? contactsById.get(partnerId) : undefined;
    const customer = mapIdokladAddressToParty(partner, countriesById, partnerContact);

    const rawItems = asArr(tpl.Items);
    const items = mapIdokladLineItems(rawItems);
    const frequency = mapIdokladRecurrenceType(set.RecurrenceType);
    const intervalCount = Math.max(1, Math.round(num(set.RecurrenceCount, 1)));
    const issueLastDayOfMonth = bool(set.IssueLastDayOfMonth, false);
    const startDate = normalizeDateIso(set.DateOfStart);

    const lastIssueRaw = str(set.DateOfLastIssue);
    const hasValidLastIssue =
      Boolean(lastIssueRaw) && !lastIssueRaw.startsWith("0001") && !lastIssueRaw.startsWith("1753");
    const lastRunAt = hasValidLastIssue ? `${normalizeDateIso(lastIssueRaw)}T00:00:00.000Z` : null;

    const nextIssueRaw = str(set.DateOfNextIssue);
    const hasValidNextIssue =
      Boolean(nextIssueRaw) && !nextIssueRaw.startsWith("0001") && !nextIssueRaw.startsWith("1753");
    const nextRunDate = hasValidNextIssue
      ? normalizeDateIso(nextIssueRaw)
      : advanceRecurringDate(
          hasValidLastIssue ? normalizeDateIso(lastIssueRaw) : startDate,
          frequency,
          intervalCount,
          issueLastDayOfMonth,
        );

    const endMode = mapIdokladEndMode(set.TypeOfEnd);
    const endDateRaw = str(set.DateOfEnd);
    const endDate =
      endMode === "after_date" && endDateRaw && !endDateRaw.startsWith("0001")
        ? normalizeDateIso(endDateRaw)
        : null;
    const maxOccurrences =
      endMode === "after_count" ? Math.max(1, num(set.CopyCountEnd, 1)) : null;

    const vatMode = mapIdokladVatMode({
      companyVatPayer: company.vatPayer,
      vatReverseChargeCodeId: tpl.VatReverseChargeCodeId,
      items: rawItems,
    });

    const sendToOtherRaw = set.SendToOtherEmails;
    const sendToOtherEmails =
      typeof sendToOtherRaw === "string"
        ? sendToOtherRaw.trim()
        : sendToOtherRaw === true
          ? str(partner.OtherEmails)
          : "";

    const tplDocType: "invoice" | "proforma" =
      num(tpl.DocumentType, 0) === 1 ? "proforma" : "invoice";

    const tags = asArr(tpl.Tags)
      .map((t) => str(t.Name ?? t))
      .filter(Boolean);

    return {
      externalId: `recurring:${id}`,
      name: str(set.TemplateName || tpl.Description || `Pravidelná faktura #${id}`),
      docType: tplDocType,
      sequenceExternalId: tpl.NumericSequenceId ? `seq:${tpl.NumericSequenceId}` : null,
      contactExternalId: partnerId ? `contact:${partnerId}` : null,
      customer,
      orderNumber: str(tpl.OrderNumber),
      description: str(tpl.Description || set.TemplateName),
      frequency,
      intervalCount,
      startDate,
      nextRunDate,
      issueLastDayOfMonth,
      endMode,
      endDate,
      maxOccurrences,
      issuedCount: Math.max(0, num(set.CopyCountActual, 0)),
      duzpMode: mapIdokladDuzpMode(tpl.TaxingType),
      dueDays: Math.max(0, Math.min(365, num(tpl.InvoiceMaturity, company.defaultDueDays))),
      paymentMethod:
        paymentOptionsById.get(num(tpl.PaymentOptionId, 0)) ??
        mapPaymentMethod(tpl.PaymentOptionId),
      bankAccountExternalId: tpl.BankAccountId ? `bank:${tpl.BankAccountId}` : null,
      constantSymbol:
        constantSymbolsById.get(num(tpl.ConstantSymbolId, 0)) || "0308",
      currency: currenciesById.get(num(tpl.CurrencyId, 1)) ?? company.defaultCurrency,
      vatMode,
      priceType: items[0]?.priceType ?? company.defaultPriceType,
      printLanguage: mapIdokladReportLanguage(tpl.ReportLanguage),
      discountPercent: Math.max(0, Math.min(100, Math.round(num(tpl.DiscountPercentage, 0)))),
      items,
      noteBefore: str(tpl.ItemsTextPrefix),
      noteAfter: str(tpl.ItemsTextSuffix),
      internalNote: str(tpl.Note),
      tags,
      sendEmail: bool(set.SendToPurchaser, false),
      sendCopyToSelf: bool(set.SendToSupplier, false),
      sendToAccountant: bool(set.SendToAccountant, false),
      sendToOtherEmails,
      active: bool(set.IsActive, true),
      lastRunAt,
      detectedFromHistory: false,
      detectionConfidence: "exact",
      matchedInvoiceExternalIds: invoices
        .filter((inv) => inv.recurringExternalId === `recurring:${id}`)
        .map((inv) => inv.externalId),
    };
  });

  // 8. Issued document payments
  const payments: ImportPayment[] = dump.issuedPayments.map((p, idx) => {
    const id = num(p.Id, idx + 1);
    const prices = asRec(p.Prices);
    const docTypeCode = num(p.DocumentType, 0);
    const extPrefix =
      docTypeCode === 1
        ? "proforma"
        : docTypeCode === 3
          ? "credit_note"
          : docTypeCode === 2
            ? "sales_receipt"
            : "invoice";
    const invoiceId = num(p.InvoiceId, 0);
    return {
      externalId: `payment:${id}`,
      direction: "in",
      amountMinor: toMinor(prices.PaymentAmount ?? p.PaymentAmount ?? 0),
      currency: currenciesById.get(num(p.CurrencyId, 1)) ?? "CZK",
      paidAt: normalizeDateIso(p.DateOfPayment),
      method:
        paymentOptionsById.get(num(p.PaymentOptionId, 0)) ??
        mapPaymentMethod(p.PaymentOptionId),
      variableSymbol: extractVariableSymbol(str(p.InvoiceDocumentNumber)),
      note: str(p.InvoiceDocumentNumber ? `Úhrada dokladu ${p.InvoiceDocumentNumber}` : ""),
      invoiceExternalId: invoiceId ? `${extPrefix}:${invoiceId}` : null,
    };
  });

  // 9. Purchases (ReceivedInvoices + ReceivedReceipts)
  const mapPurchaseDoc = (raw: Rec, docType: "received_invoice" | "receipt", idx: number): ImportPurchase => {
    const id = num(raw.Id, idx + 1);
    const prices = asRec(raw.Prices);
    const rawItems = asArr(raw.Items);
    const items = mapIdokladLineItems(rawItems);
    const partnerId = num(raw.PartnerId, 0);
    const partnerContact = partnerId ? contactsById.get(partnerId) : undefined;
    const supplier = mapIdokladAddressToParty(asRec(raw.PartnerAddress), countriesById, partnerContact);

    const issueDate = normalizeDateIso(raw.DateOfIssue);
    const receivedDate = normalizeDateIso(raw.DateOfReceiving ?? raw.DateOfIssue, issueDate);
    const duzp = normalizeDateIso(raw.DateOfTaxing ?? raw.DateOfIssue, issueDate);
    const dueDate = normalizeDateIso(raw.DateOfMaturity ?? raw.DateOfIssue, issueDate);

    const subtotalMinor = toMinor(prices.TotalWithoutVat ?? 0);
    const vatTotalMinor = toMinor(prices.TotalVat ?? 0);
    const totalMinor = toMinor(prices.TotalWithVat ?? 0) || subtotalMinor + vatTotalMinor;
    const paymentStatus = num(raw.PaymentStatus, 0);
    let paidMinor = toMinor(prices.TotalPaid ?? 0);
    if (paidMinor === 0 && (paymentStatus === 1 || docType === "receipt")) paidMinor = totalMinor;
    const paidAtRaw = str(raw.DateOfPayment);
    const paidAt =
      paidAtRaw && !paidAtRaw.startsWith("0001") && !paidAtRaw.startsWith("1753")
        ? normalizeDateIso(paidAtRaw)
        : paidMinor >= totalMinor && totalMinor > 0
          ? issueDate
          : null;

    const docNumber = str(raw.DocumentNumber) || `DF-${id}`;
    return {
      externalId: `${docType}:${id}`,
      docType,
      number: docNumber,
      externalNumber: str(raw.ReceivedDocumentNumber || raw.ExternalDocumentNumber),
      supplierExternalId: partnerId ? `contact:${partnerId}` : null,
      supplier,
      description: str(raw.Description || items[0]?.description || docNumber),
      receivedDate,
      issueDate,
      duzp,
      dueDate,
      variableSymbol: str(raw.VariableSymbol) || extractVariableSymbol(str(raw.ReceivedDocumentNumber || docNumber)),
      paymentMethod:
        paymentOptionsById.get(num(raw.PaymentOptionId, 0)) ??
        mapPaymentMethod(raw.PaymentOptionId),
      currency: currenciesById.get(num(raw.CurrencyId, 1)) ?? "CZK",
      vatMode: mapIdokladVatMode({
        companyVatPayer: company.vatPayer,
        vatRegime: raw.VatRegime,
        vatReverseChargeCodeId: raw.VatReverseChargeCodeId,
        items: rawItems,
      }),
      subtotalMinor,
      vatTotalMinor,
      totalMinor,
      paidMinor,
      paidAt,
      items,
      note: str(raw.Note),
    };
  };

  const purchases: ImportPurchase[] = [
    ...dump.receivedInvoices.map((r, i) => mapPurchaseDoc(r, "received_invoice", i)),
    ...dump.receivedReceipts.map((r, i) => mapPurchaseDoc(r, "receipt", i)),
  ];

  // 10. Bank Statements
  const bankTransactions: ImportBankTransaction[] = dump.bankStatements.map((bs, idx) => {
    const id = num(bs.Id, idx + 1);
    const prices = asRec(bs.Prices);
    const movementType = num(bs.MovementType, 1);
    const direction: "credit" | "debit" = movementType < 0 ? "debit" : "credit";
    const amountMinor = Math.abs(toMinor(prices.TotalWithVat ?? prices.TotalWithoutVat ?? 0));
    const paired = asRec(bs.PairedDocument);
    const pairedId = num(paired.DocumentId, 0);
    const pairedType = num(paired.DocumentType, -1);

    let matchedInvoiceExternalId: string | null = null;
    let matchedPurchaseExternalId: string | null = null;
    if (pairedId > 0) {
      if (pairedType === 0) matchedInvoiceExternalId = `invoice:${pairedId}`;
      else if (pairedType === 1) matchedInvoiceExternalId = `proforma:${pairedId}`;
      else if (pairedType === 3) matchedInvoiceExternalId = `credit_note:${pairedId}`;
      else if (pairedType === 5) matchedPurchaseExternalId = `received_invoice:${pairedId}`;
      else if (pairedType === 11) matchedPurchaseExternalId = `receipt:${pairedId}`;
    }

    const partnerAcc = str(bs.PartnerAccountNumber);
    const partnerBankCode = str(bs.PartnerBankCode);
    const counterpartyAccount =
      partnerAcc && partnerBankCode && !partnerAcc.includes("/")
        ? `${partnerAcc}/${partnerBankCode}`
        : partnerAcc || str(bs.PartnerIban);

    return {
      externalId: `bank_tx:${id}`,
      bankAccountExternalId: bs.BankAccountId ? `bank:${bs.BankAccountId}` : null,
      direction,
      amountMinor,
      currency: currenciesById.get(num(bs.CurrencyId, 1)) ?? "CZK",
      bookedAt: normalizeDateIso(bs.DateOfTransaction),
      counterpartyName: str(bs.PartnerName),
      counterpartyAccount,
      variableSymbol: str(bs.VariableSymbol),
      note: str(bs.Description || bs.DocumentNumber),
      matchStatus:
        matchedInvoiceExternalId || matchedPurchaseExternalId ? "matched" : "unmatched",
      matchedInvoiceExternalId,
      matchedPurchaseExternalId,
    };
  });

  // 11. Cash registers & vouchers
  const rawCashRegisters =
    dump.cashRegisters.length > 0 ? dump.cashRegisters : asArr(agenda.CashRegisters);
  const cashRegisters: ImportCashRegister[] = rawCashRegisters.map((cr, idx) => ({
    externalId: `cash_reg:${num(cr.Id, idx + 1)}`,
    name: str(cr.Name || `Pokladna ${idx + 1}`),
    currency: currenciesById.get(num(cr.CurrencyId, 1)) ?? "CZK",
    initialBalanceMinor: toMinor(cr.InitialState ?? 0),
    isDefault: bool(cr.IsDefault, idx === 0),
  }));

  const cashVouchers: ImportCashVoucher[] = dump.cashVouchers.map((cv, idx) => {
    const id = num(cv.Id, idx + 1);
    const prices = asRec(cv.Prices);
    const direction: "in" | "out" = num(cv.MovementType, 1) < 0 ? "out" : "in";
    return {
      externalId: `cash_voucher:${id}`,
      cashRegisterExternalId: cv.CashRegisterId ? `cash_reg:${cv.CashRegisterId}` : null,
      number: str(cv.DocumentNumber) || `PD-${id}`,
      direction,
      amountMinor: Math.abs(toMinor(prices.TotalWithVat ?? 0)),
      currency: currenciesById.get(num(cv.CurrencyId, 1)) ?? "CZK",
      issuedAt: normalizeDateIso(cv.DateOfTransaction ?? cv.DateOfIssue),
      counterpartyName: str(cv.PersonName || cv.PartnerName),
      description: str(cv.Description || cv.DocumentNumber),
      invoiceExternalId: null,
      purchaseExternalId: null,
    };
  });

  return {
    version: 1,
    source: "idoklad_api_v3",
    exportedAt: new Date().toISOString(),
    company,
    bankAccounts,
    sequences,
    contacts,
    catalogItems,
    invoices,
    recurringInvoices,
    payments,
    purchases,
    bankTransactions,
    cashRegisters,
    cashVouchers,
    warnings,
  };
}

// ---------- Live iDoklad API v3 HTTP Client ----------

export async function fetchIdokladAccessToken(
  creds: IdokladApiCredentials,
): Promise<string> {
  const clientId = creds.clientId.trim();
  const clientSecret = creds.clientSecret.trim();
  if (!clientId || !clientSecret) {
    throw new Error("Zadejte Client ID i Client Secret z nastavení iDokladu.");
  }

  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    scope: "idoklad_api",
  });

  const res = await fetch(IDOKLAD_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout(20_000),
  });

  const payload = (await res.json().catch(() => ({}))) as Rec;
  if (!res.ok || typeof payload.access_token !== "string") {
    const errCode = str(payload.error);
    if (errCode === "invalid_client") {
      throw new Error(
        "Neplatné Client ID nebo Client Secret. Zkontrolujte klíče v iDokladu (Nastavení → Aplikace → API).",
      );
    }
    if (res.status === 402 || res.status === 403) {
      throw new Error(
        "Váš tarif iDokladu neumožňuje přístup přes API. Použijte záložku „Import ze souborů“, která funguje pro všechny tarify.",
      );
    }
    throw new Error(
      `Přihlášení k iDoklad API selhalo (${res.status}${errCode ? `: ${errCode}` : ""}).`,
    );
  }

  return payload.access_token;
}

async function fetchIdokladJson(
  token: string,
  path: string,
  retries = 2,
): Promise<Rec> {
  const url = path.startsWith("http") ? path : `${IDOKLAD_API_BASE}${path}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(25_000),
    });

    if (res.status === 429 && attempt < retries) {
      const waitMs = Math.min(5000, 1500 * (attempt + 1));
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    if (res.status === 402 || res.status === 403) {
      throw new Error(
        "iDoklad API vrátilo chybu oprávnění (tarif nepodporuje API). Použijte prosím import ze souborů.",
      );
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Chyba iDoklad API (${res.status}) pro ${path}: ${text.slice(0, 160)}`);
    }

    const json = (await res.json()) as Rec;
    if (json.IsSuccess === false) {
      throw new Error(`iDoklad API: ${str(json.Message) || `chyba ${json.ErrorCode}`}`);
    }
    return json;
  }

  throw new Error(`iDoklad API překročilo limit požadavků pro ${path}.`);
}

async function fetchIdokladPaged(
  token: string,
  path: string,
  warnings: string[],
  maxPages = 40,
): Promise<Rec[]> {
  const items: Rec[] = [];
  const sep = path.includes("?") ? "&" : "?";

  for (let page = 1; page <= maxPages; page++) {
    try {
      const json = await fetchIdokladJson(token, `${path}${sep}page=${page}&pagesize=200`);
      const data = asRec(json.Data);
      const pageItems = asArr(data.Items);
      items.push(...pageItems);
      const totalPages = num(data.TotalPages, 1);
      if (page >= totalPages || pageItems.length === 0) break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Gracefully warn on optional endpoints instead of aborting the whole migration
      warnings.push(`Endpoint ${path} (strana ${page}) nebyl načten: ${msg}`);
      break;
    }
  }

  return items;
}

/**
 * Connects to iDoklad API v3 using `Client ID` & `Client Secret`, downloads the entire
 * company account (including all historical documents and exact recurring invoice schedules),
 * and returns a normalized `ManymiImportBundle`.
 */
export async function fetchBundleFromIdokladApi(
  creds: IdokladApiCredentials,
  options: IdokladApiFetchOptions = {},
): Promise<ManymiImportBundle> {
  const token = await fetchIdokladAccessToken(creds);
  const warnings: string[] = [];

  // 1. Agenda + CodeBooks
  const agendaResp = await fetchIdokladJson(token, "/Account/CurrentAgenda");
  const agenda = asRec(agendaResp.Data);

  let currencies: Rec[] = [];
  let banks: Rec[] = [];
  let countries: Rec[] = [];
  let constantSymbols: Rec[] = [];
  let paymentOptions: Rec[] = [];

  try {
    const cbResp = await fetchIdokladJson(token, "/System/GetCodeBooks");
    const cb = asRec(cbResp.Data);
    currencies = asArr(cb.Currencies);
    banks = asArr(cb.Banks);
    countries = asArr(cb.Countries);
    constantSymbols = asArr(cb.ConstantSymbols);
    paymentOptions = asArr(cb.PaymentOptions);
  } catch {
    [currencies, banks, countries, constantSymbols, paymentOptions] = await Promise.all([
      fetchIdokladPaged(token, "/Currencies", warnings, 5),
      fetchIdokladPaged(token, "/Banks", warnings, 5),
      fetchIdokladPaged(token, "/Countries", warnings, 5),
      fetchIdokladPaged(token, "/ConstantSymbols", warnings, 5),
      fetchIdokladPaged(token, "/PaymentOptions", warnings, 5),
    ]);
  }

  // 2. Core lists in parallel batches (staying polite under 200 req/min)
  const [
    bankAccounts,
    numericSequences,
    contacts,
    priceListItems,
    issuedInvoices,
    proformaInvoices,
    issuedTaxDocuments,
    creditNotes,
    salesOrders,
    salesReceipts,
  ] = await Promise.all([
    fetchIdokladPaged(token, "/BankAccounts", warnings, 5),
    fetchIdokladPaged(token, "/NumericSequences", warnings, 5),
    fetchIdokladPaged(token, "/Contacts", warnings, 25),
    fetchIdokladPaged(token, "/PriceListItems", warnings, 15),
    fetchIdokladPaged(token, "/IssuedInvoices", warnings, 40),
    fetchIdokladPaged(token, "/ProformaInvoices", warnings, 20),
    fetchIdokladPaged(token, "/IssuedTaxDocuments", warnings, 20),
    fetchIdokladPaged(token, "/CreditNotes", warnings, 20),
    fetchIdokladPaged(token, "/SalesOrders", warnings, 20),
    fetchIdokladPaged(token, "/SalesReceipts", warnings, 20),
  ]);

  // 3. Recurring invoices — fetch list, then detail for each if Items or RecurringSetting is missing
  const recurringList = await fetchIdokladPaged(token, "/RecurringInvoices", warnings, 10);
  const recurringInvoices: Rec[] = [];
  for (const r of recurringList) {
    const tpl = asRec(r.InvoiceTemplate);
    const set = asRec(r.RecurringSetting);
    const hasDetails = Object.keys(set).length > 0 && Array.isArray(tpl.Items) && tpl.Items.length > 0;
    if (hasDetails || !r.Id) {
      recurringInvoices.push(r);
    } else {
      try {
        const detail = await fetchIdokladJson(token, `/RecurringInvoices/${r.Id}`);
        recurringInvoices.push(asRec(detail.Data));
      } catch (err) {
        warnings.push(
          `Detail pravidelné faktury #${r.Id} se nepodařilo načíst: ${err instanceof Error ? err.message : String(err)}`,
        );
        recurringInvoices.push(r);
      }
    }
  }

  // 4. Payments, purchases, bank statements, cash
  const [issuedPayments, receivedInvoices, receivedReceipts, bankStatements, cashRegisters, cashVouchers] =
    await Promise.all([
      fetchIdokladPaged(token, "/IssuedDocumentPayments", warnings, 30),
      options.includePurchases !== false
        ? fetchIdokladPaged(token, "/ReceivedInvoices", warnings, 40)
        : Promise.resolve([]),
      options.includePurchases !== false
        ? fetchIdokladPaged(token, "/ReceivedReceipts", warnings, 20)
        : Promise.resolve([]),
      options.includeBankStatements !== false
        ? fetchIdokladPaged(token, "/BankStatements", warnings, 40)
        : Promise.resolve([]),
      options.includeCash !== false
        ? fetchIdokladPaged(token, "/CashRegisters", warnings, 5)
        : Promise.resolve([]),
      options.includeCash !== false
        ? fetchIdokladPaged(token, "/CashVouchers", warnings, 20)
        : Promise.resolve([]),
    ]);

  return mapIdokladApiDataToBundle({
    agenda,
    currencies,
    banks,
    countries,
    constantSymbols,
    paymentOptions,
    bankAccounts,
    numericSequences,
    contacts,
    priceListItems,
    issuedInvoices,
    proformaInvoices,
    issuedTaxDocuments,
    creditNotes,
    salesOrders,
    salesReceipts,
    recurringInvoices,
    issuedPayments,
    receivedInvoices,
    receivedReceipts,
    bankStatements,
    cashRegisters,
    cashVouchers,
    warnings,
  });
}

// Re-export todayIso usage check so unused imports stay clean
export { todayIso };
