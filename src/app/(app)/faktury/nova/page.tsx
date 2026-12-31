import { redirect } from "next/navigation";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  bankAccounts,
  catalogItems,
  contacts,
  invoiceTemplates,
  numberSequences,
} from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import {
  addDaysIso,
  czechAccountToIban,
  extractVariableSymbol,
  todayIso,
} from "@/lib/domain/czech";
import {
  chooseDocumentBankAccount,
  contactAccountCurrency,
  findAccountForSnapshot,
} from "@/lib/domain/bank-account-choice";
import { resolveContact } from "@/lib/domain/contact-identity";
import { resolveDocumentCurrency } from "@/lib/domain/currencies";
import { resolveDocumentLanguage } from "@/lib/domain/document-language";
import { prepareProformaSettlementPrefill } from "@/lib/domain/documents";
import { DOC_TYPE_LABELS, type PriceType, type SalesDocType, type VatMode } from "@/lib/domain/money";
import { compareSequencesForDefault, formatNextNumber, previewNextNumber } from "@/lib/domain/numbering";
import {
  deriveRegimeFromLegacyVatMode,
  normalizeCompanyVatStatus,
  type VatRegime,
} from "@/lib/domain/tax";
import { InvoiceEditorClient } from "@/components/InvoiceEditorClient";

export const dynamic = "force-dynamic";

