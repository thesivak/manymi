import { documentHasPaymentQr } from "@/lib/domain/derived-document";
import crypto from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  bankAccounts,
  bankTransactions,
  cashRegisters,
  cashVouchers,
  catalogItems,
  companies,
  companyMemberships,
  contacts,
  invoiceItems,
  invoices,
  numberSequences,
  paymentAllocations,
  payments,
  purchases,
  recurringInvoices,
  userPreferences,
} from "@/db/schema";
import {
  buildSpayd,
  czechAccountToIban,
  DEFAULT_SEQUENCE_SEPARATOR,
  extractVariableSymbol,
} from "@/lib/domain/czech";
import {
  deterministicImportUuid,
  type ImportCompany,
  type ManymiImportBundle,
} from "./bundle";
import { isOwnerRole } from "@/lib/permissions";

/** Volající nemá oprávnění zapisovat do cílové firmy (mapuje se na HTTP 403). */
export class ImportForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportForbiddenError";
  }
}

export interface ImportExecutionOptions {
  targetMode: "new_company" | "existing_company";
  existingCompanyId?: string;
  companyNameOverride?: string;
  importBankAccounts?: boolean;
  importSequences?: boolean;
  importContacts?: boolean;
  importCatalog?: boolean;
  importInvoices?: boolean;
  importRecurring?: boolean;
  importPayments?: boolean;
  importPurchases?: boolean;
  importBankTransactions?: boolean;
  importCash?: boolean;
  /**
   * Optional allow-list of recurring invoice externalIds to import.
   * When omitted, all recurring invoices in the bundle are imported.
   */
  selectedRecurringExternalIds?: string[];
}

export interface ImportExecutionReport {
  companyId: string;
  companyName: string;
  createdNewCompany: boolean;
  imported: {
    bankAccounts: number;
    sequences: number;
    contacts: number;
    catalogItems: number;
    invoices: number;
    invoiceItems: number;
    recurringInvoices: number;
    payments: number;
    purchases: number;
    bankTransactions: number;
    cashRegisters: number;
    cashVouchers: number;
  };
  skipped: {
    invoices: number;
  };
  warnings: string[];
}

/** Má uložená řada stále stejnou identitu (typ, prefix, rok) jako řada z importu? */
export function sequenceIdentityMatches(
  stored: { docType: string; prefix: string; year: number },
  imported: { docType: string; prefix: string; year: number },
): boolean {
  return (
    stored.docType === imported.docType &&
    stored.prefix === imported.prefix &&
    stored.year === imported.year
  );
}

