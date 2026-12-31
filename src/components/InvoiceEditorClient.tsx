"use client";

import { defaultSalesVatClassification, usesVatClassification } from "@/lib/domain/vat-classification";
import { isUnusualClassification, VatClassificationSelect } from "@/components/VatClassificationSelect";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, Loader2, Plus, Printer, Search, Trash2 } from "lucide-react";
import {
  defaultSubjectToEet,
  isEetInForce,
  PAYMENT_KINDS,
  paymentKindOf,
  paymentKindParts,
  type PaymentKind,
} from "@/lib/domain/eet";
import { EetField } from "@/components/Eet";
import {
  addDaysIso,
  buildEpcSepaQr,
  buildSpayd,
  czechAccountToIban,
  daysBetweenIso,
  extractVariableSymbol,
  formatIban,
  isAutomaticVariableSymbol,
  validateDic,
  validateIco,
} from "@/lib/domain/czech";
import {
  calculateInvoiceTotals,
  DOC_TYPE_LABELS,
  formatCzk,
  formatDateCz,
  isStatutoryCzechVatRateChange,
  parseCzechAmountToMinor,
  parseCzechQuantityToMilli,
  rateToMilli,
  type AdvanceDeductionInput,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "@/lib/domain/money";
import {
  defaultLineTaxCategoryForRegime,
  deriveRegimeFromLegacyVatMode,
  deriveVatModeFromRegime,
  normalizeCompanyVatStatus,
  PDP_SUBJECT_CODES,
  VAT_REGIME_LABELS,
  type LineTaxCategory,
  type VatRegime,
} from "@/lib/domain/tax";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Hint } from "@/components/ui/tooltip";
import { InvoicePdfPreview } from "./InvoicePdfPreview";
import {
  bankCurrencyMismatch,
  chooseDocumentBankAccount,
  contactAccountCurrency,
  type StoredBankAccountSource,
} from "@/lib/domain/bank-account-choice";
import { INVOICE_FORM_VERSION } from "@/lib/invoice-form-version";
import { resolveContact, sameIdentifiers, sameName, samePartyIdentity, type PartyIdentity } from "@/lib/domain/contact-identity";
import { currencyOptions, resolveDocumentCurrency } from "@/lib/domain/currencies";
import {
  applyAresParty,
  bindCustomerOwner,
  changeCustomerEmail,
  changeCustomerIdentifiers,
  changeCustomerName,
  customerFromContact,
  initialCustomerOwner,
  removedCustomerEmail,
  type CustomerForm,
} from "@/lib/domain/customer-form";
import { documentSettlementNote, resolveDocumentLanguage, type DocumentLanguage } from "@/lib/domain/document-language";
import { parseSeriesNumber, suggestSequenceNumber, type SequenceOption } from "@/lib/domain/sequence-format";
import {
  amountsDifference,
  describeAmountsDifference,
  headerAmounts,
  sameDraftCalculation,
  type AmountsDifference,
  type AmountsDifferenceReason,
  type DraftCalculation,
  type StoredHeaderAmounts,
  type StoredLineAmounts,
} from "@/lib/domain/stored-amounts";
import type { BankSnapshot, PartySnapshot } from "@/lib/pdf/invoice-pdf";

interface ContactOption {
  id: string;
  name: string;
  ico: string;
  dic: string;
  vatPayer: boolean;
  street: string;
  city: string;
  zip: string;
  country: string;
  email: string;
  defaultDueDays: number | null;
  /** Výchozí měna odběratele (předvyplní se po výběru z adresáře). */
  defaultCurrency?: string | null;
  /** Výchozí účet firmy, na který odběratel platí. */
  defaultBankAccountId?: string | null;
  /** Výchozí jazyk dokladů odběratele (null = čeština). */
  defaultLanguage?: string | null;
  defaultDiscountPercent?: number;
}

interface BankOption {
  id: string;
  label: string;
  accountNumber: string;
  bankCode?: string | null;
  iban: string;
  swift: string;
  currency?: string | null;
  isDefault: boolean;
  createdAt?: string;
}

interface CatalogOption {
  id: string;
  name: string;
  unit: string;
  unitPriceMinor: number;
  /** Měna ceny v ceníku (cena se do položky přebírá číselně, bez přepočtu). */
  currency?: string;
  priceType: string;
  vatRate: number;
  vatClassification?: string | null;
}

interface EditableItem {
  id: string;
  description: string;
  quantityStr: string;
  unit: string;
  unitPriceStr: string;
  vatRate: number;
  taxCategory?: LineTaxCategory;
  pdpCode?: string;
  /** Ručně zvolené členění DPH; null = určí se podle režimu při vystavení. */
  vatClassification?: string | null;
  catalogItemId?: string | null;
  /** Režim ceny načtený z uloženého řádku (např. z importu); zachová se, dokud uživatel nezmění režim dokladu. */
  priceType?: PriceType;
}

export interface InvoiceEditorProps {
  mode: "create" | "edit";
  invoiceId?: string;
  /** `updatedAt` načteného konceptu; uložení nad jinou revizí server odmítne (409). */
  updatedAt?: string;
  /** Doklad navázaný na zálohu nebo opravovaný doklad: měna se nemění. */
  currencyLocked?: boolean;
  supplier: PartySnapshot;
  /** Výchozí měna firmy (Nastavení); použije se, když vybraný odběratel výchozí měnu nemá. */
  companyDefaultCurrency?: string;
  companyDefaultDueDays?: number;
  contacts: ContactOption[];
  bankAccounts: BankOption[];
  sequences: SequenceOption[];
  catalogItems?: CatalogOption[];
  initialData: {
    docType?: SalesDocType;
    relatedDocumentId?: string | null;
    settlementSourceNumber?: string;
    prefillWarning?: string;
    priceType?: PriceType;
    printLanguage?: DocumentLanguage;
    exchangeRateMilli?: number;
    exchangeRate?: number;
    exchangeRateAmount?: number;
    exchangeRateDate?: string;
    exchangeRateSource?: string;
    sequenceId: string;
    number: string;
    contactId: string;
    customer: PartySnapshot;
    issueDate: string;
    duzp: string;
    dueDays: number;
    dueDate: string;
    paymentMethod: "bank_transfer" | "cash" | "card";
    /** Prodejka: okolnost platby a výslovná volba „podléhá EET“ uloženého konceptu. */
    paymentChannel?: string | null;
    subjectToEet?: boolean | null;
    bankAccountId: string;
    bankAccountNumber: string;
    bankIban: string;
    bankSwift: string;
    variableSymbol: string;
    /** Výslovně zadaný VS uloženého konceptu (nepřepíše ho číslo dokladu, ani když se s ním shoduje). */
    explicitVariableSymbol?: string | null;
    /** Uložené částky konceptu (hlavička a řádky v pořadí položek); platí, dokud se nezmění výpočet. */
    storedAmounts?: { header: StoredHeaderAmounts; lines: StoredLineAmounts[] };
    constantSymbol: string;
    specificSymbol?: string;
    orderNumber: string;
    discountPercent: number;
    proformaDeductionMinor?: number;
    advanceDeductions?: AdvanceDeductionInput[];
    currency: string;
    /**
     * Měna / účet jsou výslovně dané (uložený doklad, šablona, vyúčtování zálohy, účet zvolený
     * ručně) — výběr odběratele ani změna měny je pak nepřepíše. Jinak se vybírají automaticky.
     */
    currencyExplicit?: boolean;
    bankExplicit?: boolean;
    /** Původ automaticky vybraného účtu (contact | currency | default), uloží se s dokladem. */
    bankAccountSource?: StoredBankAccountSource | null;
    vatMode: VatMode;
    vatRegime?: VatRegime;
    pdpCode?: string;
    originalDocumentNumber?: string;
    originalDuzp?: string;
    correctionReason?: string;
    correctionType?: string;
    roundToWhole: boolean;
    showQr: boolean;
    noteBefore: string;
    noteAfter: string;
    items: EditableItem[];
  };
}

/** Položky formuláře jako vstup výpočtu; stejný převod pro načtený i upravený stav. */
function calculationItems(items: EditableItem[], priceType: PriceType, keepLinePriceType: boolean, vatRegime: VatRegime) {
  return items.map((it) => ({
    description: it.description,
    // Záporné hodnoty (jen dobropis) posuzuje server; tiché oříznutí na nulu by změnilo částku.
    quantityMilli: parseCzechQuantityToMilli(it.quantityStr),
    unit: it.unit || "ks",
    unitPriceMinor: parseCzechAmountToMinor(it.unitPriceStr),
    priceType: it.priceType && keepLinePriceType ? it.priceType : priceType,
    catalogItemId: it.catalogItemId ?? null,
    vatRate: it.vatRate,
    taxCategory:
      vatRegime === "domestic"
        ? it.vatRate === 0
          ? (it.taxCategory ?? "standard")
          : "standard"
        : defaultLineTaxCategoryForRegime(vatRegime, it.vatRate),
  }));
}

/** § 36 odst. 5 ZDPH: zaokrouhlení na celé koruny jen pro CZK (hotovost automaticky, jinak volitelně). */
function roundsToWhole(currency: string, paymentMethod: string, roundToWhole: boolean): boolean {
  return currency === "CZK" ? paymentMethod === "cash" || roundToWhole : false;
}

const FORM_ERROR_TITLES = {
  issue: "Fakturu nelze vystavit",
  draft: "Koncept nelze uložit",
  delete: "Koncept nelze smazat",
} as const;

const defaultUnit = (lang: DocumentLanguage) => (lang === "en" ? "pcs" : "ks");

const DUE_PRESETS = [7, 14, 30, 60];

/** Radix Select nepovoluje prázdnou hodnotu položky — prázdný výběr mapujeme na tento sentinel. */
const NONE = "__none__";

const EU_PREFIX_COUNTRY: Record<string, string> = {
  AT: "Rakousko",
  BE: "Belgie",
  BG: "Bulharsko",
  CY: "Kypr",
  CZ: "Česká republika",
  DE: "Německo",
  DK: "Dánsko",
  EE: "Estonsko",
  EL: "Řecko",
  ES: "Španělsko",
  FI: "Finsko",
  FR: "Francie",
  HR: "Chorvatsko",
  HU: "Maďarsko",
  IE: "Irsko",
  IT: "Itálie",
  LT: "Litva",
  LU: "Lucembursko",
  LV: "Lotyšsko",
  MT: "Malta",
  NL: "Nizozemsko",
  PL: "Polsko",
  PT: "Portugalsko",
  RO: "Rumunsko",
  SE: "Švédsko",
  SI: "Slovinsko",
  SK: "Slovensko",
};