export default async function NewInvoicePage({
  searchParams,
}: {
  searchParams: Promise<{
    contactId?: string;
    docType?: string;
    templateId?: string;
    settleProformaId?: string;
  }>;
}) {
  const ctx = await getAuthContext();
  if (!ctx) return null;

  const sp = await searchParams;
  const company = ctx.activeCompany;
  const requestedDocType: SalesDocType =
    sp.docType && sp.docType in DOC_TYPE_LABELS
      ? (sp.docType as SalesDocType)
      : "invoice";

  const [contactRows, bankRows, seqRows, catalogRows, templateRows, settlementPrefill] =
    await Promise.all([
      db
        .select()
        .from(contacts)
        .where(eq(contacts.companyId, company.id))
        .orderBy(asc(contacts.name)),
      db
        .select()
        .from(bankAccounts)
        .where(eq(bankAccounts.companyId, company.id))
        .orderBy(asc(bankAccounts.createdAt)),
      db
        .select()
        .from(numberSequences)
        .where(eq(numberSequences.companyId, company.id)),
      db
        .select()
        .from(catalogItems)
        .where(eq(catalogItems.companyId, company.id))
        .orderBy(asc(catalogItems.name)),
      sp.templateId
        ? db
            .select()
            .from(invoiceTemplates)
            .where(
              and(
                eq(invoiceTemplates.id, sp.templateId),
                eq(invoiceTemplates.companyId, company.id),
              ),
            )
        : Promise.resolve([]),
      sp.settleProformaId
        ? prepareProformaSettlementPrefill(company, sp.settleProformaId)
        : Promise.resolve(null),
    ]);

  if (settlementPrefill?.kind === "existing") {
    redirect(`/faktury/${settlementPrefill.settlementId}`);
  }
  const settle = settlementPrefill?.kind === "prefill" ? settlementPrefill : null;

  const tpl = settle ? undefined : templateRows[0];
  const docType: SalesDocType = settle
    ? "invoice"
    : tpl
      ? ((tpl.docType as SalesDocType) || "invoice")
      : requestedDocType;

  const today = todayIso();
  const year = Number(today.slice(0, 4));
  // Stejný výběr jako při vystavení: řada pro firmu + typ + rok data vystavení.
  // Když pro letošní rok řada není, server ji při uložení založí (náhled čísla odpovídá).
  const { sequence: matchingSeq, number: nextNumber } = previewNextNumber(seqRows, {
    companyId: company.id,
    docType,
    year,
  });
  const sortedSequences = [...seqRows].sort((a, b) =>
    a.year !== b.year ? b.year - a.year : compareSequencesForDefault(a, b),
  );

  // Šablona bez vazby na kontakt: odběratel se dohledá podle IČO / DIČ stejně jako v editoru a na serveru.
  const tplCustomer = tpl ? JSON.parse(tpl.customerSnapshotJson) : null;
  const tplCustomerMatch = tplCustomer?.name ? resolveContact(contactRows, tplCustomer) : null;
  const preselectedContact = settle?.contactId
    ? contactRows.find((c) => c.id === settle.contactId)
    : sp.contactId
      ? contactRows.find((c) => c.id === sp.contactId)
      : tpl?.contactId
        ? contactRows.find((c) => c.id === tpl.contactId)
        : tplCustomerMatch?.kind === "match"
          ? tplCustomerMatch.contact
          : undefined;

  const matchedSettleBank = settle
    ? findAccountForSnapshot(bankRows, { accountNumber: settle.bankAccountNumber, iban: settle.bankIban })
    : null;

  // Měna: vyúčtování / šablona > výchozí měna odběratele (jinak jeho účtu) > firmy > CZK
  // (stejné pravidlo jako MCP create_invoice a editor po změně odběratele).
  const initialCurrency =
    settle?.currency ||
    tpl?.currency ||
    resolveDocumentCurrency({
      contactDefault: preselectedContact?.defaultCurrency,
      contactAccountCurrency: contactAccountCurrency(bankRows, preselectedContact?.defaultBankAccountId),
      companyDefault: company.defaultCurrency,
    }).currency;
  // Účet: výchozí účet odběratele > účet v měně dokladu > výchozí účet firmy.
  const { account: defaultBank, selection: defaultBankSelection } = chooseDocumentBankAccount(bankRows, {
    currency: initialCurrency,
    contactDefaultBankAccountId: preselectedContact?.defaultBankAccountId,
  });

  // Jazyk: vyúčtování zálohy > výchozí jazyk odběratele > čeština (stejně jako MCP a editor).
  const initialLanguage = resolveDocumentLanguage({
    explicit: settle?.printLanguage,
    contactDefault: preselectedContact?.defaultLanguage,
  }).language;

  const vatStatus = normalizeCompanyVatStatus(company.vatStatus, company.vatPayer);
  const initialVatMode: VatMode = settle
    ? settle.vatMode
    : vatStatus === "vat_payer"
      ? ((tpl?.vatMode as VatMode) || "standard")
      : "non_vat";
  const initialVatRegime: VatRegime = settle
    ? settle.vatRegime
    : deriveRegimeFromLegacyVatMode(
        initialVatMode,
        vatStatus,
        preselectedContact?.country,
        preselectedContact?.dic,
      );

  const tplItems = tpl
    ? (JSON.parse(tpl.itemsJson) as Array<{
        description: string;
        quantityMilli: number;
        unit: string;
        unitPriceMinor: number;
        vatRate: number;
        vatClassification?: string | null;
      }>)
    : [];

  const dueDays =
    tpl?.dueDays ?? preselectedContact?.defaultDueDays ?? company.defaultDueDays ?? 14;

  return (
    <InvoiceEditorClient
      mode="create"
      companyDefaultCurrency={company.defaultCurrency || "CZK"}
      companyDefaultDueDays={company.defaultDueDays ?? 14}
      supplier={{
        name: company.name,
        ico: company.ico,
        dic: company.dic,
        vatPayer: vatStatus === "vat_payer",
        vatStatus,
        street: company.street,
        city: company.city,
        zip: company.zip,
        country: company.country,
        email: company.email,
        phone: company.phone,
        registryNote: company.registryNote,
        registryNoteEn: company.registryNoteEn ?? undefined,
      }}
      contacts={contactRows}
      bankAccounts={bankRows}
      catalogItems={catalogRows}
      sequences={sortedSequences.map((s) => ({
        id: s.id,
        docType: s.docType as SalesDocType,
        year: s.year,
        name: s.name,
        isDefault: s.isDefault,
        nextFormatted: formatNextNumber(s, seqRows),
        prefix: s.prefix,
        separator: s.separator,
        padding: s.padding,
        pattern: s.pattern,
      }))}
      initialData={{
        docType,
        relatedDocumentId: settle?.proformaId ?? null,
        settlementSourceNumber: settle?.proformaNumber,
        prefillWarning: settle?.prefillWarning,
        priceType:
          (settle?.priceType ?? (tpl?.priceType as PriceType | undefined) ?? (company.defaultPriceType as PriceType)) ||
          "without_vat",
        printLanguage: initialLanguage,
        sequenceId: matchingSeq?.id ?? "",
        number: nextNumber,
        contactId: settle?.contactId ?? preselectedContact?.id ?? "",
        customer: settle
          ? {
              name: settle.customer.name,
              ico: settle.customer.ico ?? "",
              dic: settle.customer.dic ?? "",
              vatPayer: Boolean(settle.customer.vatPayer),
              street: settle.customer.street ?? "",
              city: settle.customer.city ?? "",
              zip: settle.customer.zip ?? "",
              country: settle.customer.country ?? "Česká republika",
              email: settle.customer.email ?? "",
            }
          : preselectedContact
            ? {
                name: preselectedContact.name,
                ico: preselectedContact.ico,
                dic: preselectedContact.dic,
                vatPayer: preselectedContact.vatPayer,
                street: preselectedContact.street,
                city: preselectedContact.city,
                zip: preselectedContact.zip,
                country: preselectedContact.country,
                email: preselectedContact.email,
              }
            : tplCustomer?.name
              ? tplCustomer
              : {
                  name: "",
                  ico: "",
                  dic: "",
                  vatPayer: false,
                  street: "",
                  city: "",
                  zip: "",
                  country: "Česká republika",
                  email: "",
                },
        issueDate: today,
        duzp: today,
        dueDays,
        dueDate: addDaysIso(today, dueDays),
        paymentMethod:
          settle?.paymentMethod ??
          ((tpl?.paymentMethod as "bank_transfer" | "cash" | "card") || "bank_transfer"),
        paymentChannel: tpl?.paymentChannel ?? null,
        bankAccountId: settle
          ? (matchedSettleBank?.id ?? "")
          : (defaultBank?.id ?? ""),
        bankAccountNumber: settle
          ? settle.bankAccountNumber
          : (defaultBank?.accountNumber ?? ""),
        bankIban: settle
          ? settle.bankIban
          : defaultBank?.iban || czechAccountToIban(defaultBank?.accountNumber ?? ""),
        bankSwift: settle ? settle.bankSwift : (defaultBank?.swift ?? ""),
        variableSymbol: extractVariableSymbol(nextNumber, docType),
        constantSymbol: settle?.constantSymbol ?? "0308",
        specificSymbol: settle?.specificSymbol ?? "",
        orderNumber: settle?.orderNumber ?? "",
        discountPercent:
          settle?.discountPercent ??
          tpl?.discountPercent ??
          preselectedContact?.defaultDiscountPercent ??
          0,
        proformaDeductionMinor: settle?.proformaDeductionMinor ?? 0,
        advanceDeductions: settle?.advanceDeductions,
        currency: initialCurrency,
        currencyExplicit: Boolean(settle?.currency || tpl?.currency),
        bankExplicit: Boolean(settle),
        bankAccountSource:
          settle || defaultBankSelection === "none" || defaultBankSelection === "explicit"
            ? null
            : defaultBankSelection,
        vatMode: initialVatMode,
        vatRegime: initialVatRegime,
        pdpCode: settle?.pdpCode ?? "",
        roundToWhole: settle
          ? settle.roundToWhole
          : initialCurrency === "CZK"
            ? company.defaultRounding
            : false,
        showQr: docType !== "quote" && docType !== "credit_note" && docType !== "tax_document",
        noteBefore: settle?.noteBefore ?? tpl?.noteBefore ?? company.defaultNoteBefore,
        noteAfter:
          settle?.noteAfter ?? tpl?.noteAfter ?? (company.defaultNoteAfter || "Děkujeme za spolupráci."),
        items:
          settle && settle.items.length > 0
            ? settle.items.map((it, i) => ({
                id: `settle-${i}`,
                description: it.description,
                quantityStr: String(it.quantityMilli / 1000).replace(".", ","),
                unit: it.unit,
                unitPriceStr: String(it.unitPriceMinor / 100).replace(".", ","),
                vatRate: it.vatRate,
                taxCategory: it.taxCategory,
                pdpCode: it.pdpCode,
                vatClassification: it.vatClassification,
                catalogItemId: it.catalogItemId,
              }))
            : tplItems.length > 0
              ? tplItems.map((it, i) => ({
                  id: `tpl-${i}`,
                  description: it.description,
                  quantityStr: String(it.quantityMilli / 1000).replace(".", ","),
                  unit: it.unit,
                  unitPriceStr: String(it.unitPriceMinor / 100).replace(".", ","),
                  vatRate: it.vatRate,
                  vatClassification: it.vatClassification ?? null,
                }))
              : [
                  {
                    id: "row-1",
                    description: "",
                    quantityStr: "1",
                    unit: initialLanguage === "en" ? "pcs" : "ks",
                    unitPriceStr: "",
                    vatRate: company.vatPayer ? company.defaultVatRate : 0,
                  },
                ],
      }}
    />
  );
}