export async function executeImportBundle(params: {
  bundle: ManymiImportBundle;
  userId: string;
  userEmail: string;
  options: ImportExecutionOptions;
}): Promise<ImportExecutionReport> {
  const { bundle, userId, userEmail, options } = params;
  await ensureDatabaseReady();

  const now = new Date().toISOString();
  const warnings = [...bundle.warnings];

  let companyId: string;
  let companyName: string;
  let createdNewCompany = false;
  let companyRecord: ImportCompany = {
    ...bundle.company,
    name: options.companyNameOverride?.trim() || bundle.company.name || "Importovaná firma",
    email: bundle.company.email || userEmail,
  };

  if (options.targetMode === "existing_company" && options.existingCompanyId) {
    // Verify the caller actually owns/belongs to this company
    const [membership] = await db
      .select()
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, options.existingCompanyId),
          eq(companyMemberships.userId, userId),
        ),
      );
    if (!membership) {
      throw new ImportForbiddenError("Nemáte oprávnění importovat do vybrané firmy.");
    }
    if (!isOwnerRole(membership.role)) {
      throw new ImportForbiddenError("Importovat do existující firmy může pouze její vlastník.");
    }
    const [existingComp] = await db
      .select()
      .from(companies)
      .where(eq(companies.id, options.existingCompanyId));
    if (!existingComp) {
      throw new Error("Cílová firma nebyla nalezena.");
    }
    companyId = existingComp.id;
    companyName = existingComp.name;
    companyRecord = {
      ...companyRecord,
      name: existingComp.name,
      ico: existingComp.ico || companyRecord.ico,
      dic: existingComp.dic || companyRecord.dic,
      vatPayer: existingComp.vatPayer,
      street: existingComp.street || companyRecord.street,
      city: existingComp.city || companyRecord.city,
      zip: existingComp.zip || companyRecord.zip,
      country: existingComp.country || companyRecord.country,
      email: existingComp.email || companyRecord.email,
      phone: existingComp.phone || companyRecord.phone,
      web: existingComp.web || companyRecord.web,
      registryNote: existingComp.registryNote || companyRecord.registryNote,
      accountantEmail: existingComp.accountantEmail || companyRecord.accountantEmail,
    };
    await db
      .update(companies)
      .set({
        ico: companyRecord.ico,
        dic: companyRecord.dic,
        street: companyRecord.street,
        city: companyRecord.city,
        zip: companyRecord.zip,
        country: companyRecord.country || "Česká republika",
        email: companyRecord.email,
        phone: companyRecord.phone,
        web: companyRecord.web,
        registryNote: companyRecord.registryNote,
        accountantEmail: companyRecord.accountantEmail,
        updatedAt: now,
      })
      .where(eq(companies.id, companyId));
  } else {
    companyId = crypto.randomUUID();
    companyName = companyRecord.name;
    createdNewCompany = true;

    await db.insert(companies).values({
      id: companyId,
      name: companyRecord.name,
      ico: companyRecord.ico,
      dic: companyRecord.vatPayer ? companyRecord.dic : "",
      vatPayer: companyRecord.vatPayer,
      vatPeriod: !companyRecord.vatPayer
        ? "none"
        : companyRecord.vatPeriod === "quarterly"
          ? "quarterly"
          : "monthly",
      street: companyRecord.street,
      city: companyRecord.city,
      zip: companyRecord.zip,
      country: companyRecord.country || "Česká republika",
      email: companyRecord.email || userEmail,
      phone: companyRecord.phone,
      web: companyRecord.web,
      registryNote: companyRecord.registryNote,
      defaultDueDays: companyRecord.defaultDueDays,
      defaultVatRate: companyRecord.vatPayer ? companyRecord.defaultVatRate : 0,
      defaultCurrency: companyRecord.defaultCurrency || "CZK",
      defaultRounding: companyRecord.defaultRounding,
      defaultPriceType: companyRecord.defaultPriceType,
      defaultPrintLang: companyRecord.defaultPrintLang,
      defaultNoteBefore: companyRecord.defaultNoteBefore,
      defaultNoteAfter: companyRecord.defaultNoteAfter || "Děkujeme za spolupráci.",
      accountantEmail: companyRecord.accountantEmail,
      reminderEnabled: companyRecord.reminderEnabled,
      reminderDaysAfter: companyRecord.reminderDaysAfter,
      thankYouEnabled: companyRecord.thankYouEnabled,
      annualPlanMinor: 250000000,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(companyMemberships).values({
      id: crypto.randomUUID(),
      companyId,
      userId,
      role: "owner",
      createdAt: now,
    });
  }

  const report: ImportExecutionReport = {
    companyId,
    companyName,
    createdNewCompany,
    imported: {
      bankAccounts: 0,
      sequences: 0,
      contacts: 0,
      catalogItems: 0,
      invoices: 0,
      invoiceItems: 0,
      recurringInvoices: 0,
      payments: 0,
      purchases: 0,
      bankTransactions: 0,
      cashRegisters: 0,
      cashVouchers: 0,
    },
    skipped: {
      invoices: 0,
    },
    warnings,
  };

  // ID lookup tables (externalId -> Manymi UUID)
  const bankIdMap = new Map<string, string>();
  const seqIdMap = new Map<string, string>();
  const contactIdMap = new Map<string, string>();
  const contactByIcoOrName = new Map<string, string>();
  const catalogIdMap = new Map<string, string>();
  const recurringIdMap = new Map<string, string>();
  const invoiceIdMap = new Map<string, string>();
  const purchaseIdMap = new Map<string, string>();
  const cashRegIdMap = new Map<string, string>();

  // 1. Bank accounts
  if (options.importBankAccounts !== false && bundle.bankAccounts.length > 0) {
    for (const acc of bundle.bankAccounts) {
      const id = deterministicImportUuid(companyId, "bank_account", acc.externalId);
      const iban = acc.iban || (acc.accountNumber ? czechAccountToIban(acc.accountNumber, acc.bankCode) : "");
      const inserted = await db
        .insert(bankAccounts)
        .values({
          id,
          companyId,
          label: acc.label || `Účet ${acc.currency}`,
          accountNumber: acc.accountNumber || iban,
          bankCode: acc.bankCode,
          iban,
          swift: acc.swift,
          currency: acc.currency || "CZK",
          isDefault: acc.isDefault,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: bankAccounts.id });
      bankIdMap.set(acc.externalId, id);
      if (inserted.length > 0) report.imported.bankAccounts += 1;
    }
  }

  // 2. Number sequences
  if (options.importSequences !== false && bundle.sequences.length > 0) {
    for (const seq of bundle.sequences) {
      const id = deterministicImportUuid(
        companyId,
        "sequence",
        `${seq.docType}:${seq.prefix}:${seq.year}`,
      );
      // Opakovaný import: řada s tímto deterministickým id už existuje. Pokud ji uživatel mezitím
      // upravil (jiný prefix/rok/typ), složený klíč by nekolidoval a INSERT by spadl na primárním
      // klíči — úpravy uživatele i odkazy dokladů zachováme a jen posuneme čítač za import.
      // Se stejnou identitou pokračujeme běžnou cestou níže (nepoužitá řada převezme formát).
      const [byId] = await db
        .select({
          id: numberSequences.id,
          docType: numberSequences.docType,
          prefix: numberSequences.prefix,
          year: numberSequences.year,
        })
        .from(numberSequences)
        .where(and(eq(numberSequences.id, id), eq(numberSequences.companyId, companyId)));
      if (byId && !sequenceIdentityMatches(byId, seq)) {
        await db
          .update(numberSequences)
          .set({ nextNumber: sql`GREATEST(${numberSequences.nextNumber}, ${seq.nextNumber}::integer)` })
          .where(and(eq(numberSequences.id, id), eq(numberSequences.companyId, companyId)));
        seqIdMap.set(seq.externalId, id);
        continue;
      }
      // Řada se stejným prefixem už ve firmě může být (typicky výchozí „Vydané faktury“ založená
      // při registraci). Dřív se import tiše přeskočil a nové doklady dál brala stará řada s jiným
      // formátem (2026-0001 místo 20260002). Nepoužitá řada proto převezme formát z importu
      // a čítač se posune za importované doklady.
      const [row] = await db
        .insert(numberSequences)
        .values({
          id,
          companyId,
          docType: seq.docType,
          name: seq.name,
          prefix: seq.prefix,
          separator: seq.separator,
          year: seq.year,
          nextNumber: seq.nextNumber,
          padding: seq.padding,
          isDefault: seq.isDefault,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: [
            numberSequences.companyId,
            numberSequences.docType,
            numberSequences.prefix,
            numberSequences.year,
          ],
          set: {
            separator: sql`CASE WHEN ${numberSequences.nextNumber} <= 1 THEN excluded.separator ELSE ${numberSequences.separator} END`,
            padding: sql`CASE WHEN ${numberSequences.nextNumber} <= 1 THEN excluded.padding ELSE ${numberSequences.padding} END`,
            nextNumber: sql`GREATEST(${numberSequences.nextNumber}, excluded.next_number)`,
            isDefault: sql`${numberSequences.isDefault} OR excluded.is_default`,
          },
        })
        .returning({ id: numberSequences.id, inserted: sql<boolean>`(xmax = 0)` });
      seqIdMap.set(seq.externalId, row?.id ?? id);
      if (row?.inserted) report.imported.sequences += 1;
    }
  } else if (createdNewCompany) {
    // Always ensure at least one default invoice sequence exists on a newly created company
    const year = new Date().getFullYear();
    await db
      .insert(numberSequences)
      .values({
        id: crypto.randomUUID(),
        companyId,
        docType: "invoice",
        name: "Vydané faktury",
        prefix: "",
        separator: DEFAULT_SEQUENCE_SEPARATOR,
        year,
        nextNumber: 1,
        padding: 4,
        isDefault: true,
        createdAt: now,
      })
      .onConflictDoNothing();
  }

  // 3. Contacts
  if (options.importContacts !== false && bundle.contacts.length > 0) {
    for (const c of bundle.contacts) {
      const id = deterministicImportUuid(companyId, "contact", c.externalId);
      const inserted = await db
        .insert(contacts)
        .values({
          id,
          companyId,
          name: c.name,
          ico: c.ico,
          dic: c.dic,
          vatPayer: c.vatPayer,
          street: c.street,
          city: c.city,
          zip: c.zip,
          country: c.country || "Česká republika",
          email: c.email,
          phone: c.phone,
          web: c.web,
          contactPerson: c.contactPerson,
          bankAccount: c.bankAccount,
          deliveryAddress: c.deliveryAddress,
          defaultDueDays: c.defaultDueDays,
          defaultDiscountPercent: c.defaultDiscountPercent,
          note: c.note,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: contacts.id });
      contactIdMap.set(c.externalId, id);
      if (c.ico) contactByIcoOrName.set(`ico:${c.ico}`, id);
      contactByIcoOrName.set(`name:${c.name.toLowerCase().trim()}`, id);
      if (inserted.length > 0) report.imported.contacts += 1;
    }
  }

  const resolveContactId = (extId: string | null | undefined, party?: { ico?: string; name?: string }) => {
    if (extId && contactIdMap.has(extId)) return contactIdMap.get(extId)!;
    if (party?.ico && contactByIcoOrName.has(`ico:${party.ico}`)) {
      return contactByIcoOrName.get(`ico:${party.ico}`)!;
    }
    if (party?.name && contactByIcoOrName.has(`name:${party.name.toLowerCase().trim()}`)) {
      return contactByIcoOrName.get(`name:${party.name.toLowerCase().trim()}`)!;
    }
    return null;
  };

  // 4. Catalog items
  if (options.importCatalog !== false && bundle.catalogItems.length > 0) {
    for (const item of bundle.catalogItems) {
      const id = deterministicImportUuid(companyId, "catalog", item.externalId);
      const inserted = await db
        .insert(catalogItems)
        .values({
          id,
          companyId,
          name: item.name,
          sku: item.sku,
          ean: item.ean,
          unit: item.unit || "ks",
          unitPriceMinor: item.unitPriceMinor,
          priceType: item.priceType,
          vatRate: item.vatRate,
          currency: item.currency || "CZK",
          trackStock: item.trackStock,
          stockQuantityMilli: item.stockQuantityMilli,
          note: item.note,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: catalogItems.id });
      catalogIdMap.set(item.externalId, id);
      if (inserted.length > 0) report.imported.catalogItems += 1;
    }
  }

  // 5. Recurring invoices (imported BEFORE invoices so invoices can point to recurringId!)
  const selectedRecSet = options.selectedRecurringExternalIds
    ? new Set(options.selectedRecurringExternalIds)
    : null;
  const invoiceToDetectedRecurring = new Map<string, string>();

  if (options.importRecurring !== false && bundle.recurringInvoices.length > 0) {
    for (const rec of bundle.recurringInvoices) {
      if (selectedRecSet && !selectedRecSet.has(rec.externalId)) continue;
      const id = deterministicImportUuid(companyId, "recurring", rec.externalId);
      const contactId = resolveContactId(rec.contactExternalId, rec.customer);
      const mappedItems = rec.items.map((it) => ({
        description: it.description,
        quantityMilli: it.quantityMilli,
        unit: it.unit,
        unitPriceMinor: it.unitPriceMinor,
        priceType: it.priceType,
        vatRate: it.vatRate,
        catalogItemId: it.catalogExternalId ? (catalogIdMap.get(it.catalogExternalId) ?? null) : null,
      }));

      const inserted = await db
        .insert(recurringInvoices)
        .values({
          id,
          companyId,
          name: rec.name,
          docType: rec.docType,
          sequenceId: rec.sequenceExternalId ? (seqIdMap.get(rec.sequenceExternalId) ?? null) : null,
          contactId,
          customerSnapshotJson: JSON.stringify(rec.customer),
          orderNumber: rec.orderNumber,
          description: rec.description || rec.name,
          frequency: rec.frequency,
          intervalCount: rec.intervalCount,
          startDate: rec.startDate,
          nextRunDate: rec.nextRunDate,
          issueLastDayOfMonth: rec.issueLastDayOfMonth,
          endMode: rec.endMode,
          endDate: rec.endDate,
          maxOccurrences: rec.maxOccurrences,
          issuedCount: rec.issuedCount,
          duzpMode: rec.duzpMode,
          dueDays: rec.dueDays,
          paymentMethod: rec.paymentMethod || "bank_transfer",
          bankAccountId: rec.bankAccountExternalId
            ? (bankIdMap.get(rec.bankAccountExternalId) ?? null)
            : null,
          constantSymbol: rec.constantSymbol || "0308",
          currency: rec.currency || "CZK",
          vatMode: rec.vatMode,
          priceType: rec.priceType,
          printLanguage: rec.printLanguage,
          discountPercent: rec.discountPercent,
          itemsJson: JSON.stringify(mappedItems),
          noteBefore: rec.noteBefore,
          noteAfter: rec.noteAfter,
          internalNote: rec.internalNote,
          tagsJson: JSON.stringify(rec.tags),
          sendEmail: rec.sendEmail,
          sendCopyToSelf: rec.sendCopyToSelf,
          sendToAccountant: rec.sendToAccountant,
          sendToOtherEmails: rec.sendToOtherEmails,
          active: rec.active,
          lastRunAt: rec.lastRunAt,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: recurringInvoices.id });

      recurringIdMap.set(rec.externalId, id);
      for (const invExtId of rec.matchedInvoiceExternalIds) {
        invoiceToDetectedRecurring.set(invExtId, id);
      }
      if (inserted.length > 0) report.imported.recurringInvoices += 1;
    }
  }

  // 6. Sales invoices (+ proforma, tax_document, credit_note, quote, sales_receipt)
  const supplierFallback = {
    name: companyRecord.name,
    ico: companyRecord.ico,
    dic: companyRecord.dic,
    vatPayer: companyRecord.vatPayer,
    street: companyRecord.street,
    city: companyRecord.city,
    zip: companyRecord.zip,
    country: companyRecord.country,
    email: companyRecord.email,
    phone: companyRecord.phone,
    registryNote: companyRecord.registryNote,
  };
  const defaultBank =
    bundle.bankAccounts.find((b) => b.isDefault) ?? bundle.bankAccounts[0];
  const bankFallback = defaultBank
    ? {
        label: defaultBank.label,
        accountNumber: defaultBank.accountNumber,
        iban: defaultBank.iban || czechAccountToIban(defaultBank.accountNumber, defaultBank.bankCode),
        swift: defaultBank.swift,
      }
    : { label: "", accountNumber: "", iban: "", swift: "" };

  if (options.importInvoices !== false && bundle.invoices.length > 0) {
    // Pre-assign deterministic UUIDs so relatedDocumentId can link across documents in any order
    for (const inv of bundle.invoices) {
      invoiceIdMap.set(inv.externalId, deterministicImportUuid(companyId, "invoice", inv.externalId));
    }

    // Track used numbers in this company to avoid unique constraint collisions across doc types
    const existingRows = await db
      .select({ id: invoices.id, number: invoices.number })
      .from(invoices)
      .where(eq(invoices.companyId, companyId));
    const existingByNumber = new Map(existingRows.map((r) => [r.number, r.id]));

    // Položky mají deterministická ID: opakovaný import je idempotentně doplní (oprava
    // dokladu, jehož předchozí import skončil po zápisu hlavičky).
    const insertItems = async (executor: Pick<typeof db, "insert">, inv: (typeof bundle.invoices)[number], id: string) => {
      if (inv.items.length === 0) return 0;
      const rows = await executor
        .insert(invoiceItems)
        .values(
            inv.items.map((it, position) => ({
              id: deterministicImportUuid(companyId, "invoice_item", `${inv.externalId}:${position}`),
              invoiceId: id,
              position,
              description: it.description || "Položka",
              quantityMilli: it.quantityMilli || 1000,
              unit: it.unit || "ks",
              unitPriceMinor: it.unitPriceMinor,
              priceType: it.priceType,
              catalogItemId: it.catalogExternalId
                ? (catalogIdMap.get(it.catalogExternalId) ?? null)
                : null,
              vatRate: it.vatRate,
              subtotalMinor: it.subtotalMinor,
              vatMinor: it.vatMinor,
              totalMinor: it.totalMinor,
            })),
        )
        .onConflictDoNothing()
        .returning({ id: invoiceItems.id });
      return rows.length;
    };

    for (const inv of bundle.invoices) {
      const id = invoiceIdMap.get(inv.externalId)!;
      let docNumber = inv.number;

      const existingId = existingByNumber.get(docNumber);
      if (existingId && existingId === id) {
        // Already imported idempotently in a previous run — fill in items only if the earlier
        // run stopped before writing any (doklad upravený v aplikaci nesmí dostat duplicitní řádky).
        const [hasItem] = await db
          .select({ id: invoiceItems.id })
          .from(invoiceItems)
          .where(eq(invoiceItems.invoiceId, id))
          .limit(1);
        if (!hasItem) report.imported.invoiceItems += await insertItems(db, inv, id);
        report.skipped.invoices += 1;
        continue;
      }
      if (existingId && existingId !== id) {
        // Different docType with same raw number — disambiguate cleanly
        const disambiguated = `${inv.docType.slice(0, 2).toUpperCase()}-${docNumber}`;
        warnings.push(
          `Doklad ${docNumber} (${inv.docType}) měl kolizi čísla, uložen jako ${disambiguated}.`,
        );
        docNumber = disambiguated;
      }

      const bankSnap = inv.bank?.accountNumber || inv.bank?.iban ? inv.bank : bankFallback;
      const vs = inv.variableSymbol || extractVariableSymbol(docNumber);
      const spayd =
        bankSnap.iban && inv.totalMinor > 0 && documentHasPaymentQr(inv.docType)
          ? buildSpayd({
              iban: bankSnap.iban,
              amountMinor: inv.totalMinor,
              currency: inv.currency,
              dueDate: inv.dueDate,
              variableSymbol: vs,
              constantSymbol: inv.constantSymbol,
              message: `${docNumber}`,
            })
          : "";

      const recurringId =
        (inv.recurringExternalId ? recurringIdMap.get(inv.recurringExternalId) : null) ??
        invoiceToDetectedRecurring.get(inv.externalId) ??
        null;

      const effectivePaidMinor =
        inv.docType === "tax_document" && inv.paidMinor === 0 ? inv.totalMinor : inv.paidMinor;
      const effectivePaidAt =
        inv.paidAt ?? (inv.docType === "tax_document" ? inv.issueDate : null);

      // Hlavička a položky v jedné transakci: přerušený import nenechá doklad bez položek.
      const inserted = await db.transaction(async (tx) => {
      const header = await tx
        .insert(invoices)
        .values({
          id,
          companyId,
          sequenceId: inv.sequenceExternalId ? (seqIdMap.get(inv.sequenceExternalId) ?? null) : null,
          contactId: resolveContactId(inv.contactExternalId, inv.customer),
          docType: inv.docType,
          number: docNumber,
          status: inv.status,
          quoteStatus: inv.quoteStatus,
          description: inv.description,
          issueDate: inv.issueDate,
          duzp: inv.duzp,
          dueDate: inv.dueDate,
          paymentMethod: inv.paymentMethod || "bank_transfer",
          variableSymbol: vs,
          constantSymbol: inv.constantSymbol,
          orderNumber: inv.orderNumber,
          discountPercent: inv.discountPercent,
          currency: inv.currency || "CZK",
          exchangeRateMilli: inv.exchangeRateMilli || 1000,
          printLanguage: inv.printLanguage,
          priceType: inv.priceType,
          vatMode: inv.vatMode,
          roundToWhole: inv.roundToWhole,
          showQr: Boolean(bankSnap.iban) && documentHasPaymentQr(inv.docType),
          noteBefore: inv.noteBefore,
          noteAfter: inv.noteAfter,
          tagsJson: JSON.stringify(inv.tags),
          relatedDocumentId: inv.relatedExternalId
            ? (invoiceIdMap.get(inv.relatedExternalId) ?? null)
            : null,
          proformaDeductionMinor: inv.proformaDeductionMinor,
          recurringId,
          exportedAt: inv.exportedAt,
          supplierSnapshotJson: JSON.stringify(inv.supplier ?? supplierFallback),
          customerSnapshotJson: JSON.stringify(inv.customer),
          bankSnapshotJson: JSON.stringify(bankSnap),
          subtotalMinor: inv.subtotalMinor,
          vatTotalMinor: inv.vatTotalMinor,
          roundingMinor: inv.roundingMinor,
          totalMinor: inv.totalMinor,
          paidMinor: effectivePaidMinor,
          spaydString: spayd,
          issuedAt: inv.status === "issued" ? `${inv.issueDate}T00:00:00.000Z` : null,
          paidAt: effectivePaidAt ? `${effectivePaidAt}T00:00:00.000Z` : null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: invoices.id });
        if (header.length > 0) report.imported.invoiceItems += await insertItems(tx, inv, id);
        return header;
      });

      if (inserted.length === 0) {
        report.skipped.invoices += 1;
        continue;
      }

      existingByNumber.set(docNumber, id);
      report.imported.invoices += 1;


    }
  }

  // 7. Payments + Payment Allocations
  if (options.importPayments !== false && bundle.payments.length > 0) {
    for (const p of bundle.payments) {
      if (p.amountMinor === 0) continue;
      const paymentId = deterministicImportUuid(companyId, "payment", p.externalId);
      const inserted = await db
        .insert(payments)
        .values({
          id: paymentId,
          companyId,
          direction: p.direction,
          amountMinor: Math.abs(p.amountMinor),
          currency: p.currency || "CZK",
          paidAt: p.paidAt,
          method: p.method || "bank_transfer",
          variableSymbol: p.variableSymbol,
          note: p.note,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: payments.id });

      if (inserted.length > 0) {
        report.imported.payments += 1;
        const linkedInvoiceId = p.invoiceExternalId
          ? invoiceIdMap.get(p.invoiceExternalId)
          : null;
        if (linkedInvoiceId) {
          await db
            .insert(paymentAllocations)
            .values({
              id: deterministicImportUuid(companyId, "payment_alloc", p.externalId),
              paymentId,
              invoiceId: linkedInvoiceId,
              amountMinor: Math.abs(p.amountMinor),
              createdAt: now,
            })
            .onConflictDoNothing();
        }
      }
    }
  }

  // 8. Purchases (Received invoices & receipts)
  if (options.importPurchases !== false && bundle.purchases.length > 0) {
    for (const pur of bundle.purchases) {
      const id = deterministicImportUuid(companyId, "purchase", pur.externalId);
      const inserted = await db
        .insert(purchases)
        .values({
          id,
          companyId,
          docType: pur.docType,
          number: pur.number,
          externalNumber: pur.externalNumber,
          supplierId: resolveContactId(pur.supplierExternalId, pur.supplier),
          supplierSnapshotJson: JSON.stringify(pur.supplier),
          description: pur.description,
          receivedDate: pur.receivedDate,
          issueDate: pur.issueDate,
          duzp: pur.duzp,
          dueDate: pur.dueDate,
          variableSymbol: pur.variableSymbol,
          paymentMethod: pur.paymentMethod || "bank_transfer",
          currency: pur.currency || "CZK",
          vatMode: pur.vatMode,
          subtotalMinor: pur.subtotalMinor,
          vatTotalMinor: pur.vatTotalMinor,
          totalMinor: pur.totalMinor,
          paidMinor: pur.paidMinor,
          paidAt: pur.paidAt ? `${pur.paidAt}T00:00:00.000Z` : null,
          itemsJson: JSON.stringify(pur.items),
          note: pur.note,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: purchases.id });
      purchaseIdMap.set(pur.externalId, id);
      if (inserted.length > 0) report.imported.purchases += 1;
    }
  }

  // 9. Bank transactions
  if (options.importBankTransactions !== false && bundle.bankTransactions.length > 0) {
    for (const tx of bundle.bankTransactions) {
      const id = deterministicImportUuid(companyId, "bank_tx", tx.externalId);
      const matchedInvoiceId = tx.matchedInvoiceExternalId
        ? (invoiceIdMap.get(tx.matchedInvoiceExternalId) ?? null)
        : null;
      const matchedPurchaseId = tx.matchedPurchaseExternalId
        ? (purchaseIdMap.get(tx.matchedPurchaseExternalId) ?? null)
        : null;

      const inserted = await db
        .insert(bankTransactions)
        .values({
          id,
          companyId,
          bankAccountId: tx.bankAccountExternalId
            ? (bankIdMap.get(tx.bankAccountExternalId) ?? null)
            : null,
          direction: tx.direction,
          amountMinor: tx.amountMinor,
          currency: tx.currency || "CZK",
          bookedAt: tx.bookedAt,
          counterpartyName: tx.counterpartyName,
          counterpartyAccount: tx.counterpartyAccount,
          variableSymbol: tx.variableSymbol,
          note: tx.note,
          matchStatus: matchedInvoiceId || matchedPurchaseId ? "matched" : tx.matchStatus,
          matchedInvoiceId,
          matchedPurchaseId,
          paymentId: null,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: bankTransactions.id });

      if (inserted.length > 0) report.imported.bankTransactions += 1;
    }
  }

  // 10. Cash registers & vouchers
  if (options.importCash !== false && bundle.cashRegisters.length > 0) {
    for (const cr of bundle.cashRegisters) {
      const id = deterministicImportUuid(companyId, "cash_register", cr.externalId);
      const inserted = await db
        .insert(cashRegisters)
        .values({
          id,
          companyId,
          name: cr.name,
          currency: cr.currency || "CZK",
          initialBalanceMinor: cr.initialBalanceMinor,
          isDefault: cr.isDefault,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: cashRegisters.id });
      cashRegIdMap.set(cr.externalId, id);
      if (inserted.length > 0) report.imported.cashRegisters += 1;
    }

    const defaultCashRegId = cashRegIdMap.values().next().value as string | undefined;
    for (const cv of bundle.cashVouchers) {
      const cashRegisterId =
        (cv.cashRegisterExternalId ? cashRegIdMap.get(cv.cashRegisterExternalId) : null) ??
        defaultCashRegId;
      if (!cashRegisterId) continue;
      const id = deterministicImportUuid(companyId, "cash_voucher", cv.externalId);
      const inserted = await db
        .insert(cashVouchers)
        .values({
          id,
          companyId,
          cashRegisterId,
          number: cv.number,
          direction: cv.direction,
          amountMinor: cv.amountMinor,
          currency: cv.currency || "CZK",
          issuedAt: cv.issuedAt,
          counterpartyName: cv.counterpartyName,
          description: cv.description,
          invoiceId: cv.invoiceExternalId ? (invoiceIdMap.get(cv.invoiceExternalId) ?? null) : null,
          purchaseId: cv.purchaseExternalId
            ? (purchaseIdMap.get(cv.purchaseExternalId) ?? null)
            : null,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: cashVouchers.id });
      if (inserted.length > 0) report.imported.cashVouchers += 1;
    }
  }

  // Switch active company to the imported company
  await db
    .insert(userPreferences)
    .values({
      userId,
      activeCompanyId: companyId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userPreferences.userId,
      set: { activeCompanyId: companyId, updatedAt: now },
    });

  return report;
}