export function InvoiceEditorClient({
  mode,
  invoiceId,
  updatedAt,
  currencyLocked = false,
  supplier,
  companyDefaultCurrency = "CZK",
  companyDefaultDueDays = 14,
  contacts,
  bankAccounts,
  sequences,
  catalogItems = [],
  initialData,
}: InvoiceEditorProps) {
  const router = useRouter();
  const idempotencyKeyRef = useRef<string>(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `inv-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const submitLockRef = useRef(false);
  // Revize, ze které vychází stav formuláře. Drží se z načtení: obnovení stránky na pozadí změní
  // props, ale ne rozepsaný formulář.
  const [loadedUpdatedAt] = useState(updatedAt);
  const supplierVatStatus = normalizeCompanyVatStatus(supplier.vatStatus, supplier.vatPayer);
  const [docType, setDocType] = useState<SalesDocType>(initialData.docType ?? "invoice");
  const [currency, setCurrency] = useState((initialData.currency || "CZK").trim().toUpperCase());
  const initialRateNum =
    initialData.exchangeRate ?? (initialData.exchangeRateMilli ?? 1000) / 1000;
  const [exchangeRate, setExchangeRate] = useState<number>(initialRateNum);
  const [exchangeRateInput, setExchangeRateInput] = useState<string>(
    initialRateNum > 0 ? String(initialRateNum) : "",
  );
  const [exchangeRateAmount, setExchangeRateAmount] = useState<number>(
    initialData.exchangeRateAmount ?? 1,
  );
  const [exchangeRateSource, setExchangeRateSource] = useState<string>(() => {
    const rawSrc = initialData.exchangeRateSource;
    if ((initialData.currency || "CZK").trim().toUpperCase() === "CZK") return "czk";
    if (rawSrc === "import" || rawSrc === "ecb") {
      return initialRateNum > 0 ? "manual" : "cnb";
    }
    return rawSrc || "cnb";
  });
  const [advanceDeductions, setAdvanceDeductions] = useState<AdvanceDeductionInput[]>(
    () => initialData.advanceDeductions ?? [],
  );
  const [cnbDate, setCnbDate] = useState<string>(initialData.exchangeRateDate ?? "");
  const [cnbError, setCnbError] = useState<string>("");
  const [cnbLoading, setCnbLoading] = useState(false);
  const cnbFetchSeqRef = useRef(0);
  const [initialRateSource] = useState(exchangeRateSource);
  const initialPriceType: PriceType = initialData.priceType ?? "without_vat";
  const [priceType, setPriceType] = useState<PriceType>(
    initialData.priceType ?? "without_vat",
  );
  const [printLanguage, setPrintLanguage] = useState<DocumentLanguage>(initialData.printLanguage ?? "cs");
  // Jazyk uloženého dokladu a vyúčtování zálohy je daný; jinak se řídí odběratelem, dokud ho uživatel nezvolí.
  const [languageTouched, setLanguageTouched] = useState(
    mode === "edit" || Boolean(initialData.relatedDocumentId),
  );
  const initialIsDraftPlaceholder = /^KONCEPT-/i.test(initialData.number.trim());
  // Koncept bez čísla: nabídne se další číslo řady pro rok data vystavení.
  const draftSuggestion =
    mode === "edit" && initialIsDraftPlaceholder && !initialData.sequenceId
      ? suggestSequenceNumber(sequences, initialData.docType ?? "invoice", Number(initialData.issueDate.slice(0, 4)))
      : null;
  const [sequenceId, setSequenceId] = useState(draftSuggestion?.sequenceId ?? initialData.sequenceId);
  const [number, setNumber] = useState(draftSuggestion?.number ?? initialData.number);
  /** Číslo, které nabízí aplikace pro zvolenou řadu a rok (uživatel ho neměnil). */
  const suggestedNumber = (forDate: string) =>
    sequences.find((s) => s.id === sequenceId)?.nextFormatted ??
    suggestSequenceNumber(sequences, docType, Number(forDate.slice(0, 4))).number;
  /** Nový rok vystavení: číslo ani řada předchozího roku pro něj neplatí; vlastní číslo zůstane. */
  function changeIssueYear(next: string) {
    const year = Number(next.slice(0, 4));
    if (!Number.isInteger(year) || year < 2000 || next.slice(0, 4) === numberDate.slice(0, 4)) return;
    setNumberDate(next);
    const belongs =
      number === suggestedNumber(numberDate) ||
      sequences.some((s) => s.docType === docType && parseSeriesNumber(s, number) !== null);
    const restored =
      mode === "edit" && !initialIsDraftPlaceholder && docType === (initialData.docType ?? "invoice") &&
      year === Number(initialData.issueDate.slice(0, 4))
        ? { sequenceId: initialData.sequenceId, number: initialData.number }
        : suggestSequenceNumber(sequences, docType, year);
    setSequenceId(restored.sequenceId);
    if (belongs) setNumber(restored.number);
  }
  // Poslední platné datum, podle jehož roku je nabídnuté číslo (rozepsané datum rok na chvíli mění).
  const [numberDate, setNumberDate] = useState(initialData.issueDate);
  const [showDeleteDraftDialog, setShowDeleteDraftDialog] = useState(false);
  const [deletingDraft, setDeletingDraft] = useState(false);
  const [contactId, setContactId] = useState(initialData.contactId);
  const [customer, setCustomer] = useState<PartySnapshot>(initialData.customer);
  // Komu patří vyplněné údaje: při změně IČO / DIČ, názvu nebo načtení z ARES nesmí e-mail
  // předchozího odběratele zůstat u nového.
  const [customerOwner, setCustomerOwner] = useState(() =>
    initialCustomerOwner(initialData.customer, initialData.contactId || undefined),
  );
  function updateCustomer(change: (form: CustomerForm) => CustomerForm) {
    const next = change({ customer, owner: customerOwner });
    setCustomer(next.customer);
    setCustomerOwner(next.owner);
  }
  const removedEmail = removedCustomerEmail({ customer, owner: customerOwner }, contacts);
  // „Nový nebo ručně zadaný odběratel“ zvolený výslovně u těchto údajů: podle IČO / DIČ se nenaváže.
  const [detachedParty, setDetachedParty] = useState<PartyIdentity | null>(null);
  const contactDetached = detachedParty !== null && sameIdentifiers(detachedParty, customer);
  // Kontakt určuje stejné pravidlo jako server a MCP (`resolveContact`): vybraný kontakt platí, dokud
  // mu údaje neodporují, jinak rozhodne jednoznačná shoda IČO / DIČ (ruční zadání i ARES).
  // Uložený doklad a vyúčtování zálohy si beze změny odběratele drží svou vazbu.
  const byIdentifiers = useMemo(() => resolveContact(contacts, customer), [contacts, customer]);
  const linkedContact = useMemo(() => {
    const selected = contactId ? contacts.find((c) => c.id === contactId) : undefined;
    const keepsStoredLink =
      (mode === "edit" || Boolean(initialData.relatedDocumentId)) &&
      contactId === initialData.contactId &&
      samePartyIdentity(customer, initialData.customer);
    if (keepsStoredLink) return selected;
    if (contactDetached) return undefined;
    const explicit = selected ? resolveContact(contacts, customer, selected.id) : null;
    if (explicit?.kind === "match") return explicit.contact;
    return byIdentifiers.kind === "match" ? byIdentifiers.contact : undefined;
  }, [mode, contactId, contacts, customer, contactDetached, byIdentifiers, initialData.relatedDocumentId, initialData.contactId, initialData.customer]);
  const linkedContactId = linkedContact?.id ?? "";
  const [issueDate, setIssueDate] = useState(initialData.issueDate);
  const [duzp, setDuzp] = useState(initialData.duzp);
  const [dueDays, setDueDays] = useState<number>(initialData.dueDays);
  const [dueDate, setDueDate] = useState(initialData.dueDate);
  const [paymentMethod, setPaymentMethod] = useState(initialData.paymentMethod);
  const [paymentChannel, setPaymentChannel] = useState(initialData.paymentChannel ?? null);
  /** Ruční volba „podléhá EET“ na prodejce; null = výchozí podle způsobu a data. */
  const [eetChoice, setEetChoice] = useState<boolean | null>(initialData.subjectToEet ?? null);
  const [bankAccountId, setBankAccountId] = useState(initialData.bankAccountId);
  const [bankAccountNumber, setBankAccountNumber] = useState(initialData.bankAccountNumber);
  const [bankIban, setBankIban] = useState(initialData.bankIban);
  const [bankSwift, setBankSwift] = useState(initialData.bankSwift);
  // Priorita: ručně zvolená hodnota na dokladu > výchozí odběratele > účet v měně dokladu > výchozí účet.
  // Měna uloženého dokladu je daná (výběr odběratele ji nemění); účet jen, pokud byl zvolen výslovně
  // (původ volby se ukládá s dokladem, stejné pravidlo používá MCP update_invoice_draft).
  const [currencyTouched, setCurrencyTouched] = useState(
    mode === "edit" || Boolean(initialData.currencyExplicit),
  );
  const [bankTouched, setBankTouched] = useState(Boolean(initialData.bankExplicit));
  const [autoBankSource, setAutoBankSource] = useState<StoredBankAccountSource | null>(
    initialData.bankExplicit ? null : (initialData.bankAccountSource ?? null),
  );
  // Uložený VS, který není odvozený z čísla konceptu (zadaný ručně, přes MCP, z importu), zůstává;
  // předvyplněné budoucí číslo z řady ho nesmí přepsat.
  const [vsTouched, setVsTouched] = useState(
    mode === "edit" &&
      !isAutomaticVariableSymbol(
        initialData.variableSymbol,
        initialData.number,
        initialData.docType ?? "invoice",
        initialData.explicitVariableSymbol,
      ),
  );
  const [variableSymbol, setVariableSymbol] = useState(initialData.variableSymbol);
  const [constantSymbol, setConstantSymbol] = useState(initialData.constantSymbol);
  const [specificSymbol, setSpecificSymbol] = useState(initialData.specificSymbol ?? "");
  const [orderNumber, setOrderNumber] = useState(initialData.orderNumber);
  const [discountPercent, setDiscountPercent] = useState(initialData.discountPercent);
  // Splatnost a sleva nového dokladu se řídí odběratelem, dokud je uživatel (nebo šablona) neurčí.
  const [termsTouched, setTermsTouched] = useState({
    due: mode === "edit" || Boolean(initialData.currencyExplicit),
    discount: mode === "edit" || Boolean(initialData.currencyExplicit),
  });
  const [vatRegime, setVatRegime] = useState<VatRegime>(
    initialData.vatRegime ??
      deriveRegimeFromLegacyVatMode(
        initialData.vatMode,
        supplierVatStatus,
        initialData.customer.country,
        initialData.customer.dic,
      ),
  );
  const [pdpCode, setPdpCode] = useState(initialData.pdpCode || "4");
  const [originalDocumentNumber, setOriginalDocumentNumber] = useState(
    initialData.originalDocumentNumber ?? "",
  );
  const [originalDuzp, setOriginalDuzp] = useState(initialData.originalDuzp ?? "");
  const [correctionReason, setCorrectionReason] = useState(initialData.correctionReason ?? "");
  const [correctionType, setCorrectionType] = useState<"base_42" | "tax_43">(
    initialData.correctionType === "tax_43" ? "tax_43" : "base_42",
  );
  const vatMode: VatMode = deriveVatModeFromRegime(vatRegime);
  const [roundToWhole, setRoundToWhole] = useState(initialData.roundToWhole);
  const [showQr, setShowQr] = useState(initialData.showQr);
  const [noteBefore, setNoteBefore] = useState(initialData.noteBefore);
  const [noteAfter, setNoteAfter] = useState(initialData.noteAfter);
  const [items, setItems] = useState<EditableItem[]>(initialData.items);

  const [aresLoading, setAresLoading] = useState(false);
  const [aresStatus, setAresStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [aresFlash, setAresFlash] = useState(false);
  const [taxVerifyLoading, setTaxVerifyLoading] = useState(false);
  const [taxVerifyStatus, setTaxVerifyStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [formError, updateFormError] = useState("");
  // Co se nepovedlo: určuje nadpis hlášení (uložení konceptu není vystavení).
  const [failedAction, setFailedAction] = useState<keyof typeof FORM_ERROR_TITLES>("issue");
  function setFormError(message: string, action: keyof typeof FORM_ERROR_TITLES = "issue") {
    updateFormError(message);
    setFailedAction(action);
    if (message) requestAnimationFrame(() => {
      errorRef.current?.focus();
      errorRef.current?.scrollIntoView({ block: "center" });
    });
  }
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!formError) return;
    errorRef.current?.focus();
    errorRef.current?.scrollIntoView({ block: "center" });
  }, [formError]);
  const [submitting, setSubmitting] = useState<"draft" | "issue" | null>(null);
  /** Vystavení čeká na potvrzení přepočtu (409 ze serveru): uložené a přepočtené částky. */
  const [pendingRecalculation, setPendingRecalculation] = useState<{
    amounts: AmountsDifference;
    reason: AmountsDifferenceReason;
  } | null>(null);

  // Rozepsaný doklad: před zavřením nebo obnovením stránky se zeptáme, ať se změny neztratí.
  const dirtyRef = useRef(false);
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const receiptKind = paymentKindOf(paymentMethod, paymentChannel);
  const receiptPayment = paymentKindParts(receiptKind);
  const effectiveRound = roundsToWhole(currency, paymentMethod, roundToWhole);

  const currencyChoices = useMemo(() => currencyOptions(currency), [currency]);

  // Nový doklad předvyplněný v cizí měně (výchozí měna odběratele nebo firmy) bez kurzu: načíst kurz ČNB k DUZP.
  useEffect(() => {
    if (mode === "create" && currency !== "CZK" && exchangeRateSource === "cnb" && !cnbDate) {
      void fetchCnbRateForDate(currency, duzp);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const allowedVatRegimes = useMemo<VatRegime[]>(() => {
    if (supplierVatStatus === "non_vat_payer") return ["non_vat"];
    if (supplierVatStatus === "identified_person") {
      return ["non_vat", "eu_service_rc", "third_country_service"];
    }
    return [
      "domestic",
      "domestic_rc_92a",
      "eu_service_rc",
      "eu_goods_exempt",
      "export_goods_exempt",
      "third_country_service",
      "exempt_without_credit",
    ];
  }, [supplierVatStatus]);

  const sequencesForDocType = useMemo(() => {
    const filtered = sequences.filter((s) => !s.docType || s.docType === docType);
    return filtered;
  }, [sequences, docType]);

  /** Neplátce členění nemá; u dokladu bez DPH se nevyplňuje. */
  const showVatClassification = usesVatClassification(supplierVatStatus) && vatRegime !== "non_vat";

  const parsedItems = useMemo(
    () =>
      calculationItems(items, priceType, priceType === initialPriceType, vatRegime).map((calc, i) => ({
        // ID uložené položky se posílá zpět (server ho zachová); nové řádky (row-…) ID nemají.
        ...(mode === "edit" && !items[i]!.id.startsWith("row-") ? { id: items[i]!.id } : {}),
        ...calc,
      })),
    [items, priceType, initialPriceType, vatRegime, mode],
  );

  const exchangeRateMilli = useMemo(
    () =>
      currency === "CZK"
        ? 1000
        : rateToMilli(exchangeRate, exchangeRateAmount),
    [currency, exchangeRate, exchangeRateAmount],
  );

  const fxUntouched =
    mode === "edit" &&
    currency === initialData.currency &&
    exchangeRate === initialRateNum &&
    exchangeRateAmount === (initialData.exchangeRateAmount ?? 1) &&
    exchangeRateSource === initialRateSource &&
    cnbDate === (initialData.exchangeRateDate ?? "");

  const calculation = useMemo<DraftCalculation>(
    () => ({
      items: parsedItems,
      vatMode,
      vatRegime,
      roundToWhole: effectiveRound,
      discountPercent,
      priceType,
      proformaDeductionMinor: initialData.proformaDeductionMinor,
      advanceDeductions: advanceDeductions.length > 0 ? advanceDeductions : undefined,
      duzp,
      currency,
      exchangeRate: currency === "CZK" ? 1 : exchangeRate,
      exchangeRateAmount: currency === "CZK" ? 1 : exchangeRateAmount,
    }),
    [
      parsedItems,
      vatMode,
      vatRegime,
      effectiveRound,
      discountPercent,
      priceType,
      initialData.proformaDeductionMinor,
      advanceDeductions,
      duzp,
      currency,
      exchangeRate,
      exchangeRateAmount,
    ],
  );
  const calculatedTotals = useMemo(() => calculateInvoiceTotals(calculation), [calculation]);

  // Uložené částky konceptu platí, dokud úprava nezmění výpočet (stejně to posoudí server). Import
  // může být zaokrouhlený jinak než náš výpočet: editor, náhled PDF i QR ukazují uloženou částku.
  const storedAmounts = mode === "edit" ? initialData.storedAmounts : undefined;
  const [loadedCalculation] = useState(calculation);
  const keepsStoredAmounts = useMemo(
    () => Boolean(storedAmounts) && sameDraftCalculation(loadedCalculation, calculation),
    [storedAmounts, loadedCalculation, calculation],
  );
  const totals = useMemo(() => {
    if (!keepsStoredAmounts || !storedAmounts) return calculatedTotals;
    const { header, lines } = storedAmounts;
    return {
      ...calculatedTotals,
      items: calculatedTotals.items.map((it, i) => ({
        ...it,
        subtotalMinor: lines[i]?.subtotalMinor ?? it.subtotalMinor,
        vatMinor: lines[i]?.vatMinor ?? it.vatMinor,
        totalMinor: lines[i]?.totalMinor ?? it.totalMinor,
      })),
      subtotalMinor: header.subtotalMinor,
      vatTotalMinor: calculatedTotals.vatTotalMinor + header.vatTotalMinor - calculatedTotals.taxableVatTotalMinor,
      roundingMinor: header.roundingMinor,
      totalMinor: header.totalMinor,
    };
  }, [keepsStoredAmounts, storedAmounts, calculatedTotals]);
  // Větu o vyúčtování zálohy skládá aplikace z jazyka a odpočtu, stejně ji vytiskne PDF; od textu uživatele je oddělená.
  const settlementNote =
    docType === "invoice" && initialData.settlementSourceNumber
      ? documentSettlementNote(printLanguage, {
          proformaNumber: initialData.settlementSourceNumber,
          currency,
          deductedMinor: totals.proformaDeductionMinor,
          deductions: advanceDeductions,
        })
      : "";
  const storedDifference =
    keepsStoredAmounts && storedAmounts ? amountsDifference(storedAmounts.header, calculatedTotals) : null;

  const configurableDeductionTargets = useMemo(() => {
    if (advanceDeductions.length === 0) return [];
    // Vycházíme ze zdrojových položek před § 37a přepočtem (shodně s `findAmbiguousAdvanceTargetRates`),
    // aby výběr cílové sazby nikdy neskryl ani nezkreslil volby po spotřebování příslušného pásma.
    const baseByRate = new Map<number, number>();
    for (const it of totals.items) {
      baseByRate.set(
        it.effectiveVatRate,
        (baseByRate.get(it.effectiveVatRate) ?? 0) + it.subtotalMinor,
      );
    }
    const positiveSupplyRates = Array.from(baseByRate.entries())
      .filter(([, base]) => base > 0)
      .map(([r]) => r)
      .sort((a, b) => b - a);
    if (positiveSupplyRates.length < 2) return [];
    return advanceDeductions
      .map((d, idx) => {
        if (!d.wasTaxed || d.totalMinor === 0 || d.taxRate <= 0) return null;
        const candidates = positiveSupplyRates.filter(
          (r) =>
            r === d.taxRate ||
            isStatutoryCzechVatRateChange(d.taxRate, d.sourceDate ?? "", r, duzp),
        );
        if (candidates.length < 2 && typeof d.targetTaxRate !== "number") return null;
        return { idx, deduction: d, candidates };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
  }, [advanceDeductions, totals.items, duzp]);

  const computedIban = useMemo(
    () => bankIban || czechAccountToIban(bankAccountNumber),
    [bankIban, bankAccountNumber],
  );

  const selectedBank = bankAccounts.find((b) => b.id === bankAccountId);
  const bankCurrencyWarning = selectedBank
    ? bankCurrencyMismatch(selectedBank, bankTouched ? "explicit" : (autoBankSource ?? "explicit"), currency)
    : null;

  const effectiveVs = vsTouched
    ? variableSymbol
    : number.trim().toUpperCase().startsWith("KONCEPT-")
      ? variableSymbol
      : extractVariableSymbol(number, docType);

  const spaydString = useMemo(() => {
    if (
      !showQr ||
      !computedIban ||
      paymentMethod !== "bank_transfer" ||
      totals.totalMinor <= 0 ||
      docType === "quote" ||
      docType === "credit_note" ||
      docType === "tax_document" ||
      docType === "sales_receipt"
    ) {
      return "";
    }
    const compactIban = computedIban.replace(/\s+/g, "").toUpperCase();
    const msg = `${DOC_TYPE_LABELS[docType].short} ${number}`;
    if (currency === "EUR") {
      return buildEpcSepaQr({
        iban: compactIban,
        bic: bankSwift,
        beneficiaryName: supplier.name,
        amountMinor: totals.totalMinor,
        currency: "EUR",
        remittanceText: msg,
      });
    }
    return buildSpayd({
      iban: compactIban,
      bic: bankSwift,
      amountMinor: totals.totalMinor,
      currency,
      dueDate,
      variableSymbol: effectiveVs,
      constantSymbol,
      specificSymbol,
      message: msg,
    });
  }, [
    showQr,
    computedIban,
    bankSwift,
    supplier.name,
    paymentMethod,
    totals.totalMinor,
    currency,
    docType,
    dueDate,
    effectiveVs,
    constantSymbol,
    specificSymbol,
    number,
  ]);

  async function fetchCnbRateForDate(targetCurrency: string, targetDate: string) {
    const seq = ++cnbFetchSeqRef.current;
    if (targetCurrency === "CZK") {
      setExchangeRate(1);
      setExchangeRateInput("1");
      setExchangeRateAmount(1);
      setExchangeRateSource("czk");
      setCnbDate("");
      setCnbError("");
      setCnbLoading(false);
      return;
    }
    setCnbLoading(true);
    setCnbError("");
    try {
      const qs = new URLSearchParams({ currency: targetCurrency });
      if (targetDate) qs.set("date", targetDate);
      const res = await fetch(`/api/cnb?${qs.toString()}`);
      const json = await res.json();
      if (seq !== cnbFetchSeqRef.current) return;
      if (!res.ok) {
        setCnbError(json.error ?? `Nepodařilo se načíst kurz ČNB pro ${targetCurrency}.`);
        return;
      }
      const q = json.quote ?? json.quotes?.[targetCurrency];
      const rateNum =
        typeof q?.rateNumeric === "number"
          ? q.rateNumeric
          : typeof q?.rate === "number"
            ? q.rate
            : Number(String(q?.rate ?? "").replace(",", "."));
      if (q && Number.isFinite(rateNum) && rateNum > 0) {
        setExchangeRate(rateNum);
        setExchangeRateInput(String(rateNum));
        setExchangeRateAmount(q.amount || 1);
        setExchangeRateSource("cnb");
        setCnbDate(json.publishedDate || json.date || "");
      } else {
        setCnbError(`Kurz ČNB pro ${targetCurrency} nebyl nalezen.`);
      }
    } catch {
      if (seq !== cnbFetchSeqRef.current) return;
      setCnbError("Chyba spojení při načítání kurzu ČNB — zadejte kurz ručně.");
    } finally {
      if (seq === cnbFetchSeqRef.current) {
        setCnbLoading(false);
      }
    }
  }

  /** Účet podle pravidla priority (bez ručního výběru): výchozí odběratele > měna dokladu > výchozí. */
  function autoSelectBank(targetCurrency: string, contactDefaultBankAccountId: string | null | undefined) {
    if (bankTouched || bankAccounts.length === 0) return;
    const { account, selection } = chooseDocumentBankAccount(bankAccounts, {
      currency: targetCurrency,
      contactDefaultBankAccountId,
    });
    setAutoBankSource(selection === "none" || selection === "explicit" ? null : selection);
    if (account && account.id !== bankAccountId) applyBank(account.id);
  }

  async function handleCurrencyChange(nextCurrency: string) {
    setCurrencyTouched(true);
    autoSelectBank(nextCurrency, linkedContact?.defaultBankAccountId);
    await applyCurrency(nextCurrency);
  }

  async function applyCurrency(nextCurrency: string) {
    setCurrency(nextCurrency);
    if (nextCurrency !== "CZK") {
      setExchangeRate(0);
      setExchangeRateInput("");
      setExchangeRateAmount(1);
      setExchangeRateSource("cnb");
      setCnbDate("");
    }
    await fetchCnbRateForDate(nextCurrency, duzp);
  }

  async function handleVerifyDic() {
    const dic = customer.dic.trim().toUpperCase();
    if (!validateDic(dic)) {
      setTaxVerifyStatus({
        ok: false,
        text: "Zadejte platné DIČ / EU VAT ID (např. CZ27082440 nebo DE123456789).",
      });
      return;
    }
    setTaxVerifyLoading(true);
    setTaxVerifyStatus(null);
    try {
      const res = await fetch("/api/tax-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dic, contactId: linkedContactId || undefined }),
      });
      const json = await res.json();
      if (!res.ok) {
        setTaxVerifyStatus({ ok: false, text: json.error ?? "Ověření DIČ selhalo." });
        return;
      }
      const okParts: string[] = [];
      const errParts: string[] = [];

      if (json.adis) {
        if (json.adis.checked) {
          if (json.adis.unreliable) {
            errParts.push("ADIS: NESPOLEHLIVÝ PLÁTCE DPH (§ 109 ZDPH)");
          } else if (json.adis.isVatPayer) {
            okParts.push(
              `ADIS: spolehlivý plátce DPH (${json.adis.publishedAccounts?.length ?? 0} zveř. účtů)`,
            );
          } else {
            errParts.push("ADIS: subjekt není evidován jako plátce DPH");
          }
        } else {
          errParts.push(`ADIS nedostupný: ${json.adis.error ?? "ověření neproběhlo"}`);
        }
      }

      if (json.vies) {
        if (json.vies.checked) {
          if (json.vies.valid) {
            okParts.push(
              `VIES: platné EU DIČ${json.vies.consultationNumber ? ` (č. ${json.vies.consultationNumber})` : ""}`,
            );
          } else {
            errParts.push("VIES: neplatné EU DIČ");
          }
        } else {
          errParts.push(`VIES nedostupný: ${json.vies.error ?? "ověření neproběhlo"}`);
        }
      }

      if (Array.isArray(json.warnings) && json.warnings.length > 0) {
        for (const w of json.warnings as string[]) {
          if (!errParts.some((e) => e.includes(w))) errParts.push(w);
        }
      }

      const allText = [...okParts, ...errParts].join(" · ");
      if (errParts.length > 0 || okParts.length === 0) {
        setTaxVerifyStatus({
          ok: false,
          text: allText || "Registr ADIS / VIES nevrátil potvrzení ověření.",
        });
      } else {
        setTaxVerifyStatus({
          ok: true,
          text: allText,
        });
      }
    } catch {
      setTaxVerifyStatus({ ok: false, text: "Chyba spojení s ADIS / VIES." });
    } finally {
      setTaxVerifyLoading(false);
    }
  }

  function addCatalogItem(catId: string) {
    const cat = catalogItems.find((c) => c.id === catId);
    if (!cat) return;
    setItems((prev) => {
      const isFirstEmpty =
        prev.length === 1 && !prev[0].description.trim() && !prev[0].unitPriceStr.trim();
      const nextRow: EditableItem = {
        id: `row-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        description: cat.name,
        quantityStr: "1",
        unit: cat.unit,
        unitPriceStr: String((cat.unitPriceMinor / 100).toFixed(2)).replace(".", ","),
        vatRate: supplier.vatPayer ? cat.vatRate : 0,
        vatClassification: cat.vatClassification ?? null,
        catalogItemId: cat.id,
      };
      return isFirstEmpty ? [nextRow] : [...prev, nextRow];
    });
  }

  const duzpGapDays = daysBetweenIso(duzp, issueDate);

  function handleSelectContact(id: string) {
    setContactId(id);
    setDetachedParty(id ? null : { ico: customer.ico, dic: customer.dic });
    const found = contacts.find((c) => c.id === id);
    if (!found) return;
    updateCustomer(() => customerFromContact(found));
    applyContactDefaults(found);
    setAresStatus(null);
  }

  function changeLanguage(next: DocumentLanguage) {
    setPrintLanguage(next);
    // Výchozí jednotka zatím nevyplněných řádků; vyplněné položky se nepřekládají.
    setItems((prev) =>
      prev.map((it) =>
        !it.description.trim() && !it.unitPriceStr.trim() && (it.unit === "ks" || it.unit === "pcs")
          ? { ...it, unit: defaultUnit(next) }
          : it,
      ),
    );
  }

  /** Měna, účet a jazyk podle odběratele; `undefined` = odběratel bez kontaktu (výchozí měna a účet firmy). */
  function applyContactDefaults(contact: ContactOption | undefined) {
    // Výchozí měna a účet odběratele; ručně zvolené hodnoty na dokladu mají přednost.
    // Navázaný doklad (vyúčtování zálohy, opravný doklad) musí zůstat v měně zdroje.
    // Nezamčená měna se vyhodnotí znovu: výchozí odběratele (jinak měna jeho účtu) > firmy (stejně jako
    // nová faktura na serveru a MCP create_invoice), takže po přepnutí z eurového odběratele
    // na odběratele bez preference se vrátí měna firmy.
    const keepCurrency =
      currencyTouched || currencyLocked || Boolean(initialData.relatedDocumentId) || advanceDeductions.length > 0;
    const nextCurrency = keepCurrency
      ? currency
      : resolveDocumentCurrency({
          contactDefault: contact?.defaultCurrency,
          contactAccountCurrency: contactAccountCurrency(bankAccounts, contact?.defaultBankAccountId),
          companyDefault: companyDefaultCurrency,
        }).currency;
    autoSelectBank(nextCurrency, contact?.defaultBankAccountId);
    if (nextCurrency !== currency) void applyCurrency(nextCurrency);
    if (!languageTouched) {
      changeLanguage(resolveDocumentLanguage({ contactDefault: contact?.defaultLanguage }).language);
    }
    if (!termsTouched.discount) setDiscountPercent(contact?.defaultDiscountPercent ?? 0);
    if (!termsTouched.due) {
      const days = contact?.defaultDueDays ?? companyDefaultDueDays;
      setDueDays(days);
      setDueDate(addDaysIso(issueDate, days));
    }
  }

  // Zrušená nebo obnovená vazba (ruční změna IČO / DIČ, ARES) změní i automatickou měnu a účet.
  const previousLinkedContactId = useRef(linkedContactId);
  useEffect(() => {
    if (previousLinkedContactId.current === linkedContactId) return;
    previousLinkedContactId.current = linkedContactId;
    applyContactDefaults(linkedContact);
  }, [linkedContactId]); // eslint-disable-line react-hooks/exhaustive-deps

  function handleSelectBank(id: string) {
    setBankTouched(true);
    applyBank(id);
  }

  function applyBank(id: string) {
    setBankAccountId(id);
    const found = bankAccounts.find((b) => b.id === id);
    if (!found) return;
    setBankAccountNumber(found.accountNumber);
    setBankIban(found.iban || czechAccountToIban(found.accountNumber));
    setBankSwift(found.swift);
  }

  async function handleAresLookup() {
    const check = validateIco(customer.ico);
    if (!check.valid) {
      setAresStatus({ ok: false, text: check.error ?? "Neplatné IČO." });
      return;
    }
    setAresLoading(true);
    setAresStatus(null);
    try {
      const res = await fetch(`/api/ares/${check.normalized}`);
      const json = await res.json();
      if (!res.ok) {
        setAresStatus({ ok: false, text: json.error ?? "Subjekt nebyl v ARES nalezen." });
        return;
      }
      const d = json.data;
      updateCustomer((form) => applyAresParty(form, d, contacts));
      // Vazbu určí `resolveContact` z nových údajů: vybraný kontakt zůstane, jen když jim neodporuje.
      setDetachedParty(null);
      setAresFlash(true);
      setTimeout(() => setAresFlash(false), 900);
      setAresStatus({
        ok: true,
        text: `Ověřeno v ARES ${formatDateCz(d.verifiedAt)} · ${
          d.vatPayer ? "plátce DPH" : "neplátce DPH"
        }${d.city ? ` · ${d.city}` : ""}`,
      });
    } catch {
      setAresStatus({ ok: false, text: "Chyba komunikace s ARES." });
    } finally {
      setAresLoading(false);
    }
  }

  function updateItem(id: string, patch: Partial<EditableItem>) {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  }

  function addItem() {
    setItems((prev) => [
      ...prev,
      {
        id: `row-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        description: "",
        quantityStr: "1",
        unit: defaultUnit(printLanguage),
        unitPriceStr: "",
        vatRate: supplier.vatPayer ? 21 : 0,
      },
    ]);
  }

  function removeItem(id: string) {
    setItems((prev) => (prev.length > 1 ? prev.filter((it) => it.id !== id) : prev));
  }

  /** `confirmed` = částky, které uživatel odsouhlasil v dialogu po odmítnutém vystavení. */
  async function handleSubmit(action: "draft" | "issue", confirmed?: StoredHeaderAmounts) {
    setFormError("");
    if (!customer.name.trim() && docType !== "sales_receipt") {
      setFormError("Vyplňte odběratele (nebo jej načtěte podle IČO z ARES).", action);
      return;
    }
    const validItems = parsedItems.map((it, i) => ({
      ...it,
      vatClassification: showVatClassification ? (items[i]!.vatClassification ?? null) : null,
    })).filter((it) => it.description.trim().length > 0);
    if (validItems.length === 0) {
      setFormError("Vyplňte popis alespoň jedné položky faktury.", action);
      return;
    }

    if (submitLockRef.current) return;
    submitLockRef.current = true;
    setSubmitting(action);
    let navigated = false;
    try {
      const requestIdempotencyKey =
        mode === "create" ? `${idempotencyKeyRef.current}:${action}` : undefined;
      // Uložení konceptu nespotřebuje ani nezabere předvyplněné číslo řady; přidělí se až při vystavení.
      const keepsPlaceholder =
        mode === "edit" &&
        action === "draft" &&
        initialIsDraftPlaceholder &&
        number === suggestedNumber(issueDate);
      const payload = {
        action: mode === "create" ? action : action === "issue" ? "issue" : "update",
        ...(mode === "edit" && confirmed
          ? {
              confirmRecalculatedTotalMinor: confirmed.totalMinor,
              confirmRecalculatedVatTotalMinor: confirmed.vatTotalMinor,
            }
          : {}),
        // Vyúčtování zálohy: server vystaví jen částky, které jsou právě vidět (platby se mohly změnit).
        ...(mode === "create" && initialData.relatedDocumentId
          ? { expectedAmounts: confirmed ?? headerAmounts(totals) }
          : {}),
        ...(mode === "edit" && loadedUpdatedAt ? { expectedUpdatedAt: loadedUpdatedAt } : {}),
        formVersion: INVOICE_FORM_VERSION,
        docType,
        idempotencyKey: requestIdempotencyKey,
        sequenceId: sequenceId || null,
        number: keepsPlaceholder ? initialData.number : number.trim(),
        contactId: linkedContactId || null,
        // Nový odběratel se do adresáře založí při vystavení. Výslovně nenavázaný, který v něm je, se
        // nezakládá podruhé ani nenaváže.
        saveContact: !(contactDetached && byIdentifiers.kind !== "none"),
        customer,
        issueDate,
        duzp,
        dueDate,
        paymentMethod,
        ...(docType === "sales_receipt"
          ? { paymentChannel: receiptPayment.channel, subjectToEet: isEetInForce(issueDate) ? eetChoice : null }
          : {}),
        bankAccountId: bankAccountId || null,
        bankAccountSource: bankTouched ? "explicit" : autoBankSource,
        bankAccountNumber,
        bankIban: computedIban,
        bankSwift,
        // Při novém dokladu bez ruční úpravy VS pošleme prázdný VS — server jej vždy
        // odvodí ze skutečně přiděleného čísla (ochrana proti kolizi při souběžném vystavení).
        variableSymbol: vsTouched
          ? effectiveVs
          : mode === "create"
            ? ""
            : keepsPlaceholder
              ? initialData.variableSymbol
              : effectiveVs,
        variableSymbolSource: vsTouched ? "explicit" : "auto",
        constantSymbol,
        specificSymbol,
        orderNumber,
        discountPercent,
        currency,
        ...(mode === "create"
          ? {
              currencySource: currencyTouched || currencyLocked ? "explicit" : "auto",
              printLanguageSource: languageTouched ? "explicit" : "auto",
            }
          : {}),
        // Nedotčený kurz uložení konceptu neposílá: server nechá uložený, i když chybí nebo je z importu.
        ...(action === "draft" && fxUntouched
          ? {}
          : {
              exchangeRateMilli,
              exchangeRate: currency === "CZK" ? "1" : String(exchangeRate),
              exchangeRateAmount: currency === "CZK" ? 1 : exchangeRateAmount,
              exchangeRateDate: currency === "CZK" ? null : cnbDate || null,
              exchangeRateSource: currency === "CZK" ? "czk" : exchangeRateSource,
            }),
        printLanguage,
        priceType,
        vatMode,
        vatRegime,
        pdpCode: vatRegime === "domestic_rc_92a" ? pdpCode : "",
        originalDocumentNumber:
          docType === "credit_note" || docType === "debit_note" ? originalDocumentNumber : "",
        originalDuzp:
          docType === "credit_note" || docType === "debit_note" ? originalDuzp || null : null,
        correctionReason:
          docType === "credit_note" || docType === "debit_note" ? correctionReason : "",
        correctionType:
          docType === "credit_note" || docType === "debit_note" ? correctionType : "",
        roundToWhole: effectiveRound,
        showQr,
        ...(initialData.relatedDocumentId ? { relatedDocumentId: initialData.relatedDocumentId } : {}),
        ...(advanceDeductions.length > 0
          ? {
              proformaDeductionMinor: advanceDeductions.reduce(
                (a, d) => a + Math.max(0, d.totalMinor),
                0,
              ),
              advanceDeductionTargets: advanceDeductions.map((d) => ({
                sourceTaxDocumentId: d.sourceTaxDocumentId ?? null,
                sourceNumber: d.sourceNumber ?? null,
                taxRate: d.taxRate,
                targetTaxRate: typeof d.targetTaxRate === "number" ? d.targetTaxRate : null,
              })),
            }
          : {}),
        noteBefore,
        noteAfter,
        items: validItems,
      };

      const url = mode === "create" ? "/api/invoices" : `/api/invoices/${invoiceId}`;
      const method = mode === "create" ? "POST" : "PATCH";
      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(requestIdempotencyKey ? { "Idempotency-Key": requestIdempotencyKey } : {}),
        },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (json.code === "amounts_confirmation_required" && json.amounts) {
        setPendingRecalculation({
          amounts: json.amounts as AmountsDifference,
          reason: json.reason === "changed" ? "changed" : "stored",
        });
        return;
      }
      if (!res.ok) {
        setFormError(json.error ?? "Nepodařilo se uložit fakturu.", action);
        return;
      }

      const targetId = mode === "create" ? json.id : invoiceId;
      dirtyRef.current = false;
      navigated = true;
      // Tvrdý přechod zaručí, že tlačítka zůstanou zamčená po celou dobu navigace a u konceptu
      // na téže URL (/faktury/[id]) se okamžitě zobrazí vystavený doklad místo editoru konceptu.
      if (typeof window !== "undefined") {
        window.location.assign(`/faktury/${targetId}`);
      } else {
        router.replace(`/faktury/${targetId}`);
        router.refresh();
      }
    } catch {
      setFormError("Chyba spojení se serverem.", action);
    } finally {
      if (!navigated) {
        submitLockRef.current = false;
        setSubmitting(null);
      }
    }
  }

  async function handleDeleteDraft() {
    if (!invoiceId || deletingDraft) return;
    setDeletingDraft(true);
    setFormError("");
    try {
      const res = await fetch(`/api/invoices/${encodeURIComponent(invoiceId)}`, {
        method: "DELETE",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setShowDeleteDraftDialog(false);
        setFormError(json.error ?? "Koncept se nepodařilo smazat.", "delete");
        return;
      }
      dirtyRef.current = false;
      if (typeof window !== "undefined") {
        window.location.assign("/faktury");
      } else {
        router.replace("/faktury");
        router.refresh();
      }
    } catch {
      setShowDeleteDraftDialog(false);
      setFormError("Chyba spojení se serverem při mazání konceptu.", "delete");
    } finally {
      setDeletingDraft(false);
    }
  }

  const bankSnapshot: BankSnapshot = {
    accountNumber: bankAccountNumber,
    iban: computedIban,
    swift: bankSwift,
  };

  return (
    <div
      className="container invoice-editor"
      onInput={() => {
        dirtyRef.current = true;
      }}
      onChange={() => {
        dirtyRef.current = true;
      }}
    >
      <div className="page-head no-print">
        <div>
          <p className="eyebrow">
            <Link
              href="/faktury"
              className="text-muted-foreground hover:text-foreground underline-offset-4 hover:underline"
            >
              Faktury
            </Link>{" "}
            /{" "}
            {mode === "create"
              ? initialData.settlementSourceNumber
                ? `Vyúčtování zálohy ${initialData.settlementSourceNumber}`
                : "Nová faktura"
              : "Koncept"}
          </p>
          <h1 className="display h-page num">
            {mode === "create"
              ? `${DOC_TYPE_LABELS[docType].short} ${number}`
              : initialIsDraftPlaceholder && !draftSuggestion
                ? `Koncept (${DOC_TYPE_LABELS[docType].short})`
                : `${DOC_TYPE_LABELS[docType].short} ${number}`}
          </h1>
        </div>
        <div className="editor-actions flex flex-wrap items-center gap-2.5">
          <Button className="editor-print" type="button" variant="ghost" size="sm" onClick={() => window.print()}>
            <Printer className="size-3.5" />
            Tisk náhledu
          </Button>
          {mode === "edit" && invoiceId && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-destructive"
              disabled={submitting !== null || deletingDraft}
              onClick={() => setShowDeleteDraftDialog(true)}
            >
              <Trash2 className="size-3.5" />
              Smazat koncept
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={submitting !== null || deletingDraft}
            onClick={() => handleSubmit("draft")}
          >
            {submitting === "draft" ? "Ukládám…" : "Uložit koncept"}
          </Button>
          <Button
            type="button"
            disabled={submitting !== null || deletingDraft}
            onClick={() => handleSubmit("issue")}
          >
            {submitting === "issue"
              ? "Vystavuji…"
              : docType === "credit_note"
                ? "Vystavit dobropis"
                : docType === "debit_note"
                  ? "Vystavit vrubopis"
                  : docType === "proforma"
                    ? "Vystavit zálohu"
                    : docType === "sales_receipt"
                      ? "Vystavit prodejku"
                      : docType === "quote"
                        ? "Vystavit nabídku"
                        : "Vystavit fakturu"}
          </Button>
        </div>
      </div>

      {initialData.prefillWarning && !formError && (
        <Alert variant="destructive" className="mb-6 no-print">
          <AlertTitle>Upozornění k vyúčtování zálohy</AlertTitle>
          <AlertDescription>{initialData.prefillWarning}</AlertDescription>
        </Alert>
      )}

      {formError && (
        <Alert ref={errorRef} tabIndex={-1} role="alert" variant="destructive" className="editor-error mb-6 no-print">
          <AlertTitle>{FORM_ERROR_TITLES[failedAction]}</AlertTitle>
          <AlertDescription>{formError}</AlertDescription>
        </Alert>
      )}

      <div className="editor-layout">
        {/* LEFT COLUMN: NUMBERED FORM */}
        <div className="no-print">
          {/* 01 Odběratel */}
          <section className="editor-section">
            <div className="editor-section__head">
              <span className="editor-section__num">01</span>
              <h2 className="h3">Odběratel</h2>
            </div>

            <div className="space-y-4">
              {contacts.length > 0 && (
                <div className="space-y-1.5">
                  <Label htmlFor="contact-picker">Vybrat z adresáře (volitelné)</Label>
                  <Select
                    value={linkedContactId || NONE}
                    onValueChange={(v) => handleSelectContact(v === NONE ? "" : v)}
                  >
                    <SelectTrigger id="contact-picker">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>Nový nebo ručně zadaný odběratel</SelectItem>
                      {contacts.map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name} {c.ico ? `(IČO ${c.ico})` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {!linkedContact && !contactDetached && byIdentifiers.kind === "ambiguous" && (
                    <p className="text-xs text-destructive">
                      {byIdentifiers.message} Vyberte správný kontakt z adresáře, nebo{" "}
                      <button
                        type="button"
                        className="font-medium underline underline-offset-4"
                        onClick={() => handleSelectContact("")}
                      >
                        pokračujte bez vazby na kontakt
                      </button>
                      .
                    </p>
                  )}
                  {linkedContact && !initialData.relatedDocumentId && customer.name.trim() && !sameName(linkedContact.name, customer.name) && (
                    <p id="contact-name-differs" className="text-xs text-muted-foreground">
                      Navázaný kontakt se v adresáři jmenuje „{linkedContact.name}“, jeho e-mail se proto na doklad
                      nepřebírá. Pokud jde o jinou firmu,{" "}
                      <button
                        type="button"
                        className="font-medium underline underline-offset-4"
                        onClick={() => handleSelectContact("")}
                      >
                        pokračujte bez vazby na kontakt
                      </button>
                      .
                    </p>
                  )}
                  {contactDetached && byIdentifiers.kind !== "none" && (
                    <p className="text-xs text-muted-foreground">
                      Doklad zůstane bez vazby na kontakt z adresáře.
                    </p>
                  )}
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="cust-ico">IČO — zadejte 8 číslic a načtěte z ARES</Label>
                <div className="flex gap-2.5">
                  <Input
                    id="cust-ico"
                    className={`num min-w-0 ${aresStatus && !aresStatus.ok ? "border-destructive" : ""}`}
                    inputMode="numeric"
                    placeholder="např. 27082440"
                    value={customer.ico}
                    onChange={(e) => {
                      const ico = e.target.value;
                      updateCustomer((form) => changeCustomerIdentifiers(form, { ico }, contacts));
                      setAresStatus(null);
                    }}
                    onBlur={() => updateCustomer(bindCustomerOwner)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleAresLookup();
                      }
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={aresLoading}
                    onClick={() => void handleAresLookup()}
                  >
                    {aresLoading ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Search className="size-4" />
                    )}
                    {aresLoading ? "Načítám ARES…" : "Načíst z ARES"}
                  </Button>
                </div>
                {aresStatus && (
                  <p
                    className={`flex items-center gap-1.5 text-xs ${
                      aresStatus.ok ? "text-muted-foreground" : "text-destructive"
                    }`}
                  >
                    {aresStatus.ok && <CheckCircle2 className="size-3.5 text-emerald-700" />}
                    {aresStatus.text}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="cust-name">Název firmy nebo jméno</Label>
                <Input
                  id="cust-name"
                  className={aresFlash ? "input--flash" : ""}
                  value={customer.name}
                  onChange={(e) => {
                    const name = e.target.value;
                    updateCustomer((form) => changeCustomerName(form, name, contacts));
                  }}
                  onBlur={() => updateCustomer(bindCustomerOwner)}
                  placeholder="Nordbyte a.s."
                />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="cust-dic">DIČ / EU VAT ID (volitelné)</Label>
                  <div className="flex gap-2">
                    <Input
                      id="cust-dic"
                      className={`num min-w-0 ${aresFlash ? "input--flash" : ""}`}
                      value={customer.dic}
                      onChange={(e) => {
                        const rawDic = e.target.value;
                        const prefix = rawDic.trim().toUpperCase().slice(0, 2);
                        const inferredCountry = EU_PREFIX_COUNTRY[prefix];
                        updateCustomer((form) => {
                          const { country } = form.customer;
                          const domestic = !country || country === "Česká republika" || country === "CZ";
                          return changeCustomerIdentifiers(
                            form,
                            {
                              dic: rawDic,
                              vatPayer: Boolean(rawDic.trim()),
                              country: inferredCountry && domestic ? inferredCountry : country,
                            },
                            contacts,
                          );
                        });
                        setTaxVerifyStatus(null);
                      }}
                      onBlur={() => updateCustomer(bindCustomerOwner)}
                      placeholder="CZ27082440"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={taxVerifyLoading || !customer.dic.trim()}
                      onClick={() => void handleVerifyDic()}
                    >
                      {taxVerifyLoading ? "Ověřuji…" : "ADIS / VIES"}
                    </Button>
                  </div>
                  {taxVerifyStatus && (
                    <p
                      className={`text-xs ${
                        taxVerifyStatus.ok ? "text-muted-foreground" : "text-destructive font-medium"
                      }`}
                    >
                      {taxVerifyStatus.text}
                    </p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cust-email">E-mail (volitelné)</Label>
                  <Input
                    id="cust-email"
                    type="email"
                    value={customer.email ?? ""}
                    onChange={(e) => {
                      const email = e.target.value;
                      updateCustomer((form) => changeCustomerEmail(form, email, contacts));
                    }}
                    onBlur={() => updateCustomer(bindCustomerOwner)}
                    placeholder="fakturace@firma.cz"
                  />
                  {removedEmail && (
                    <p className="text-xs text-muted-foreground">
                      E-mail {removedEmail} patřil předchozímu odběrateli, proto byl odebrán.{" "}
                      <button
                        type="button"
                        className="underline underline-offset-2 hover:text-foreground"
                        onClick={() => updateCustomer((form) => changeCustomerEmail(form, removedEmail, contacts))}
                      >
                        Ponechat e-mail
                      </button>
                    </p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="cust-street">Ulice</Label>
                  <Input
                    id="cust-street"
                    className={aresFlash ? "input--flash" : ""}
                    value={customer.street}
                    onChange={(e) => setCustomer((p) => ({ ...p, street: e.target.value }))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cust-city">Obec</Label>
                  <Input
                    id="cust-city"
                    className={aresFlash ? "input--flash" : ""}
                    value={customer.city}
                    onChange={(e) => setCustomer((p) => ({ ...p, city: e.target.value }))}
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="cust-zip">PSČ</Label>
                  <Input
                    id="cust-zip"
                    className={`num ${aresFlash ? "input--flash" : ""}`}
                    value={customer.zip}
                    onChange={(e) => setCustomer((p) => ({ ...p, zip: e.target.value }))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cust-country">Země</Label>
                  <Input
                    id="cust-country"
                    className={aresFlash ? "input--flash" : ""}
                    value={customer.country ?? "Česká republika"}
                    onChange={(e) => setCustomer((p) => ({ ...p, country: e.target.value }))}
                    placeholder="Česká republika / Německo / USA"
                  />
                </div>
              </div>
            </div>
          </section>

          {/* 02 Doklad */}
          <section className="editor-section">
            <div className="editor-section__head">
              <span className="editor-section__num">02</span>
              <h2 className="h3">Doklad</h2>
            </div>

            <div className="space-y-4">
              <div className={`grid grid-cols-1 gap-4 ${mode === "create" ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
                {mode === "create" && (
                  <div className="space-y-1.5">
                    <Label htmlFor="inv-doctype">Typ dokladu</Label>
                    <Select
                      value={docType}
                      onValueChange={(v) => {
                        const nextType = v as SalesDocType;
                        setDocType(nextType);
                        const suggested = suggestSequenceNumber(sequences, nextType, Number(numberDate.slice(0, 4)));
                        setNumber(suggested.number);
                        setSequenceId(suggested.sequenceId);
                        if (nextType === "sales_receipt") {
                          setPaymentMethod("cash");
                          setPaymentChannel(null);
                          setEetChoice(null);
                        }
                      }}
                    >
                      <SelectTrigger id="inv-doctype">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="invoice">Vydaná faktura</SelectItem>
                        <SelectItem value="proforma">Zálohová faktura</SelectItem>
                        <SelectItem value="credit_note">Dobropis (opravný DD)</SelectItem>
                        <SelectItem value="debit_note">Vrubopis (opravný DD)</SelectItem>
                        <SelectItem value="quote">Cenová nabídka</SelectItem>
                        <SelectItem value="sales_receipt">Prodejka (zjednodušený DD)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="inv-currency">Měna (kurz ČNB k DUZP)</Label>
                  <Select
                    value={currency}
                    onValueChange={(v) => void handleCurrencyChange(v)}
                    disabled={currencyLocked || Boolean(initialData.relatedDocumentId)}
                  >
                    <SelectTrigger id="inv-currency" className="num">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {currencyChoices.map((c) => (
                        <SelectItem key={c.code} value={c.code}>
                          {c.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {currency !== "CZK" && (
                    <div className="space-y-1 pt-1">
                      <div className="flex items-center gap-1.5">
                        <Input
                          type="text"
                          inputMode="decimal"
                          aria-label="Směnný kurz"
                          className="h-7 w-24 num text-xs"
                          value={exchangeRateInput}
                          onChange={(e) => {
                            // Zruší případný probíhající ČNB požadavek, aby nepřepsal ručně zadaný kurz
                            cnbFetchSeqRef.current += 1;
                            setCnbLoading(false);
                            const raw = e.target.value;
                            setExchangeRateInput(raw);
                            const normalized = raw.trim().replace(",", ".");
                            if (!normalized) {
                              setExchangeRate(0);
                              setExchangeRateSource("manual");
                              return;
                            }
                            const v = Number(normalized);
                            if (Number.isFinite(v) && v >= 0) {
                              setExchangeRate(v);
                              setExchangeRateSource("manual");
                            }
                          }}
                        />
                        <span className="text-xs text-muted-foreground num">
                          Kč / {exchangeRateAmount} {currency}
                          {cnbDate ? ` (${cnbDate})` : ""}
                          {cnbLoading ? " · načítám…" : ""}
                        </span>
                      </div>
                      {cnbError && <p className="text-xs text-destructive">{cnbError}</p>}
                    </div>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="inv-lang">Jazyk dokladu</Label>
                  <Select
                    value={printLanguage}
                    onValueChange={(v) => {
                      setLanguageTouched(true);
                      changeLanguage(v as DocumentLanguage);
                    }}
                  >
                    <SelectTrigger id="inv-lang">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="cs">Čeština</SelectItem>
                      <SelectItem value="en">Angličtina (EN)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="inv-num">Číslo dokladu</Label>
                  <Input
                    id="inv-num"
                    className="num"
                    value={number}
                    onChange={(e) => setNumber(e.target.value)}
                  />
                </div>
                {sequencesForDocType.length > 0 ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="inv-seq">Číselná řada</Label>
                    <Select
                      value={sequenceId}
                      onValueChange={(v) => {
                        setSequenceId(v);
                        const s = sequencesForDocType.find((x) => x.id === v);
                        if (s) setNumber(s.nextFormatted);
                      }}
                    >
                      <SelectTrigger id="inv-seq">
                        <SelectValue placeholder="Vyberte číselnou řadu…" />
                      </SelectTrigger>
                      <SelectContent>
                        {sequencesForDocType.map((s) => (
                          <SelectItem key={s.id} value={s.id}>
                            {s.name} ({s.nextFormatted})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <Label htmlFor="inv-order">Číslo objednávky (volitelné)</Label>
                    <Input
                      id="inv-order"
                      className="num"
                      value={orderNumber}
                      onChange={(e) => setOrderNumber(e.target.value)}
                    />
                  </div>
                )}
              </div>

              {sequencesForDocType.length > 0 && (
                <div className="space-y-1.5">
                  <Label htmlFor="inv-order-create">Číslo objednávky (volitelné)</Label>
                  <Input
                    id="inv-order-create"
                    className="num"
                    value={orderNumber}
                    onChange={(e) => setOrderNumber(e.target.value)}
                    placeholder="OBJ-2026-01"
                  />
                </div>
              )}

              {(docType === "credit_note" || docType === "debit_note") && (
                <Card className="p-3.5 space-y-3 border-foreground/40">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Náležitosti opravného daňového dokladu (§ 45 ZDPH)
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor="orig-num">Číslo původního dokladu</Label>
                      <Input
                        id="orig-num"
                        className="num"
                        value={originalDocumentNumber}
                        onChange={(e) => setOriginalDocumentNumber(e.target.value)}
                        placeholder="2026-0001"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="orig-duzp">DUZP původního dokladu</Label>
                      <Input
                        id="orig-duzp"
                        type="date"
                        className="num"
                        value={originalDuzp}
                        onChange={(e) => setOriginalDuzp(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor="corr-type">Typ opravy (ZDPH)</Label>
                      <Select
                        value={correctionType}
                        onValueChange={(v) => setCorrectionType(v as "base_42" | "tax_43")}
                      >
                        <SelectTrigger id="corr-type">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="base_42">§ 42 — Oprava základu daně</SelectItem>
                          <SelectItem value="tax_43">§ 43 — Oprava výše daně</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="corr-reason">Důvod opravy</Label>
                      <Input
                        id="corr-reason"
                        value={correctionReason}
                        onChange={(e) => setCorrectionReason(e.target.value)}
                        placeholder="např. Reklamace / vrácení zboží / dodatečná sleva"
                      />
                    </div>
                  </div>
                </Card>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="inv-issue">Datum vystavení</Label>
                  <Input
                    id="inv-issue"
                    type="date"
                    className="num"
                    value={issueDate}
                    onChange={(e) => {
                      const next = e.target.value;
                      setIssueDate(next);
                      changeIssueYear(next);
                      setDuzp(next);
                      setDueDate(addDaysIso(next, dueDays));
                      if (currency !== "CZK" && exchangeRateSource === "cnb") {
                        void fetchCnbRateForDate(currency, next);
                      }
                    }}
                  />
                </div>
                {docType !== "proforma" && docType !== "quote" && (
                  <div className="space-y-1.5">
                    <Label htmlFor="inv-duzp">DUZP</Label>
                    <Input
                      id="inv-duzp"
                      type="date"
                      className="num"
                      value={duzp}
                      onChange={(e) => {
                        const nextDuzp = e.target.value;
                        setDuzp(nextDuzp);
                        if (currency !== "CZK" && exchangeRateSource === "cnb") {
                          void fetchCnbRateForDate(currency, nextDuzp);
                        }
                      }}
                    />
                    {duzpGapDays > 15 && (
                      <p className="text-xs text-destructive">
                        Upozornění: daňový doklad má být vystaven do 15 dnů od DUZP ({duzpGapDays} dní).
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <Label>Splatnost</Label>
                <div className="flex flex-wrap items-center gap-3">
                  <ToggleGroup
                    type="single"
                    variant="default"
                    size="sm"
                    className="inline-flex flex-nowrap gap-0 rounded-[3px] border border-border bg-card p-0.5"
                    aria-label="Splatnost ve dnech"
                    value={DUE_PRESETS.includes(dueDays) ? String(dueDays) : ""}
                    onValueChange={(v) => {
                      if (!v) return;
                      const d = Number(v);
                      setTermsTouched((prev) => ({ ...prev, due: true }));
                      setDueDays(d);
                      setDueDate(addDaysIso(issueDate, d));
                    }}
                  >
                    {DUE_PRESETS.map((d) => (
                      <ToggleGroupItem key={d} value={String(d)} className="h-8 px-3 num">
                        {d} dní
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                  <span className="num text-xs text-muted-foreground">→ {formatDateCz(dueDate)}</span>
                </div>
              </div>

              {allowedVatRegimes.length > 1 && (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="inv-vatregime">Daňový režim (ZDPH)</Label>
                    <Select value={vatRegime} onValueChange={(v) => setVatRegime(v as VatRegime)}>
                      <SelectTrigger id="inv-vatregime">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {allowedVatRegimes.map((reg) => (
                          <SelectItem key={reg} value={reg}>
                            {VAT_REGIME_LABELS[reg].cs}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {vatRegime === "domestic_rc_92a" && (
                    <div className="space-y-1.5">
                      <Label htmlFor="inv-pdp">Kód předmětu plnění PDP (§ 92a–92g)</Label>
                      <Select value={pdpCode} onValueChange={(v) => setPdpCode(v)}>
                        <SelectTrigger id="inv-pdp">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {PDP_SUBJECT_CODES.map((c) => (
                            <SelectItem key={c.code} value={c.code}>
                              {c.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* 03 Platba */}
          <section className="editor-section">
            <div className="editor-section__head">
              <span className="editor-section__num">03</span>
              <h2 className="h3">Platba</h2>
            </div>

            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="pay-method">Forma úhrady</Label>
                  {docType === "sales_receipt" ? (
                    <Select
                      value={receiptKind}
                      onValueChange={(v) => {
                        const next = paymentKindParts(v as PaymentKind);
                        setPaymentMethod(next.method);
                        setPaymentChannel(next.channel);
                        setEetChoice(null);
                      }}
                    >
                      <SelectTrigger id="pay-method">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {PAYMENT_KINDS.map((k) => (
                          <SelectItem key={k.value} value={k.value}>
                            {k.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Select
                      value={paymentMethod}
                      onValueChange={(v) => setPaymentMethod(v as "bank_transfer" | "cash" | "card")}
                    >
                      <SelectTrigger id="pay-method">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="bank_transfer">Bankovní převod</SelectItem>
                        <SelectItem value="card">Platební kartou</SelectItem>
                        <SelectItem value="cash">Hotově</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                </div>

                {bankAccounts.length > 0 ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="pay-bank">Bankovní účet</Label>
                    <Select value={bankAccountId} onValueChange={(v) => handleSelectBank(v)}>
                      <SelectTrigger id="pay-bank" className="num">
                        <SelectValue placeholder="Vyberte bankovní účet…" />
                      </SelectTrigger>
                      <SelectContent>
                        {bankAccounts.map((b) => (
                          <SelectItem key={b.id} value={b.id}>
                            {b.label} ({b.accountNumber})
                            {b.currency && b.currency.toUpperCase() !== "CZK" ? ` · ${b.currency.toUpperCase()}` : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {!selectedBank && (bankAccountNumber || computedIban) && (
                      <p className="text-xs text-muted-foreground">
                        Na dokladu je účet {bankAccountNumber || formatIban(computedIban)}, který firma v Nastavení
                        nemá. Zůstane beze změny, dokud nevyberete jiný.
                      </p>
                    )}
                    {bankCurrencyWarning && (
                      <p className="text-xs text-muted-foreground">{bankCurrencyWarning}</p>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <Label htmlFor="pay-acc-raw">Číslo účtu</Label>
                    <Input
                      id="pay-acc-raw"
                      className="num"
                      value={bankAccountNumber}
                      onChange={(e) => {
                        setBankAccountNumber(e.target.value);
                        setBankIban(czechAccountToIban(e.target.value));
                      }}
                      placeholder="19-2000145399/0800"
                    />
                  </div>
                )}
              </div>

              {docType === "sales_receipt" && (
                <EetField
                  id="receipt-eet"
                  checked={eetChoice ?? defaultSubjectToEet({ ...receiptPayment, date: issueDate })}
                  date={issueDate}
                  onChange={setEetChoice}
                />
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="pay-vs">Variabilní symbol</Label>
                  <Input
                    id="pay-vs"
                    className="num"
                    inputMode="numeric"
                    value={effectiveVs}
                    onChange={(e) => {
                      setVsTouched(true);
                      setVariableSymbol(e.target.value.replace(/\D/g, "").slice(0, 10));
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pay-ks">Konstantní symbol</Label>
                  <Input
                    id="pay-ks"
                    className="num"
                    inputMode="numeric"
                    value={constantSymbol}
                    onChange={(e) => setConstantSymbol(e.target.value.replace(/\D/g, "").slice(0, 4))}
                    placeholder="0308"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pay-ss">Specifický symbol</Label>
                  <Input
                    id="pay-ss"
                    className="num"
                    inputMode="numeric"
                    value={specificSymbol}
                    onChange={(e) => setSpecificSymbol(e.target.value.replace(/\D/g, "").slice(0, 10))}
                    placeholder="volitelné"
                  />
                </div>
              </div>

              <label className="inline-flex items-center gap-2.5 text-sm font-medium cursor-pointer">
                <Checkbox checked={showQr} onCheckedChange={(c) => setShowQr(c === true)} />
                Zobrazit QR Platbu (SPAYD) na faktuře
              </label>

              {computedIban && (
                <p className="text-xs text-muted-foreground mono break-all">
                  IBAN: {formatIban(computedIban)}
                  {spaydString ? ` · ${spaydString}` : ""}
                </p>
              )}
            </div>
          </section>

          {/* 04 Položky */}
          <section className="editor-section">
            <div className="editor-section__head">
              <span className="editor-section__num">04</span>
              <h2 className="h3">Položky</h2>
            </div>

            <div className="space-y-3">
              {items.map((item, idx) => {
                const calc = totals.items[idx];
                return (
                  <Card key={item.id} className="p-3.5 space-y-2.5">
                    <div className="flex gap-2">
                      <Input
                        className="h-9"
                        placeholder="Popis položky nebo služby…"
                        aria-label={`Popis položky ${idx + 1}`}
                        value={item.description}
                        onChange={(e) => updateItem(item.id, { description: e.target.value })}
                      />
                      {items.length > 1 && (
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          className="h-9 w-9 shrink-0"
                          aria-label="Odebrat položku"
                          onClick={() => removeItem(item.id)}
                        >
                          <Trash2 className="size-4 text-muted-foreground" />
                        </Button>
                      )}
                    </div>

                    <div
                      className={`grid gap-2 items-center ${
                        vatMode === "standard"
                          ? "grid-cols-[60px_56px_minmax(0,1fr)_72px] sm:grid-cols-[72px_72px_1fr_82px_auto]"
                          : "grid-cols-[64px_60px_minmax(0,1fr)] sm:grid-cols-[80px_80px_1fr_auto]"
                      }`}
                    >
                      <Input
                        className="h-9 num text-right"
                        inputMode="decimal"
                        aria-label="Množství"
                        value={item.quantityStr}
                        onChange={(e) => updateItem(item.id, { quantityStr: e.target.value })}
                      />
                      <Input
                        className="h-9"
                        aria-label="Jednotka"
                        value={item.unit}
                        onChange={(e) => updateItem(item.id, { unit: e.target.value })}
                      />
                      <Input
                        className="h-9 num text-right"
                        inputMode="decimal"
                        aria-label="Cena za jednotku bez DPH"
                        placeholder="Cena bez DPH"
                        value={item.unitPriceStr}
                        onChange={(e) => updateItem(item.id, { unitPriceStr: e.target.value })}
                      />
                      {vatMode === "standard" && (
                        <Select
                          value={String(item.vatRate)}
                          onValueChange={(v) => updateItem(item.id, { vatRate: Number(v) })}
                        >
                          <SelectTrigger className="h-9 num gap-1 px-2" aria-label="Sazba DPH">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="21">21 %</SelectItem>
                            <SelectItem value="12">12 %</SelectItem>
                            <SelectItem value="0">0 %</SelectItem>
                          </SelectContent>
                        </Select>
                      )}
                      <span className="num col-span-full whitespace-nowrap text-right font-bold text-sm sm:col-span-1 sm:min-w-[88px]">
                        {formatCzk(calc.subtotalMinor, { currency })}
                      </span>
                    </div>

                    {vatRegime === "domestic" && item.vatRate === 0 && (
                      <div className="flex items-center gap-2 pt-1">
                        <span className="text-xs text-muted-foreground whitespace-nowrap">
                          Důvod 0 % DPH:
                        </span>
                        <Select
                          value={item.taxCategory ?? "standard"}
                          onValueChange={(v) =>
                            updateItem(item.id, { taxCategory: v as LineTaxCategory })
                          }
                        >
                          <SelectTrigger className="h-8 text-xs" aria-label="Kategorie 0 % DPH">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="standard">Vyberte zákonný důvod 0 % DPH…</SelectItem>
                            <SelectItem value="exempt_books_71i">Knihy — osvobozeno (§ 71i ZDPH)</SelectItem>
                            <SelectItem value="exempt_without_credit">
                              Osvobozeno bez nároku na odpočet (§ 51 ZDPH)
                            </SelectItem>
                            <SelectItem value="out_of_scope">
                              Mimo předmět DPH / přeúčtování (§ 36 odst. 11)
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    )}

                    {showVatClassification && (
                      <div className="space-y-1 pt-1">
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-muted-foreground whitespace-nowrap">Členění DPH:</span>
                          <VatClassificationSelect
                            direction="sale"
                            vatRegime={vatRegime}
                            value={item.vatClassification ?? null}
                            emptyLabel={`Podle režimu (${
                              defaultSalesVatClassification({
                                vatStatus: supplierVatStatus,
                                vatRegime,
                                taxCategory: parsedItems[idx]!.taxCategory,
                                vatRate: item.vatRate,
                              }) ?? "neurčeno"
                            })`}
                            ariaLabel={`Členění DPH položky ${idx + 1}`}
                            className="h-8 min-w-0 text-xs"
                            onChange={(code) => updateItem(item.id, { vatClassification: code })}
                          />
                        </div>
                        {isUnusualClassification("sale", item.vatClassification, vatRegime) && (
                          <p className="text-xs text-muted-foreground">
                            Kód není pro režim DPH tohoto dokladu obvyklý. Ověřte ho s účetní.
                          </p>
                        )}
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>

            <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <Button type="button" variant="outline" size="sm" onClick={addItem}>
                  <Plus className="size-3.5" />
                  Přidat položku
                </Button>
                {catalogItems.length > 0 && (
                  <Select
                    value={NONE}
                    onValueChange={(v) => {
                      if (v !== NONE) addCatalogItem(v);
                    }}
                  >
                    <SelectTrigger aria-label="Přidat z ceníku" className="h-8 w-52 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>+ Přidat z ceníku…</SelectItem>
                      {catalogItems.map((cat) => (
                        <SelectItem key={cat.id} value={cat.id}>
                          {cat.name} ({formatCzk(cat.unitPriceMinor, { currency: cat.currency })})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-4">
                {vatMode === "standard" && (
                  <Select value={priceType} onValueChange={(v) => setPriceType(v as PriceType)}>
                    <SelectTrigger
                      aria-label="Typ zadávané ceny"
                      className="h-9 w-36 py-1 text-xs leading-normal"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="without_vat">Ceny bez DPH</SelectItem>
                      <SelectItem value="with_vat">Ceny s DPH</SelectItem>
                    </SelectContent>
                  </Select>
                )}
                <Label className="inline-flex items-center gap-1.5">
                  Sleva %
                  <Input
                    type="number"
                    min={0}
                    max={100}
                    className="h-8 w-16 num text-right"
                    value={discountPercent}
                    onChange={(e) => {
                      setTermsTouched((prev) => ({ ...prev, discount: true }));
                      setDiscountPercent(Math.min(100, Math.max(0, Number(e.target.value) || 0)));
                    }
                    }
                  />
                </Label>

                <Hint
                  label={
                    currency !== "CZK"
                      ? "Zaokrouhlování na celé koruny dle § 36 odst. 5 ZDPH platí pouze pro CZK."
                      : undefined
                  }
                >
                  <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
                    <Checkbox
                      checked={effectiveRound}
                      disabled={currency !== "CZK" || paymentMethod === "cash"}
                      onCheckedChange={(c) => setRoundToWhole(c === true)}
                    />
                    Zaokrouhlit{currency !== "CZK" ? " (jen CZK)" : ""}
                  </label>
                </Hint>
              </div>
            </div>

            {configurableDeductionTargets.length > 0 && (
              <div className="mt-4 rounded-md border border-border bg-muted/30 p-3 space-y-2">
                <p className="text-xs font-medium text-foreground">
                  Cílová sazba DPH pro zdaněné zálohy (§ 37a ZDPH)
                </p>
                <div className="space-y-2">
                  {configurableDeductionTargets.map(({ idx, deduction, candidates }) => (
                    <div
                      key={`${deduction.sourceTaxDocumentId ?? deduction.sourceNumber ?? idx}-${deduction.taxRate}`}
                      className="flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <span className="text-muted-foreground">
                        Záloha {deduction.sourceNumber || `#${idx + 1}`} (původně {deduction.taxRate} %)
                      </span>
                      <Select
                        value={
                          typeof deduction.targetTaxRate === "number" &&
                          candidates.includes(deduction.targetTaxRate)
                            ? String(deduction.targetTaxRate)
                            : NONE
                        }
                        onValueChange={(rawVal) => {
                          const nextTarget = rawVal === NONE ? null : Number(rawVal);
                          setAdvanceDeductions((prev) =>
                            prev.map((row, rIdx) =>
                              rIdx === idx ? { ...row, targetTaxRate: nextTarget } : row,
                            ),
                          );
                        }}
                      >
                        <SelectTrigger
                          aria-label={`Cílová sazba DPH pro zálohu ${deduction.sourceNumber || idx + 1}`}
                          className="h-8 w-36 py-1 text-xs"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>Vyberte sazbu…</SelectItem>
                          {candidates.map((r) => (
                            <SelectItem key={r} value={String(r)}>
                              {r} %
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {totals.proformaDeductionMinor > 0 && (
              <div className="mt-4 space-y-1.5 border-t border-border pt-3 text-sm">
                <div className="flex items-baseline justify-between text-muted-foreground">
                  <span>Celkem za položky</span>
                  <span className="num font-medium text-foreground">
                    {formatCzk(totals.subtotalMinor + totals.vatTotalMinor, { currency })}
                  </span>
                </div>
                <div className="flex items-baseline justify-between text-muted-foreground">
                  <span>
                    Odpočet zaplacené zálohy
                    {initialData.settlementSourceNumber
                      ? ` (${initialData.settlementSourceNumber})`
                      : ""}
                  </span>
                  <span className="num font-semibold text-foreground">
                    −{formatCzk(totals.proformaDeductionMinor, { currency })}
                  </span>
                </div>
              </div>
            )}

            <div className="mt-5 flex items-baseline justify-between border-t border-border pt-4">
              <span className="font-semibold text-muted-foreground">Celkem k úhradě</span>
              <span className="display num text-3xl">
                {formatCzk(totals.totalMinor, { currency })}
              </span>
            </div>
            {storedDifference && (
              <p className="mt-2 text-xs text-muted-foreground" data-testid="stored-amounts-note">
                {describeAmountsDifference(storedDifference, currency)} Koncept si uložené částky ponechá, přepočet
                potvrdíte při vystavení.
              </p>
            )}
          </section>

          {/* 05 Text na faktuře */}
          <section className="editor-section">
            <div className="editor-section__head">
              <span className="editor-section__num">05</span>
              <h2 className="h3">Text na faktuře</h2>
            </div>
            <div className="space-y-4">
              <div className="space-y-1.5">
                {settlementNote && (
                  <p id="settlement-note" className="text-sm text-muted-foreground">
                    Nad úvodní text se automaticky doplní: „{settlementNote}“
                  </p>
                )}
                <Label htmlFor="note-before">Úvodní text nad položkami (volitelné)</Label>
                <Textarea
                  id="note-before"
                  value={noteBefore}
                  onChange={(e) => setNoteBefore(e.target.value)}
                  placeholder="Fakturujeme Vám provedené práce dle smlouvy…"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="note-after">Text pod položkami (volitelné)</Label>
                <Textarea
                  id="note-after"
                  value={noteAfter}
                  onChange={(e) => setNoteAfter(e.target.value)}
                  placeholder="Děkujeme za spolupráci."
                />
              </div>
            </div>
          </section>
        </div>

        {/* RIGHT COLUMN: LIVE A4 PREVIEW */}
        <aside className="preview-sticky">
          <InvoicePdfPreview
            label={`Náhled faktury ${number}`}
            data={{
              number,
              status: "draft",
              docType,
              printLanguage,
              priceType,
              proformaDeductionMinor: totals.proformaDeductionMinor,
              advanceDeductions,
              issueDate,
              duzp,
              dueDate,
              paymentMethod,
              variableSymbol: effectiveVs,
              constantSymbol,
              specificSymbol,
              orderNumber,
              currency,
              exchangeRate: currency === "CZK" ? 1 : exchangeRate,
              exchangeRateAmount: currency === "CZK" ? 1 : exchangeRateAmount,
              exchangeRateDate: currency === "CZK" ? null : cnbDate || null,
              exchangeRateSource: currency === "CZK" ? "czk" : exchangeRateSource,
              exchangeRateMilli,
              vatMode,
              vatRegime,
              pdpCode: vatRegime === "domestic_rc_92a" ? pdpCode : "",
              originalDocumentNumber:
                docType === "credit_note" || docType === "debit_note" ? originalDocumentNumber : "",
              originalDuzp:
                docType === "credit_note" || docType === "debit_note" ? originalDuzp || null : null,
              correctionReason:
                docType === "credit_note" || docType === "debit_note" ? correctionReason : "",
              roundToWhole: effectiveRound,
              discountPercent,
              showQr,
              spaydString,
              noteBefore,
              settlementNote,
              noteAfter,
              supplier,
              customer,
              bank: bankSnapshot,
              storedAmounts: keepsStoredAmounts ? storedAmounts?.header : undefined,
              items: keepsStoredAmounts
                ? parsedItems.map((it, i) => ({
                    ...it,
                    subtotalMinor: storedAmounts?.lines[i]?.subtotalMinor,
                    vatMinor: storedAmounts?.lines[i]?.vatMinor,
                    totalMinor: storedAmounts?.lines[i]?.totalMinor,
                  }))
                : parsedItems,
            }}
          />
          <p className="mt-2.5 text-xs text-muted-foreground no-print">
            Náhled A4 · přesně odpovídá tisku a PDF · aktualizuje se při psaní
          </p>
        </aside>
      </div>
      <ConfirmDialog
        open={showDeleteDraftDialog}
        title="Smazat koncept?"
        description="Opravdu chcete trvale smazat tento rozpracovaný koncept? Číselná řada ani zdrojová záloha tím nejsou ovlivněny."
        confirmLabel="Smazat koncept"
        busy={deletingDraft}
        onCancel={() => setShowDeleteDraftDialog(false)}
        onConfirm={handleDeleteDraft}
      />
      <ConfirmDialog
        open={pendingRecalculation !== null}
        title="Vystavit s přepočtenou částkou?"
        description={
          pendingRecalculation
            ? `${describeAmountsDifference(pendingRecalculation.amounts, currency, pendingRecalculation.reason)} Vystavený doklad bude mít celkem ${formatCzk(pendingRecalculation.amounts.calculated.totalMinor, { currency })} místo ${formatCzk(pendingRecalculation.amounts.stored.totalMinor, { currency })}.`
            : undefined
        }
        confirmLabel="Vystavit s přepočtem"
        variant="default"
        busy={submitting !== null}
        onCancel={() => setPendingRecalculation(null)}
        onConfirm={() => {
          const confirmed = pendingRecalculation?.amounts.calculated;
          setPendingRecalculation(null);
          return handleSubmit("issue", confirmed);
        }}
      />
    </div>
  );
}
