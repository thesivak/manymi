/**
 * Sjednocená doménová služba životního cyklu prodejních dokladů.
 *
 * Všechny vstupní cesty (web POST/PATCH, workflow akce, pravidelné faktury, MCP)
 * procházejí tímto modulem, aby platila stejná zákonná pravidla:
 * - přidělení finálního čísla z řady až při vystavení (`issue`), nikoli v konceptu,
 * - neměnnost vystavených dokladů (`409 Conflict` na finanční/právní pole),
 * - povinné daňové validace (`validateForIssue`), datovaný kurz ČNB bez tichého fallbacku,
 * - zmrazení rozpisu DPH (`vat_breakdown_json`) a CZK částek v okamžiku vystavení,
 * - auditní záznamy (`document_audit_events`),
 * - daňový doklad k přijaté platbě navázaný na konkrétní úhradu (§ 20a, § 28 ZDPH),
 * - vyúčtovací faktura s § 37a odpočtem zdaněných záloh po sazbách,
 * - dobropis / vrubopis vznikající jako koncept s návazností na původní doklad (§ 42–45 ZDPH).
 */

import crypto from "node:crypto";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  bankAccounts,
  bankTransactions,
  cashVouchers,
  catalogItems,
  closedPeriods,
  contacts,
  documentAuditEvents,
  emailLogs,
  invoiceAdvanceDeductions,
  invoiceItems,
  invoices,
  numberSequences,
  paymentAllocations,
  payments,
  stockMovements,
  type Company,
  type Invoice,
} from "@/db/schema";
import { reconcileProformaTaxDocsToSlots, resolveTaxDocumentGrossMinor } from "./advance-slots";
import { normalizeVs } from "./bank-matching";
import { checkDailyCashLimit } from "./cash-limit";
import { CnbRateError, resolveCnbQuoteForDate } from "./cnb";
import { insertContact } from "./contacts";
import { SETTLEMENT_NOTE_AUTO } from "./settlement-note";
import {
  bankSnapshotRef,
  chooseDocumentBankAccount,
  contactAccountCurrency,
  formattedAccountNumber,
  isStoredBankAccountSource,
  trustedBankAccountSource,
  type StoredBankAccountSource,
} from "./bank-account-choice";
import {
  identifiersConflict,
  resolveContact,
  sameName,
  samePartyIdentity,
  type ContactIdentity,
} from "./contact-identity";
import {
  defaultSalesVatClassification,
  manualSalesVatClassification,
  usesVatClassification,
  validateVatClassification,
  vatClassificationWarnings,
} from "./vat-classification";
import { defaultSubjectToEet, resolveSubjectToEet, validatePaymentChannel, type PaymentChannel } from "./eet";
import { isSupportedCurrency, resolveDocumentCurrency, unsupportedCurrencyMessage } from "./currencies";
import {
  advancePaymentItemText,
  advanceTaxDocumentNote,
  asDocumentLanguage,
  resolveDocumentLanguage,
  incomingSettlementNote,
  splitSettlementNote,
  type DocumentLanguage,
} from "./document-language";
import {
  amountsDifference,
  describeAmountsDifference,
  headerAmounts,
  sameDraftCalculation,
  type AmountsDifference,
  type AmountsDifferenceReason,
  type DraftCalculation,
  type StoredHeaderAmounts,
} from "./stored-amounts";
import {
  addDaysIso,
  buildEpcSepaQr,
  buildSpayd,
  czechAccountToIban,
  extractVariableSymbol,
  isRealIsoDate,
  stripDepositPrefixFromItemDescription,
  todayIso,
  validateBankAccountInput,
} from "./czech";
import {
  allocateProportionally,
  buildVatBreakdownSnapshot,
  calculateInvoiceTotals,
  convertMinorToCzk,
  DOC_TYPE_LABELS,
  findAmbiguousAdvanceTargetRates,
  formatCzk,
  parseVatBreakdownSnapshot,
  rateToMilli,
  resolveAdvanceDeductionCzk,
  resolveTaxDocHistoricalRate,
  type AdvanceDeductionInput,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "./money";
import {
  allocateDocumentNumber,
  claimSequenceNumber,
  buildDraftPlaceholderNumber,
  inspectAndRollbackDocumentNumber,
  isDraftPlaceholderNumber,
  isUniqueViolation,
  NumberingError,
  type DbTransaction,
  type SequenceDocType,
} from "./numbering";
import {
  computeInvoiceAllocationSummary,
  computeReconciledPaidState,
  findIssuedSettlementForProforma,
  lockInvoice,
  resolveLegacyPaidSnapshot,
} from "./settlement";

export { reconcileProformaTaxDocsToSlots };
import {
  defaultLineTaxCategoryForRegime,
  deriveRegimeFromLegacyVatMode,
  deriveVatModeFromRegime,
  getStatutoryVatClauses,
  isVatTaxDocument,
  normalizeCompanyVatStatus,
  validateForIssue,
  type CompanyVatStatus,
  type LineTaxCategory,
  type VatRegime,
} from "./tax";

/**
 * Vypočítá plnou hodnotu původního dodaného plnění vč. DPH (v měně dokladu) pro kontrolu
 * stropu dobropisu (§ 42 ZDPH). U vyúčtovací faktury se zálohami (`vatTotalMinor` drží jen
 * daňový rozdíl) vychází z uloženého `vatBreakdownJson` nebo `totalMinor + proformaDeductionMinor`.
 */
function computeOriginalGrossSupplyMinor(orig: Invoice): number {
  const snap = parseVatBreakdownSnapshot(orig.vatBreakdownJson);
  if (snap && snap.vatBreakdown.length > 0) {
    const supplyGross = snap.vatBreakdown.reduce((a, b) => a + b.totalMinor, 0) + (snap.roundingMinor ?? 0);
    return Math.max(Math.abs(supplyGross), Math.abs(orig.totalMinor));
  }
  const grossWithAdvance = Math.abs(orig.totalMinor + (orig.proformaDeductionMinor ?? 0));
  const grossSubVat = Math.abs(orig.subtotalMinor + orig.vatTotalMinor + orig.roundingMinor);
  return Math.max(Math.abs(orig.totalMinor), grossWithAdvance, grossSubVat);
}

/**
 * Přidělí jedinečný automaticky odvozený variabilní symbol pod firemním transakčním zámkem
 * (`pg_advisory_xact_lock`) a porovnává kanonickou podobu VS (`normalizeVs`, tj. bez úvodních nul),
 * aby souběžné vystavování napříč různými řadami (např. A-2026-0001 vs B-2026-0001) ani varianty
 * s úvodní nulou nikdy nevytvořily duplicitní VS pro bankovní párování.
 */
export async function resolveUniqueAutoVs(
  tx: DbTransaction,
  companyId: string,
  number: string,
  docType: SalesDocType,
  excludeId?: string,
): Promise<string> {
  const baseVs = extractVariableSymbol(number, docType);
  if (!baseVs) return "";

  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`inv_vs:${companyId}`}, 0))`,
  );

  const digits = number.replace(/\D/g, "");
  const tail9 = digits.length > 9 ? digits.slice(-9) : digits;
  const tail8 = digits.length > 8 ? digits.slice(-8) : digits;

  const candidates: string[] = [baseVs];
  const seenCanon = new Set<string>();
  const addCandidate = (cand: string) => {
    const clean = cand.slice(0, 10);
    const canon = normalizeVs(clean);
    if (canon && !seenCanon.has(canon)) {
      seenCanon.add(canon);
      candidates.push(clean);
    }
  };
  const baseCanon = normalizeVs(baseVs);
  if (baseCanon) seenCanon.add(baseCanon);
  for (let d = 1; d <= 9; d++) {
    addCandidate(`${d}${tail9}`);
  }
  for (let d = 10; d <= 99; d++) {
    addCandidate(`${d}${tail8}`);
  }

  const candidateCanonicals = [...seenCanon];
  const existingRows =
    candidateCanonicals.length > 0
      ? await tx
          .select({ id: invoices.id, variableSymbol: invoices.variableSymbol })
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, companyId),
              eq(invoices.status, "issued"),
              inArray(
                sql`REGEXP_REPLACE(TRIM(${invoices.variableSymbol}), '^0+(?=[0-9])', '')`,
                candidateCanonicals,
              ),
            ),
          )
      : [];

  const usedCanon = new Set(
    existingRows
      .filter((r) => !excludeId || r.id !== excludeId)
      .map((r) => normalizeVs(r.variableSymbol))
      .filter(Boolean),
  );

  for (const cand of candidates) {
    const canon = normalizeVs(cand);
    if (canon && !usedCanon.has(canon)) {
      return cand;
    }
  }

  throw new DocumentDomainError(
    `Nepodařilo se automaticky přidělit jedinečný variabilní symbol k dokladu ${number}. Zadejte variabilní symbol ručně.`,
    409,
  );
}

interface ProformaPostDuzpAlloc {
  id: string;
  paymentId: string;
  amountMinor: number;
  paidAt: string;
}

/**
 * Sestaví aktuální seznam odpočtů záloh (§ 37a ZDPH) k zálohové faktuře uvnitř transakce
 * (včetně všech dosud vystavených daňových dokladů k platbě s jejich historickým kurzem a DUZP).
 *
 * Pokud je předán `settlementDuzp`, rozdělí platby zálohy podle data přijetí platby vůči DUZP
 * konečné faktury:
 * - platby do DUZP (včetně) vstupují do odpočtu záloh (§ 20a / § 37a ZDPH),
 * - platby po DUZP se neodečítají jako záloha a vrací se v `postDuzpAllocs` k započtení na úhradu konečné faktury.
 */
function normalizePartyText(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizePartyIcoDigits(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\D/g, "");
}

function normalizePartyDic(raw: string | null | undefined): string {
  return (raw ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function sameSettlementCustomer(
  proformaCustomerSnapshotJson: string,
  finalCustomer: {
    name?: string;
    ico?: string;
    dic?: string;
    street?: string;
    city?: string;
    zip?: string;
    email?: string;
  },
  proformaContactId?: string | null,
  finalContactId?: string | null,
): boolean {
  let pf: {
    name?: string;
    ico?: string;
    dic?: string;
    street?: string;
    city?: string;
    zip?: string;
    email?: string;
  } = {};
  try {
    pf = JSON.parse(proformaCustomerSnapshotJson || "{}") as typeof pf;
  } catch {
    pf = {};
  }
  const pfIco = normalizePartyIcoDigits(pf.ico);
  const finIco = normalizePartyIcoDigits(finalCustomer.ico);
  if (pfIco && finIco) return pfIco === finIco;

  const pfDic = normalizePartyDic(pf.dic);
  const finDic = normalizePartyDic(finalCustomer.dic);
  if (pfDic && finDic) return pfDic === finDic;

  const pfName = normalizePartyText(pf.name);
  const finName = normalizePartyText(finalCustomer.name);
  if (!pfName || !finName || pfName !== finName) return false;

  // Pokud chybí srovnatelné IČO i DIČ, nesmí si odporovat kontakt ani identifikační údaje (adresa/e-mail)
  if (proformaContactId && finalContactId && proformaContactId !== finalContactId) {
    return false;
  }
  const pfEmail = normalizePartyText(pf.email);
  const finEmail = normalizePartyText(finalCustomer.email);
  if (pfEmail && finEmail && pfEmail !== finEmail) return false;

  const pfCity = normalizePartyText(pf.city);
  const finCity = normalizePartyText(finalCustomer.city);
  if (pfCity && finCity && pfCity !== finCity) return false;

  const pfStreet = normalizePartyText(pf.street);
  const finStreet = normalizePartyText(finalCustomer.street);
  if (pfStreet && finStreet && pfStreet !== finStreet) return false;

  const pfZip = normalizePartyIcoDigits(pf.zip);
  const finZip = normalizePartyIcoDigits(finalCustomer.zip);
  if (pfZip && finZip && pfZip !== finZip) return false;

  return true;
}

async function buildProformaAdvanceDeductionsTx(
  tx: DbTransaction | typeof db,
  companyId: string,
  proforma: Invoice,
  settlementDuzp?: string,
  vatStatus?: CompanyVatStatus,
): Promise<{
  deductions: AdvanceDeductionInput[];
  postDuzpAllocs: ProformaPostDuzpAlloc[];
}> {
  const advanceDeductions: AdvanceDeductionInput[] = [];
  const postDuzpAllocs: ProformaPostDuzpAlloc[] = [];
  if (proforma.docType !== "proforma") {
    return { deductions: advanceDeductions, postDuzpAllocs };
  }

  const [linkedTaxDocs, proformaAllocs] = await Promise.all([
    tx
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, companyId),
          eq(invoices.relatedDocumentId, proforma.id),
          eq(invoices.docType, "tax_document"),
          eq(invoices.status, "issued"),
        ),
      )
      .orderBy(asc(invoices.duzp), asc(invoices.createdAt)),
    tx
      .select({
        id: paymentAllocations.id,
        paymentId: paymentAllocations.paymentId,
        amountMinor: paymentAllocations.amountMinor,
        paidAt: payments.paidAt,
        direction: payments.direction,
      })
      .from(paymentAllocations)
      .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
      .where(
        and(
          eq(paymentAllocations.invoiceId, proforma.id),
          eq(payments.companyId, companyId),
        ),
      )
      .orderBy(asc(payments.paidAt), asc(paymentAllocations.createdAt), asc(payments.id)),
  ]);

  if (proformaAllocs.some((a) => a.direction !== "in" && a.amountMinor !== 0)) {
    throw new DocumentDomainError(
      `Zálohová faktura ${proforma.number} obsahuje evidovanou vratku platby — před vyúčtováním nejprve vyrovnejte vratku (případně dobropisujte dotčený daňový doklad k přijaté platbě).`,
      409,
    );
  }

  if (linkedTaxDocs.length === 0 && proformaAllocs.length === 0 && proforma.paidMinor <= 0) {
    return { deductions: advanceDeductions, postDuzpAllocs };
  }

  const cutoff = settlementDuzp ? settlementDuzp.slice(0, 10) : "";

  if (cutoff) {
    const laterTaxDoc = linkedTaxDocs.find((td) => td.duzp.slice(0, 10) > cutoff);
    if (laterTaxDoc) {
      throw new DocumentDomainError(
        `K zálohové faktuře existuje daňový doklad k platbě č. ${laterTaxDoc.number} s DUZP ${laterTaxDoc.duzp}, které je po DUZP vyúčtovací faktury (${cutoff}). Upravte DUZP vyúčtovací faktury nebo stornujte chybný daňový doklad.`,
        409,
      );
    }
  }

  let eligiblePaidMinor = proforma.paidMinor;
  const eligibleSlotsByPayment = new Map<string, { payDay: string; remaining: number }>();
  const eligibleSlotsOrder: Array<{ paymentId: string; payDay: string; isBeforeDuzp: boolean }> = [];
  let unallocatedRemaining = 0;
  let unallocatedPreDuzpMinor = 0;
  let unallocatedHistDay = "";

  if (cutoff && proformaAllocs.length > 0) {
    eligiblePaidMinor = 0;
    let allocatedTotal = 0;
    for (const a of proformaAllocs) {
      const amt = Math.max(0, a.amountMinor);
      allocatedTotal += amt;
      const payDay = a.paidAt.slice(0, 10);
      if (payDay > cutoff) {
        postDuzpAllocs.push(a);
      } else {
        eligiblePaidMinor += amt;
        const prev = eligibleSlotsByPayment.get(a.paymentId);
        if (prev) {
          prev.remaining += amt;
        } else {
          eligibleSlotsByPayment.set(a.paymentId, { payDay, remaining: amt });
          eligibleSlotsOrder.push({ paymentId: a.paymentId, payDay, isBeforeDuzp: payDay < cutoff });
        }
      }
    }
    // Historická nealokovaná úhrada vedle běžných plateb: použijeme trvale uložený
    // `legacyPaidMinor`/`legacyPaidAt` (stejně jako při vystavení DD a stornu platby).
    const legacySnap = resolveLegacyPaidSnapshot(proforma, allocatedTotal);
    if (legacySnap.legacyMinor > 0) {
      if (!legacySnap.legacyPaidAt) {
        throw new DocumentDomainError(
          `Zálohová faktura ${proforma.number} obsahuje nealokovanou historickou úhradu (${formatCzk(legacySnap.legacyMinor, { currency: proforma.currency })}) bez data úhrady vedle běžných plateb. Vyrovnejte prosím úhrady před vystavením vyúčtovací faktury.`,
          409,
        );
      }
      const legacyDay = legacySnap.legacyPaidAt.slice(0, 10);
      if (legacyDay > cutoff) {
        throw new DocumentDomainError(
          `Zálohová faktura ${proforma.number} obsahuje historickou úhradu s datem ${legacyDay} po DUZP konečné faktury (${cutoff}). Upravte DUZP nebo vyrovnejte úhrady.`,
          409,
        );
      }
      eligiblePaidMinor += legacySnap.legacyMinor;
      const legacySlotId = `legacy:${proforma.id}`;
      eligibleSlotsByPayment.set(legacySlotId, {
        payDay: legacyDay,
        remaining: legacySnap.legacyMinor,
      });
      eligibleSlotsOrder.push({
        paymentId: legacySlotId,
        payDay: legacyDay,
        isBeforeDuzp: legacyDay < cutoff,
      });
    }
  } else if (!cutoff && proformaAllocs.length > 0) {
    let allocatedTotal = 0;
    for (const a of proformaAllocs) {
      const amt = Math.max(0, a.amountMinor);
      allocatedTotal += amt;
      const payDay = a.paidAt.slice(0, 10);
      const prev = eligibleSlotsByPayment.get(a.paymentId);
      if (prev) {
        prev.remaining += amt;
      } else {
        eligibleSlotsByPayment.set(a.paymentId, { payDay, remaining: amt });
        eligibleSlotsOrder.push({ paymentId: a.paymentId, payDay, isBeforeDuzp: false });
      }
    }
    const legacySnap = resolveLegacyPaidSnapshot(proforma, allocatedTotal);
    if (legacySnap.legacyMinor > 0 && legacySnap.legacyPaidAt) {
      const legacyDay = legacySnap.legacyPaidAt.slice(0, 10);
      const legacySlotId = `legacy:${proforma.id}`;
      eligibleSlotsByPayment.set(legacySlotId, {
        payDay: legacyDay,
        remaining: legacySnap.legacyMinor,
      });
      eligibleSlotsOrder.push({
        paymentId: legacySlotId,
        payDay: legacyDay,
        isBeforeDuzp: false,
      });
    }
    eligiblePaidMinor = Math.max(proforma.paidMinor, allocatedTotal + legacySnap.legacyMinor);
  } else if (cutoff && proformaAllocs.length === 0 && proforma.paidMinor > 0) {
    if (!proforma.paidAt) {
      throw new DocumentDomainError(
        `Zálohová faktura ${proforma.number} má uhrazenou částku bez data úhrady — doplňte datum úhrady před vystavením vyúčtovací faktury.`,
        409,
      );
    }
    const histDay = proforma.paidAt.slice(0, 10);
    if (histDay > cutoff) {
      throw new DocumentDomainError(
        `Zálohová faktura ${proforma.number} obsahuje nealokovanou úhradu s datem ${histDay} po DUZP konečné faktury (${cutoff}). Upravte DUZP nebo zaevidujte platbu ke konečné faktuře.`,
        409,
      );
    }
    unallocatedRemaining = proforma.paidMinor;
    unallocatedHistDay = histDay;
    if (histDay < cutoff) {
      unallocatedPreDuzpMinor = proforma.paidMinor;
    }
  } else if (!cutoff && proformaAllocs.length === 0 && proforma.paidMinor > 0) {
    unallocatedRemaining = proforma.paidMinor;
    unallocatedHistDay = proforma.paidAt ? proforma.paidAt.slice(0, 10) : "";
  }

  const postDuzpPaymentIds = new Set(postDuzpAllocs.map((a) => a.paymentId));
  let taxedGrossSum = 0;

  // Nejprve zkonstruujeme odpočtové řádky pro všechny platné daňové doklady a zkontrolujeme
  // nekladné částky či post-DUZP vazbu, poté je jedním sdíleným solverem spárujeme se sloty (§ 37a ZDPH).
  const orderedTaxDocs = [
    ...linkedTaxDocs.filter((td) => Boolean(td.sourcePaymentId)),
    ...linkedTaxDocs.filter((td) => !td.sourcePaymentId),
  ];

  const preparedTaxDocs: Array<{
    sourcePaymentId: string | null;
    duzp: string;
    totalMinor: number;
    number: string;
  }> = [];

  for (const td of orderedTaxDocs) {
    if (td.sourcePaymentId && postDuzpPaymentIds.has(td.sourcePaymentId)) {
      throw new DocumentDomainError(
        `Daňový doklad k přijaté platbě č. ${td.number} je navázán na platbu přijatou až po DUZP vyúčtovací faktury (${cutoff}). Upravte DUZP vyúčtovací faktury nebo stornujte chybný daňový doklad.`,
        409,
      );
    }
    const snap = parseVatBreakdownSnapshot(td.vatBreakdownJson);
    const hist = resolveTaxDocHistoricalRate(td, proforma.currency);
    const tdIsCzkOrHasHistRate =
      (proforma.currency || "CZK").trim().toUpperCase() === "CZK" || Boolean(hist.historicalRate);
    let tdGross = 0;
    const tdDeductionRows: AdvanceDeductionInput[] = [];
    if (snap && snap.vatBreakdown.length > 0) {
      for (const b of snap.vatBreakdown) {
        if (b.totalMinor <= 0) continue;
        tdGross += b.totalMinor;
        tdDeductionRows.push({
          sourceNumber: td.number,
          sourceVariableSymbol: td.variableSymbol || undefined,
          sourceProformaId: proforma.id,
          sourceTaxDocumentId: td.id,
          sourceDate: td.duzp,
          taxRate: b.rate,
          baseMinor: b.baseMinor,
          vatMinor: b.vatMinor,
          totalMinor: b.totalMinor,
          baseCzkMinor: tdIsCzkOrHasHistRate ? b.baseCzkMinor : undefined,
          vatCzkMinor: tdIsCzkOrHasHistRate ? b.vatCzkMinor : undefined,
          hasHistoricalCzk: tdIsCzkOrHasHistRate,
          ...hist,
          wasTaxed: true,
        });
      }
    } else {
      const tdItems = await tx
        .select()
        .from(invoiceItems)
        .where(eq(invoiceItems.invoiceId, td.id));
      const byRate = new Map<number, { base: number; vat: number; total: number }>();
      for (const it of tdItems) {
        const cur = byRate.get(it.vatRate) ?? { base: 0, vat: 0, total: 0 };
        cur.base += it.subtotalMinor;
        cur.vat += it.vatMinor;
        cur.total += it.totalMinor;
        byRate.set(it.vatRate, cur);
      }
      for (const [rate, sums] of byRate.entries()) {
        tdGross += sums.total;
        tdDeductionRows.push({
          sourceNumber: td.number,
          sourceVariableSymbol: td.variableSymbol || undefined,
          sourceProformaId: proforma.id,
          sourceTaxDocumentId: td.id,
          sourceDate: td.duzp,
          taxRate: rate,
          baseMinor: sums.base,
          vatMinor: sums.vat,
          totalMinor: sums.total,
          ...hist,
          wasTaxed: true,
        });
      }
    }

    const tdDay = td.duzp.slice(0, 10);
    if (tdGross <= 0) {
      const headerGross = resolveTaxDocumentGrossMinor(td);
      if (headerGross > 0) {
        throw new DocumentDomainError(
          `Daňový doklad k přijaté platbě č. ${td.number} (DUZP ${tdDay}) nemá uložený rozpis DPH ani řádky — nelze určit sazby DPH pro odpočet § 37a; nejprve doklad opravte nebo stornujte.`,
          409,
        );
      }
      throw new DocumentDomainError(
        `Daňový doklad k přijaté platbě č. ${td.number} (DUZP ${tdDay}) má nulovou nebo zápornou částku — stornujte jej před vystavením vyúčtovací faktury.`,
        409,
      );
    }

    preparedTaxDocs.push({
      sourcePaymentId: td.sourcePaymentId,
      duzp: td.duzp,
      totalMinor: tdGross,
      number: td.number,
    });
    taxedGrossSum += tdGross;
    advanceDeductions.push(...tdDeductionRows);
  }

  let uncoveredSlotsByPayment = new Map<string, number>();
  if (proformaAllocs.length > 0) {
    const eligibleAllocs = eligibleSlotsOrder.map((item) => ({
      paymentId: item.paymentId,
      paidAt: item.payDay,
      amountMinor: eligibleSlotsByPayment.get(item.paymentId)?.remaining ?? 0,
    }));
    const rec = reconcileProformaTaxDocsToSlots(eligibleAllocs, preparedTaxDocs);
    if (!rec.ok) {
      throw new DocumentDomainError(rec.error, 409);
    }
    uncoveredSlotsByPayment = rec.uncoveredByPayment;
  } else {
    for (const td of preparedTaxDocs) {
      const tdDay = td.duzp.slice(0, 10);
      const dayMatches = !unallocatedHistDay || unallocatedHistDay === tdDay;
      if (td.sourcePaymentId || !dayMatches || td.totalMinor > unallocatedRemaining) {
        throw new DocumentDomainError(
          `Daňový doklad k přijaté platbě č. ${td.number} (DUZP ${tdDay}, ${formatCzk(td.totalMinor, { currency: proforma.currency })}) neodpovídá započitatelné úhradě zálohy ${proforma.number} (chybí evidovaná platba nebo jde o chybný/duplicitní daňový doklad).`,
          409,
        );
      }
      unallocatedRemaining -= td.totalMinor;
    }
  }

  // Ochrana proti dvojímu odpočtu (§ 37a ZDPH): součet vystavených daňových dokladů k záloze
  // nesmí převýšit započitatelnou úhradu zálohy.
  if (taxedGrossSum > eligiblePaidMinor) {
    throw new DocumentDomainError(
      `Součet vystavených daňových dokladů k záloze ${proforma.number} (${formatCzk(taxedGrossSum, { currency: proforma.currency })}) převyšuje započitatelnou úhradu zálohy (${formatCzk(eligiblePaidMinor, { currency: proforma.currency })}). Doplňte chybějící úhradu nebo stornujte duplicitní daňový doklad.`,
      409,
    );
  }

  // § 20a odst. 1 a § 28 odst. 1 písm. a) ZDPH: pro plátce DPH musí být KAŽDÁ platba přijatá
  // před DUZP plně pokryta výše spárovanými daňovými doklady k přijaté platbě.
  const isTaxableAdvanceRegime =
    vatStatus === "vat_payer" &&
    proforma.vatMode === "standard" &&
    proforma.vatRegime !== "non_vat" &&
    proforma.vatRegime !== "eu_goods_exempt" &&
    proforma.vatRegime !== "export_goods_exempt" &&
    proforma.vatRegime !== "third_country_service";
  if (cutoff && isTaxableAdvanceRegime) {
    const hasUncoveredSlot = eligibleSlotsOrder.some(
      (item) => item.isBeforeDuzp && (uncoveredSlotsByPayment.get(item.paymentId) ?? 0) > 0,
    );
    const hasUncoveredHistorical = unallocatedPreDuzpMinor > 0 && unallocatedRemaining > 0;
    if (hasUncoveredSlot || hasUncoveredHistorical) {
      throw new DocumentDomainError(
        `K záloze ${proforma.number} byla přijata platba před DUZP konečné faktury (${cutoff}) bez odpovídajícího daňového dokladu k přijaté platbě (§ 20a ZDPH). Nejprve vystavte daňový doklad k přijaté platbě ze zálohové faktury.`,
        409,
      );
    }
  }

  const untaxedGross = Math.max(0, eligiblePaidMinor - taxedGrossSum);
  if (untaxedGross > 0) {
    advanceDeductions.push({
      sourceNumber: proforma.number,
      sourceProformaId: proforma.id,
      sourceTaxDocumentId: null,
      sourceDate: proforma.paidAt ?? proforma.issueDate,
      taxRate: 0,
      baseMinor: untaxedGross,
      vatMinor: 0,
      totalMinor: untaxedGross,
      wasTaxed: false,
    });
  }

  return { deductions: advanceDeductions, postDuzpAllocs };
}

function computePostDuzpAppliedMinor(
  postDuzpAllocs: ProformaPostDuzpAlloc[],
  finalTotalMinor: number,
): number {
  if (postDuzpAllocs.length === 0 || finalTotalMinor <= 0) return 0;
  let applied = 0;
  for (const alloc of postDuzpAllocs) {
    const remaining = finalTotalMinor - applied;
    if (remaining <= 0) break;
    applied += Math.min(Math.max(0, alloc.amountMinor), remaining);
  }
  return applied;
}

/**
 * Přesune platby přijaté po DUZP vyúčtovací faktury ze zálohové faktury na úhradu konečné pohledávky,
 * aby nezkreslovaly základ DPH záloh (§ 20a / § 37a ZDPH) a zároveň správně snižovaly nedoplatek.
 * Při úplném přesunu alokace aktualizuje také odkaz v `bank_transactions.matched_invoice_id`.
 */
async function applyPostDuzpPaymentsToFinalInvoiceTx(
  tx: DbTransaction,
  params: {
    proforma: Invoice;
    finalInvoiceId: string;
    finalTotalMinor: number;
    postDuzpAllocs: ProformaPostDuzpAlloc[];
    now: string;
  },
) {
  if (params.postDuzpAllocs.length === 0) return;

  const pfPrimaryDir = params.proforma.totalMinor < 0 ? "out" : "in";
  const pfBefore = await computeInvoiceAllocationSummary(
    tx,
    params.proforma.companyId,
    params.proforma.id,
    pfPrimaryDir,
  );
  const pfLegacy = resolveLegacyPaidSnapshot(params.proforma, pfBefore.netAllocMinor);

  let appliedTotal = 0;
  let detachedFromProformaTotal = 0;
  let latestPaidAt: string | null = null;

  for (const alloc of params.postDuzpAllocs) {
    const remaining = Math.max(0, params.finalTotalMinor - appliedTotal);
    const moveMinor = Math.min(alloc.amountMinor, remaining);

    // Zachováme původního plátce a zdrojovou zálohu na řádku platby ještě PŘED přesunem alokace
    // na konečnou fakturu, aby změna odběratele na konceptu konečné faktury nikdy nepřiřadila
    // již přijatou hotovostní platbu jinému subjektu (§ 4 zákona č. 254/2004 Sb.) ani nezpůsobila
    // dvojí započtení pokladního dokladu navázaného na původní zálohu.
    await tx
      .update(payments)
      .set({
        originInvoiceId: sql`COALESCE(${payments.originInvoiceId}, ${params.proforma.id})`,
        counterpartySnapshotJson: sql`CASE WHEN ${payments.counterpartySnapshotJson} = '' THEN ${params.proforma.customerSnapshotJson} ELSE ${payments.counterpartySnapshotJson} END`,
      })
      .where(
        and(eq(payments.id, alloc.paymentId), eq(payments.companyId, params.proforma.companyId)),
      );

    // Každou po-DUZP alokaci přesuneme ze zálohové faktury na konečnou fakturu (při vyčerpaném
    // doplatku s amountMinor = 0 jako neuplatněný přeplatek), aby žádná po-DUZP platba nezůstala
    // uvězněná na vyúčtované záloze, neztratila vazbu na odběratele (hotovostní limit) a šla
    // vždy atomicky zrušit / odpárovat.
    await tx
      .update(paymentAllocations)
      .set({ invoiceId: params.finalInvoiceId, amountMinor: moveMinor })
      .where(eq(paymentAllocations.id, alloc.id));
    if (moveMinor > 0) {
      appliedTotal += moveMinor;
      if (!latestPaidAt || alloc.paidAt > latestPaidAt) {
        latestPaidAt = alloc.paidAt;
      }
    }

    await tx
      .update(bankTransactions)
      .set({ matchedInvoiceId: params.finalInvoiceId })
      .where(
        and(
          eq(bankTransactions.companyId, params.proforma.companyId),
          eq(bankTransactions.paymentId, alloc.paymentId),
          eq(bankTransactions.matchedInvoiceId, params.proforma.id),
        ),
      );

    detachedFromProformaTotal += alloc.amountMinor;
  }

  if (detachedFromProformaTotal > 0) {
    const pfAfter = await computeInvoiceAllocationSummary(
      tx,
      params.proforma.companyId,
      params.proforma.id,
      pfPrimaryDir,
    );
    const pfNext = computeReconciledPaidState({
      inv: params.proforma,
      legacyMinor: pfLegacy.legacyMinor,
      legacyPaidAt: pfLegacy.legacyPaidAt,
      after: pfAfter,
    });
    await tx
      .update(invoices)
      .set({
        paidMinor: pfNext.paidMinor,
        paidAt: pfNext.paidAt,
        legacyPaidMinor: pfLegacy.legacyMinor,
        legacyPaidAt: pfLegacy.legacyPaidAt,
        updatedAt: params.now,
      })
      .where(
        and(eq(invoices.id, params.proforma.id), eq(invoices.companyId, params.proforma.companyId)),
      );
  }
  if (appliedTotal > 0) {
    await tx
      .update(invoices)
      .set({
        paidMinor: appliedTotal,
        paidAt: latestPaidAt,
        legacyPaidMinor: 0,
        legacyPaidAt: null,
        updatedAt: params.now,
      })
      .where(
        and(
          eq(invoices.id, params.finalInvoiceId),
          eq(invoices.companyId, params.proforma.companyId),
        ),
      );
  }
}

export class DocumentDomainError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
    public readonly warnings: string[] = [],
    /** Strojově čitelné údaje pro klienta (např. částky k potvrzení). */
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "DocumentDomainError";
  }
}

export interface DocumentItemInput {
  /** ID uložené položky; při úpravě konceptu se zachová (jen pokud patří k tomuto dokladu). */
  id?: string;
  description: string;
  quantityMilli: number;
  unit: string;
  unitPriceMinor: number;
  priceType?: PriceType;
  catalogItemId?: string | null;
  vatRate: number;
  taxCategory?: LineTaxCategory;
  pdpCode?: string;
  /** Členění DPH; null = podle režimu, bez uvedení se u uložené položky nemění. */
  vatClassification?: string | null;
}

export interface CustomerSnapshotInput {
  name: string;
  ico?: string;
  dic?: string;
  vatPayer?: boolean;
  street?: string;
  city?: string;
  zip?: string;
  country?: string;
  email?: string;
}

export interface BankSnapshotInput {
  label?: string;
  accountNumber: string;
  iban: string;
  swift: string;
}

export function buildSupplierSnapshot(company: Company) {
  const vatStatus = normalizeCompanyVatStatus(company.vatStatus, company.vatPayer);
  return {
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
    ...(company.registryNoteEn ? { registryNoteEn: company.registryNoteEn } : {}),
  };
}

/**
 * Členění DPH položek k uložení. Koncept, nabídka a záloha drží jen výslovnou volbu (null = určí se
 * později), vystavením daňového dokladu se zafixuje výsledná hodnota. Neplátce členění nemá.
 */
function resolveItemClassifications(p: {
  docType: SalesDocType;
  status: string;
  vatStatus: CompanyVatStatus;
  vatRegime: VatRegime;
  items: DocumentItemInput[];
  calculated: Array<{ effectiveVatRate: number; taxCategory: LineTaxCategory }>;
  warnings: string[];
}): Array<string | null> {
  if (!usesVatClassification(p.vatStatus)) return p.items.map(() => null);
  const final = p.status === "issued" && p.docType !== "quote" && p.docType !== "proforma";
  const resolved = p.items.map((it, i) => {
    const explicit = it.vatClassification?.trim() || null;
    const error = validateVatClassification("sale", explicit);
    if (error) throw new DocumentDomainError(`Položka „${it.description}“: ${error}`, 400);
    if (explicit || !final) return explicit;
    const calc = p.calculated[i]!;
    return defaultSalesVatClassification({
      vatStatus: p.vatStatus,
      vatRegime: p.vatRegime,
      taxCategory: calc.taxCategory,
      vatRate: calc.effectiveVatRate,
    });
  });
  if (final) {
    p.warnings.push(
      ...vatClassificationWarnings(
        "sale",
        p.vatStatus,
        p.vatRegime,
        p.items.map((it, i) => ({ description: it.description, vatClassification: resolved[i]! })),
      ),
    );
  }
  return resolved;
}

/** Ručně zvolené členění položky zdrojového dokladu pro kopii nebo navazující doklad. */
export function carriedVatClassification(
  company: Company,
  src: Pick<Invoice, "vatRegime" | "vatMode">,
  item: { vatClassification: string | null; taxCategory: string; vatRate: number },
): string | null {
  const vatStatus = normalizeCompanyVatStatus(company.vatStatus, company.vatPayer);
  return manualSalesVatClassification(item.vatClassification, {
    vatStatus,
    vatRegime: (src.vatRegime as VatRegime) || deriveRegimeFromLegacyVatMode(src.vatMode, vatStatus),
    taxCategory: item.taxCategory,
    vatRate: item.vatRate,
  });
}

/**
 * Okolnost platby a příznak EET prodejky. Koncept drží jen výslovnou volbu (NULL = určí se při
 * vystavení), ostatní typy dokladů mají obojí NULL, protože EET posuzuje až konkrétní úhrada.
 */
function resolveReceiptEet(p: {
  docType: string;
  status: string;
  method: string;
  channel: string | null | undefined;
  explicit: boolean | null | undefined;
  date: string;
}): { paymentChannel: string | null; subjectToEet: boolean | null } {
  if (p.docType !== "sales_receipt") return { paymentChannel: null, subjectToEet: null };
  const paymentChannel = p.channel || null;
  const channelError = validatePaymentChannel(p.method, paymentChannel);
  if (channelError) throw new DocumentDomainError(channelError, 400);
  if (p.status !== "issued") return { paymentChannel, subjectToEet: p.explicit ?? null };
  const eet = resolveSubjectToEet(
    p.explicit,
    defaultSubjectToEet({ method: p.method, channel: paymentChannel, date: p.date }),
    p.date,
  );
  if (!eet.ok) throw new DocumentDomainError(eet.error, 400);
  return { paymentChannel, subjectToEet: eet.value };
}

export async function recordDocumentAudit(
  tx: DbTransaction,
  params: {
    companyId: string;
    docKind?: "invoice" | "purchase" | "cash_voucher";
    documentId: string;
    action: string;
    actorUserId?: string | null;
    actorLabel?: string;
    reason?: string;
    detail?: Record<string, unknown>;
    now?: string;
    /** Vlastní ID události; primární klíč tak může hlídat jednorázovost operace. */
    id?: string;
  },
) {
  await tx.insert(documentAuditEvents).values({
    id: params.id ?? crypto.randomUUID(),
    companyId: params.companyId,
    docKind: params.docKind ?? "invoice",
    documentId: params.documentId,
    action: params.action,
    actorUserId: params.actorUserId ?? null,
    actorLabel: params.actorLabel ?? "user",
    reason: params.reason ?? "",
    detailJson: JSON.stringify(params.detail ?? {}),
    createdAt: params.now ?? new Date().toISOString(),
  });
}

export async function getClosedThroughDuzp(
  tx: DbTransaction | typeof db,
  companyId: string,
): Promise<string | null> {
  const [row] = await tx
    .select({ closedThroughDuzp: closedPeriods.closedThroughDuzp })
    .from(closedPeriods)
    .where(eq(closedPeriods.companyId, companyId))
    .orderBy(desc(closedPeriods.closedThroughDuzp))
    .limit(1);
  return row?.closedThroughDuzp ?? null;
}

export interface ResolvedFx {
  rate: string;
  rateNumeric: number;
  amount: number;
  date: string;
  source: "czk" | "cnb" | "fixed" | "manual" | "inherited" | "import";
  milli: number;
}

/**
 * Vyřeší směnný kurz pro doklad. Pro CZK vrací 1:1 (`source: "czk"`).
 * Pro cizí měnu: pokud je zdroj ruční/pevný/zděděný (dobropis § 42 odst. 5) a kurz je kladný,
 * použije jej; jinak VŽDY autoritativně načte kurz ČNB ke dni DUZP na serveru (nikdy nevěří
 * klientské hodnotě označené jako "cnb" ani nepodsouvá tiché `1:1`).
 */
export async function resolveDocumentFx(params: {
  currency: string;
  duzp: string;
  exchangeRate?: string | number | null;
  exchangeRateAmount?: number | null;
  exchangeRateDate?: string | null;
  exchangeRateSource?: string | null;
  exchangeRateMilli?: number | null;
  /** Pouze pro důvěryhodné interní cesty (např. vytěžený ISDOC v Inboxu) smí přijmout `source: "import"`. */
  allowTrustedImport?: boolean;
  strict: boolean;
}): Promise<ResolvedFx> {
  const currency = params.currency.trim().toUpperCase() || "CZK";
  if (currency === "CZK") {
    return {
      rate: "1",
      rateNumeric: 1,
      amount: 1,
      date: params.duzp,
      source: "czk",
      milli: 1000,
    };
  }

  const explicitSource = params.exchangeRateSource;
  const rawRate =
    params.exchangeRate !== undefined && params.exchangeRate !== null && String(params.exchangeRate).trim() !== ""
      ? Number(String(params.exchangeRate).replace(",", "."))
      : params.exchangeRateMilli && params.exchangeRateMilli > 0 && params.exchangeRateMilli !== 1000
        ? params.exchangeRateMilli / 1000
        : NaN;
  const amount =
    params.exchangeRateAmount && Number.isInteger(params.exchangeRateAmount) && params.exchangeRateAmount > 0
      ? params.exchangeRateAmount
      : 1;

  const isTrustedExplicitSource =
    explicitSource === "manual" ||
    explicitSource === "fixed" ||
    explicitSource === "inherited" ||
    (Boolean(params.allowTrustedImport) && explicitSource === "import");
  const isUnverifiedImportParity =
    explicitSource === "import" && rawRate === 1 && amount === 1;

  if (isTrustedExplicitSource && !isUnverifiedImportParity && Number.isFinite(rawRate) && rawRate > 0) {
    const rateStr =
      typeof params.exchangeRate === "string" && params.exchangeRate.trim()
        ? params.exchangeRate.trim().replace(",", ".")
        : String(rawRate);
    return {
      rate: rateStr,
      rateNumeric: rawRate,
      amount,
      date: params.exchangeRateDate && isRealIsoDate(params.exchangeRateDate) ? params.exchangeRateDate : params.duzp,
      source: explicitSource,
      milli: rateToMilli(rawRate, amount),
    };
  }

  // Zdroj "cnb" (nebo výchozí) se vždy ověřuje autoritativně proti ČNB ke dni DUZP.
  try {
    const quote = await resolveCnbQuoteForDate(currency, params.duzp);
    return {
      rate: quote.rate,
      rateNumeric: quote.rateNumeric,
      amount: quote.amount,
      date: quote.publishedDate,
      source: "cnb",
      milli: rateToMilli(quote.rateNumeric, quote.amount),
    };
  } catch (err) {
    if (!params.strict) {
      return {
        rate: "0",
        rateNumeric: 0,
        amount: 1,
        date: "",
        source: "cnb",
        milli: 1000,
      };
    }
    if (err instanceof CnbRateError) {
      throw new DocumentDomainError(err.message, err.status);
    }
    throw new DocumentDomainError(
      `Nepodařilo se načíst kurz ČNB pro ${currency} ke dni ${params.duzp}. Zadejte kurz ručně nebo uložte doklad jako koncept.`,
      502,
    );
  }
}

/** Koncept v cizí měně bez kurzu (výpadek ČNB); stejné varování při vytvoření i úpravě. */
function missingRateWarnings(currency: string, duzp: string, rateNumeric: number, notRequested = false): string[] {
  if (currency === "CZK" || rateNumeric > 0) return [];
  const later = "kurz se načte při změně částek, měny nebo DUZP a při vystavení.";
  return [
    notRequested
      ? `Koncept v měně ${currency} nemá kurz; ${later}`
      : `Kurz ČNB pro ${currency} k DUZP ${duzp} se teď nepodařilo načíst (dočasný výpadek ČNB). Koncept je uložený bez kurzu; ${later}`,
  ];
}

type DirectoryContact = ContactIdentity & {
  defaultCurrency: string | null;
  defaultBankAccountId: string | null;
  defaultLanguage: string | null;
};

/**
 * Automaticky předvyplněná měna, účet a jazyk (`currencySource` / `printLanguageSource: "auto"`,
 * automatický `bankAccountSource`) musí odpovídat kontaktu, na který se doklad naváže. Liší-li se (kontakt mezitím přibyl nebo se
 * změnil, klient ho nenašel), doklad se nevytvoří: změnit měnu za uživatele by změnilo význam cen.
 * Ručně zvolené hodnoty se neposuzují.
 */
async function assertAutomaticPreferences(params: {
  company: Company;
  contact: DirectoryContact;
  currency: string;
  currencySource: "explicit" | "auto";
  bankAccountId: string | null;
  bankAccountSource: StoredBankAccountSource | null;
  /** Automaticky předvyplněný jazyk; undefined = zvolený uživatelem nebo ho doplní server. */
  autoLanguage?: DocumentLanguage;
}): Promise<void> {
  const { company, contact } = params;
  const expectedLanguage = resolveDocumentLanguage({ contactDefault: contact.defaultLanguage }).language;
  if (params.autoLanguage && params.autoLanguage !== expectedLanguage) {
    throw new DocumentDomainError(
      `Odběratel odpovídá kontaktu ${contact.name} z adresáře, který má doklady ${expectedLanguage === "en" ? "anglicky" : "česky"}, doklad je ale předvyplněný jinak. ` +
        "Vyberte kontakt z adresáře znovu, nebo jazyk dokladu zvolte ručně.",
      409,
    );
  }
  const autoCurrency = params.currencySource === "auto";
  const autoBank =
    Boolean(params.bankAccountId) && params.bankAccountSource !== null && params.bankAccountSource !== "explicit";
  if (!autoCurrency && !autoBank) return;
  const accounts = await db.select().from(bankAccounts).where(eq(bankAccounts.companyId, company.id));
  const expectedCurrency = autoCurrency
    ? resolveDocumentCurrency({
        contactDefault: contact.defaultCurrency,
        contactAccountCurrency: contactAccountCurrency(accounts, contact.defaultBankAccountId),
        companyDefault: company.defaultCurrency,
      }).currency
    : params.currency;
  const expectedBank = chooseDocumentBankAccount(accounts, {
    currency: expectedCurrency,
    contactDefaultBankAccountId: contact.defaultBankAccountId,
  }).account;
  const bankDiffers = autoBank && expectedBank !== null && expectedBank.id !== params.bankAccountId;
  if (expectedCurrency === params.currency && !bankDiffers) return;
  throw new DocumentDomainError(
    `Odběratel odpovídá kontaktu ${contact.name} z adresáře, pro kterého platí měna ${expectedCurrency}` +
      `${expectedBank ? ` a účet ${formattedAccountNumber(expectedBank)}` : ""}, doklad je ale předvyplněný jinak. ` +
      "Vyberte kontakt z adresáře znovu, nebo měnu a účet zvolte ručně.",
    409,
  );
}

/** Adresář firmy pro kontrolu, že doklad a navázaný kontakt popisují stejný subjekt. */
async function loadContactDirectory(companyId: string, conn: typeof db | DbTransaction = db): Promise<DirectoryContact[]> {
  return conn
    .select({
      id: contacts.id,
      name: contacts.name,
      ico: contacts.ico,
      dic: contacts.dic,
      defaultCurrency: contacts.defaultCurrency,
      defaultBankAccountId: contacts.defaultBankAccountId,
      defaultLanguage: contacts.defaultLanguage,
    })
    .from(contacts)
    .where(eq(contacts.companyId, companyId));
}

/**
 * Založí nového odběratele z vystavovaného dokladu a vrátí jeho id. Souběžná vystavení téže firmy se
 * serializují a adresář se pod zámkem načte znovu: kontakt, který mezitím založil jiný doklad, se použije.
 * Null = doklad zůstane bez vazby (víc možných kontaktů, nebo jen stejný název bez IČO a DIČ).
 * Volat před přidělením čísla, aby pořadí zámků (kontakty, potom číselná řada) bylo všude stejné.
 */
async function saveNewContact(
  tx: DbTransaction,
  p: { companyId: string; party: CustomerSnapshotInput; now: string },
): Promise<string | null> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`contacts:${p.companyId}`}, 0))`);
  const directory = await loadContactDirectory(p.companyId, tx);
  const match = resolveContact(directory, p.party);
  if (match.kind === "match") return match.contact.id;
  if (match.kind !== "none") return null;
  if (!p.party.ico && !p.party.dic && directory.some((c) => sameName(c.name, p.party.name))) return null;
  return insertContact(tx, {
    companyId: p.companyId,
    now: p.now,
    party: {
      name: p.party.name,
      ico: p.party.ico ?? "",
      dic: p.party.dic ?? "",
      vatPayer: Boolean(p.party.vatPayer),
      street: p.party.street ?? "",
      city: p.party.city ?? "",
      zip: p.party.zip ?? "",
      country: p.party.country || "Česká republika",
      email: p.party.email ?? "",
    },
  });
}

/**
 * Jazyk dokladu, který vzniká z jiného (dobropis, vrubopis, vyúčtování, daňový doklad k platbě,
 * převod nabídky, duplikát): výchozí jazyk odběratele, bez něj jazyk zdrojového dokladu.
 */
export async function followUpDocumentLanguage(
  companyId: string,
  src: Pick<Invoice, "contactId" | "printLanguage">,
): Promise<DocumentLanguage> {
  const [contact] = src.contactId
    ? await db
        .select({ defaultLanguage: contacts.defaultLanguage })
        .from(contacts)
        .where(and(eq(contacts.id, src.contactId), eq(contacts.companyId, companyId)))
    : [];
  return asDocumentLanguage(contact?.defaultLanguage) ?? asDocumentLanguage(src.printLanguage) ?? "cs";
}

/**
 * Znaménka položek podle typu dokladu (web i MCP):
 * - dobropis: záporné smí být množství nebo cena, ne obojí (řádek by částku zvyšoval),
 * - ostatní doklady: kladné množství a nezáporná cena; slevu řeší discountPercent, opravu dobropis.
 */
function assertItemSigns(
  docType: SalesDocType,
  items: Array<{ quantityMilli: number; unitPriceMinor: number }>,
  isUnchanged: (index: number) => boolean = () => false,
): void {
  items.forEach((it, i) => {
    if (isUnchanged(i)) return;
    if (docType === "credit_note") {
      if (it.quantityMilli < 0 && it.unitPriceMinor < 0) {
        throw new DocumentDomainError(
          `Položka #${i + 1}: na dobropisu smí být záporné jen množství, nebo jen cena, ne obojí.`,
          400,
        );
      }
      return;
    }
    if (it.quantityMilli <= 0 || it.unitPriceMinor < 0) {
      throw new DocumentDomainError(
        `Položka #${i + 1}: ${DOC_TYPE_LABELS[docType].short} musí mít kladné množství a nezápornou cenu. Pro slevu použijte slevu na dokladu, pro opravu vystaveného dokladu dobropis.`,
        400,
      );
    }
  });
}

/**
 * Je zadaný VS výslovný (nesmí ho přepsat číslo dokladu)? Bez uvedeného původu (starší klient, přímé
 * volání API) je výslovný každý nový VS, který není jen opsaný z čísla v témže požadavku.
 */
function isExplicitVariableSymbol(params: {
  variableSymbol: string;
  source: "explicit" | "auto" | undefined;
  requestedNumber: string;
  docType: SalesDocType;
  stored?: Pick<Invoice, "variableSymbol" | "explicitVariableSymbol">;
}): boolean {
  const { variableSymbol: vs, stored } = params;
  if (!vs || params.source === "auto") return false;
  if (params.source === "explicit") return true;
  if (stored && stored.variableSymbol === vs) return stored.explicitVariableSymbol === vs;
  return (
    vs !== extractVariableSymbol(params.requestedNumber, params.docType) &&
    vs !== extractVariableSymbol(params.requestedNumber)
  );
}

/** Vystavit lze jen doklad s nezápornou hodnotou plnění (kromě dobropisu; ten hlídá validateForIssue). */
function assertSupplyNotNegative(docType: SalesDocType, totals: { subtotalMinor: number; vatTotalMinor: number }): void {
  if (docType === "credit_note" || totals.subtotalMinor + totals.vatTotalMinor >= 0) return;
  throw new DocumentDomainError(
    `${DOC_TYPE_LABELS[docType].short} nesmí mít zápornou celkovou hodnotu. Pro vrácení částky vystavte dobropis.`,
    400,
  );
}

/** Sestaví QR platební řetězec (SPAYD pro CZK / CZ IBAN, EPC SEPA pro EUR bez CZ IBAN). */
export function buildPaymentQrPayload(params: {
  showQr: boolean;
  docType: SalesDocType;
  paymentMethod: string;
  iban: string;
  swift: string;
  supplierName: string;
  amountMinor: number;
  currency: string;
  dueDate: string;
  variableSymbol: string;
  constantSymbol: string;
  specificSymbol?: string;
  number: string;
}): string {
  if (!params.showQr) return "";
  if (params.paymentMethod !== "bank_transfer") return "";
  if (
    params.docType === "quote" ||
    params.docType === "credit_note" ||
    params.docType === "tax_document" ||
    params.docType === "sales_receipt"
  ) {
    return "";
  }
  if (!params.iban || params.amountMinor <= 0) return "";
  const currency = params.currency.trim().toUpperCase();
  const compactIban = params.iban.replace(/\s+/g, "").toUpperCase();
  const msg = `${DOC_TYPE_LABELS[params.docType].short} ${params.number}`;

  // EUR SEPA platby (včetně českých IBANů): použijeme standard EPC069-12, protože SPAYD 1.0 garantuje mezibankovní zpracování jen pro CZK.
  if (currency === "EUR") {
    return buildEpcSepaQr({
      iban: compactIban,
      bic: params.swift,
      beneficiaryName: params.supplierName,
      amountMinor: params.amountMinor,
      currency: "EUR",
      remittanceText: msg,
    });
  }

  return buildSpayd({
    iban: compactIban,
    bic: params.swift,
    amountMinor: params.amountMinor,
    currency,
    dueDate: params.dueDate,
    variableSymbol: params.variableSymbol,
    constantSymbol: params.constantSymbol,
    specificSymbol: params.specificSymbol,
    message: msg,
  });
}

export interface CreateDocumentInput {
  company: Company;
  actorUserId?: string | null;
  actorLabel?: string;
  action: "draft" | "issue";
  docType: SalesDocType;
  sequenceId?: string | null;
  number?: string;
  contactId?: string | null;
  /**
   * Doklad vzniká z jiného dokladu firmy (dobropis, vyúčtování, daňový doklad k platbě, kopie):
   * vazba na kontakt, historické údaje odběratele a položky se přebírají bez nové kontroly.
   */
  copiedFromDocument?: boolean;
  saveContact?: boolean;
  description?: string;
  customer: CustomerSnapshotInput;
  issueDate: string;
  duzp: string;
  dueDate: string;
  paymentMethod: "bank_transfer" | "cash" | "card";
  /** Okolnost platby a příznak EET prodejky (ostatní doklady je mají na úhradě). Bez příznaku výchozí podle způsobu. */
  paymentChannel?: PaymentChannel | null;
  subjectToEet?: boolean | null;
  bankAccountId?: string | null;
  /** Původ volby účtu (explicit | contact | currency | default), viz bank-account-choice.ts. */
  bankAccountSource?: StoredBankAccountSource | null;
  bankAccountNumber?: string;
  bankIban?: string;
  bankSwift?: string;
  variableSymbol?: string;
  /** Zadal VS uživatel (`explicit`), nebo se odvodí z čísla (`auto`)? Viz `isExplicitVariableSymbol`. */
  variableSymbolSource?: "explicit" | "auto";
  constantSymbol?: string;
  specificSymbol?: string;
  orderNumber?: string;
  discountPercent?: number;
  currency?: string;
  /** Měna předvyplněná automaticky (`auto`), nebo zvolená uživatelem (`explicit`, výchozí). */
  currencySource?: "explicit" | "auto";
  exchangeRate?: string | number | null;
  exchangeRateAmount?: number | null;
  exchangeRateDate?: string | null;
  exchangeRateSource?: string | null;
  exchangeRateMilli?: number | null;
  /** Jazyk dokladu; bez něj výchozí jazyk navázaného odběratele, jinak čeština. */
  printLanguage?: DocumentLanguage;
  /** Jazyk předvyplněný automaticky (`auto`), nebo zvolený uživatelem (`explicit`, výchozí). */
  printLanguageSource?: "explicit" | "auto";
  priceType?: PriceType;
  vatMode?: VatMode;
  vatRegime?: VatRegime;
  pdpCode?: string;
  roundToWhole?: boolean;
  showQr?: boolean;
  proformaDeductionMinor?: number;
  advanceDeductions?: AdvanceDeductionInput[];
  advanceDeductionTargets?: AdvanceDeductionTargetInput[];
  relatedDocumentId?: string | null;
  /**
   * Částky, které uživatel při vystavení viděl (vyúčtování zálohy v editoru). Liší-li se konečný
   * výpočet pod zámkem zálohy, vystavení skončí 409 a editor si vyžádá potvrzení nových částek.
   */
  expectedAmounts?: StoredHeaderAmounts;
  sourcePaymentId?: string | null;
  originalDocumentNumber?: string;
  originalDuzp?: string | null;
  correctionReason?: string;
  correctionType?: string;
  recurringId?: string | null;
  tags?: string[];
  noteBefore?: string;
  noteAfter?: string;
  internalNote?: string;
  idempotencyKey?: string | null;
  items: DocumentItemInput[];
}

export interface AdvanceDeductionTargetInput {
  sourceTaxDocumentId?: string | null;
  sourceNumber?: string | null;
  taxRate: number;
  targetTaxRate: number | null;
}

function applyAdvanceDeductionTargetOverrides(
  deductions: AdvanceDeductionInput[],
  overrides?: AdvanceDeductionTargetInput[],
  preserved?: Array<{
    sourceTaxDocumentId?: string | null;
    sourceNumber?: string | null;
    taxRate: number;
    targetTaxRate?: number | null;
  }>,
): AdvanceDeductionInput[] {
  if ((!overrides || overrides.length === 0) && (!preserved || preserved.length === 0)) {
    return deductions;
  }
  const matchTarget = (
    d: AdvanceDeductionInput,
    list?: Array<{
      sourceTaxDocumentId?: string | null;
      sourceNumber?: string | null;
      taxRate: number;
      targetTaxRate?: number | null;
    }>,
  ): { found: boolean; value: number | null | undefined } => {
    if (!list || list.length === 0) return { found: false, value: undefined };
    if (d.sourceTaxDocumentId) {
      const byTd = list.find(
        (o) => o.sourceTaxDocumentId === d.sourceTaxDocumentId && o.taxRate === d.taxRate,
      );
      if (byTd) return { found: true, value: byTd.targetTaxRate };
    }
    if (d.sourceNumber) {
      const byNum = list.find(
        (o) => (o.sourceNumber ?? "") === d.sourceNumber && o.taxRate === d.taxRate,
      );
      if (byNum) return { found: true, value: byNum.targetTaxRate };
    }
    const byRate = list.filter(
      (o) => !o.sourceTaxDocumentId && !o.sourceNumber && o.taxRate === d.taxRate,
    );
    if (byRate.length === 1) return { found: true, value: byRate[0].targetTaxRate };
    return { found: false, value: undefined };
  };
  return deductions.map((d) => {
    const ov = matchTarget(d, overrides);
    if (ov.found) {
      return { ...d, targetTaxRate: ov.value ?? null };
    }
    if (typeof d.targetTaxRate === "number") return d;
    const prev = matchTarget(d, preserved);
    if (prev.found && typeof prev.value === "number") {
      return { ...d, targetTaxRate: prev.value };
    }
    return d;
  });
}

export function resolveEffectiveRegime(
  company: Company,
  requestedRegime?: VatRegime,
  requestedVatMode?: VatMode,
  customerCountry?: string,
  customerDic?: string,
): { vatStatus: CompanyVatStatus; vatRegime: VatRegime; vatMode: VatMode } {
  const vatStatus = normalizeCompanyVatStatus(company.vatStatus, company.vatPayer);
  if (vatStatus === "non_vat_payer") {
    return { vatStatus, vatRegime: "non_vat", vatMode: "non_vat" };
  }
  const regime =
    requestedRegime ??
    deriveRegimeFromLegacyVatMode(requestedVatMode, vatStatus, customerCountry, customerDic);
  return {
    vatStatus,
    vatRegime: regime,
    vatMode: deriveVatModeFromRegime(regime),
  };
}

/**
 * Vytvoří koncept nebo rovnou vystaví doklad.
 * - Koncept dostává dočasné číslo `KONCEPT-...` a nespotřebovává řadu.
 * - Vystavení projde `validateForIssue`, vyřeší kurz ČNB, přidělí číslo z řady, zamrazí
 *   `vatBreakdownJson` + CZK částky, zapíše auditní událost a odepíše sklad v jedné transakci.
 */
export async function createOrIssueDocument(input: CreateDocumentInput): Promise<{
  id: string;
  number: string;
  docType: SalesDocType;
  status: "draft" | "issued";
  warnings: string[];
  totalMinor: number;
  totalCzkMinor: number;
  vatRegime: VatRegime;
  exchangeRate: number;
  exchangeRateAmount: number;
  exchangeRateDate: string;
  currency: string;
  spaydString: string;
}> {
  const company = input.company;
  const now = new Date().toISOString();
  const docType = input.docType;

  // Daňový doklad k přijaté platbě smí vzniknout pouze vazbou na konkrétní přijatou platbu zálohy (§ 20a ZDPH).
  if (docType === "tax_document" && !input.sourcePaymentId) {
    throw new DocumentDomainError(
      "Daňový doklad k přijaté platbě nelze vystavit bez vazby na přijatou úhradu zálohové faktury. Vystavte jej z detailu uhrazené zálohové faktury.",
      400,
    );
  }

  const currency = (input.currency ?? "CZK").trim().toUpperCase();
  const priceType: PriceType = input.priceType ?? "without_vat";
  const discountPercent = Math.min(100, Math.max(0, Math.round(input.discountPercent ?? 0)));

  const { vatStatus, vatRegime, vatMode } = resolveEffectiveRegime(
    company,
    input.vatRegime,
    input.vatMode,
    input.customer.country,
    input.customer.dic,
  );

  // Ověření vlastnictví odkazovaných záznamů (E25) včetně číselné řady
  const catalogIds = [
    ...new Set(input.items.map((it) => it.catalogItemId).filter((v): v is string => Boolean(v))),
  ];
  const [contactRows, bankRows, relatedRows, catalogRows, sequenceRows] = await Promise.all([
    input.contactId
      ? db
          .select({ id: contacts.id })
          .from(contacts)
          .where(and(eq(contacts.id, input.contactId), eq(contacts.companyId, company.id)))
      : Promise.resolve([]),
    input.bankAccountId
      ? db
          .select()
          .from(bankAccounts)
          .where(and(eq(bankAccounts.id, input.bankAccountId), eq(bankAccounts.companyId, company.id)))
      : Promise.resolve([]),
    input.relatedDocumentId
      ? db
          .select({
            id: invoices.id,
            docType: invoices.docType,
            number: invoices.number,
            duzp: invoices.duzp,
            contactId: invoices.contactId,
            customerSnapshotJson: invoices.customerSnapshotJson,
          })
          .from(invoices)
          .where(and(eq(invoices.id, input.relatedDocumentId), eq(invoices.companyId, company.id)))
      : Promise.resolve([]),
    catalogIds.length > 0
      ? db
          .select()
          .from(catalogItems)
          .where(and(inArray(catalogItems.id, catalogIds), eq(catalogItems.companyId, company.id)))
      : Promise.resolve([]),
    input.sequenceId
      ? db
          .select({ id: numberSequences.id })
          .from(numberSequences)
          .where(and(eq(numberSequences.id, input.sequenceId), eq(numberSequences.companyId, company.id)))
      : Promise.resolve([]),
  ]);

  if (input.contactId && !contactRows[0]) {
    throw new DocumentDomainError("Vybraný kontakt nepatří do aktivní firmy.", 400);
  }
  if (input.bankAccountId && !bankRows[0]) {
    throw new DocumentDomainError("Vybraný bankovní účet nepatří do aktivní firmy.", 400);
  }
  if (input.relatedDocumentId && !relatedRows[0]) {
    throw new DocumentDomainError("Související doklad nepatří do aktivní firmy.", 400);
  }
  if (catalogRows.length !== catalogIds.length) {
    throw new DocumentDomainError("Položka ceníku nepatří do aktivní firmy.", 400);
  }
  if (input.sequenceId && !sequenceRows[0]) {
    throw new DocumentDomainError("Vybraná číselná řada nepatří do aktivní firmy.", 400);
  }
  const catalogById = new Map(catalogRows.map((c) => [c.id, c]));

  // Kontakt a údaje odběratele musí popisovat stejný subjekt. Údaje převzaté z jiného dokladu
  // (vyúčtování zálohy) jsou historické a s dnešním adresářem se neporovnávají.
  const related = relatedRows[0];
  const inheritsCustomer =
    Boolean(input.copiedFromDocument) ||
    Boolean(
      related &&
        related.contactId === (input.contactId || null) &&
        samePartyIdentity(JSON.parse(related.customerSnapshotJson || "{}"), input.customer),
    );
  // Jeden výsledek pro kontrolu totožnosti, vazbu i výchozí měnu a účet (stejné pravidlo jako MCP a editor).
  const contactDirectory =
    !input.copiedFromDocument && (input.contactId || input.customer.ico || input.customer.dic)
      ? await loadContactDirectory(company.id)
      : [];
  const contactMatch = resolveContact(contactDirectory, input.customer, input.contactId);
  let linkedContactId = input.contactId || null;
  if (!inheritsCustomer) {
    const refuse =
      contactMatch.kind === "conflict"
        ? Boolean(input.contactId || identifiersConflict(input.customer, contactDirectory))
        : contactMatch.kind === "ambiguous" && Boolean(input.saveContact);
    if (refuse && "message" in contactMatch) {
      throw new DocumentDomainError(
        `${contactMatch.message} Vyberte správný kontakt z adresáře, nebo doklad uložte bez vazby na kontakt.`,
        400,
      );
    }
  }
  if (!linkedContactId && input.saveContact && contactMatch.kind === "match") {
    linkedContactId = contactMatch.contact.id;
  }
  // Kontakt se stejným IČO, ale jiným DIČ: doklad zůstane bez vazby (ručně změněné údaje).
  // Koncept kontakt nezakládá: rozepsané údaje (název jedné firmy, IČO jiné před načtením z ARES) by
  // v adresáři zůstaly i po opravě dokladu. Založí se při vystavení, tedy z konečných údajů.
  const createsContact =
    input.action === "issue" && !linkedContactId && Boolean(input.saveContact) && contactMatch.kind === "none";
  if (
    linkedContactId &&
    contactMatch.kind === "match" &&
    !inheritsCustomer &&
    !related &&
    !(input.advanceDeductions && input.advanceDeductions.length > 0)
  ) {
    await assertAutomaticPreferences({
      company,
      contact: contactMatch.contact,
      currency,
      currencySource: input.currencySource ?? "explicit",
      bankAccountId: input.bankAccountId || null,
      bankAccountSource: input.bankAccountSource ?? null,
      autoLanguage: input.printLanguageSource === "auto" ? input.printLanguage : undefined,
    });
  }
  const { language: printLanguage } = resolveDocumentLanguage({
    explicit: input.printLanguage,
    contactDefault: contactDirectory.find((c) => c.id === linkedContactId)?.defaultLanguage,
  });
  if (!input.copiedFromDocument) assertItemSigns(docType, input.items);

  let bankSnapshot: BankSnapshotInput = {
    label: "",
    accountNumber: (input.bankAccountNumber ?? "").trim(),
    iban: (input.bankIban ?? "").trim(),
    swift: (input.bankSwift ?? "").trim(),
  };
  if (bankRows[0]) {
    const acc = bankRows[0];
    const cleanAccNo = (acc.accountNumber ?? "").trim();
    const cleanCode = (acc.bankCode ?? "").replace(/\D/g, "");
    const formattedAccNo =
      cleanAccNo &&
      !cleanAccNo.includes("/") &&
      !/^[A-Z]{2}\d{2}/i.test(cleanAccNo.replace(/\s+/g, "")) &&
      /^\d{4}$/.test(cleanCode)
        ? `${cleanAccNo}/${cleanCode}`
        : cleanAccNo;
    bankSnapshot = {
      label: acc.label,
      accountNumber: formattedAccNo,
      iban: acc.iban || czechAccountToIban(formattedAccNo, acc.bankCode),
      swift: acc.swift,
    };
  } else if (bankSnapshot.accountNumber || bankSnapshot.iban) {
    const bankCheck = validateBankAccountInput({
      accountNumber: bankSnapshot.accountNumber,
      iban: bankSnapshot.iban,
    });
    if (!bankCheck.ok) {
      throw new DocumentDomainError(bankCheck.error, 400);
    }
    bankSnapshot = {
      ...bankSnapshot,
      accountNumber: bankCheck.accountNumber,
      iban: bankCheck.iban,
    };
  }

  // Hotovostní zaokrouhlení na celé jednotky jen v CZK (§ 36 odst. 5 ZDPH) — nikdy ne u EUR/USD
  // a nikdy ne u daňového dokladu k přijaté platbě (musí přesně odpovídat přijaté částce vč. haléřů).
  const effectiveRound =
    currency === "CZK" && docType !== "tax_document"
      ? input.paymentMethod === "cash"
        ? true
        : Boolean(input.roundToWhole)
      : false;

  const isTax = isVatTaxDocument(docType, vatStatus, vatRegime);
  // Pro opravný doklad s vazbou na původní doklad zdědíme kurz z původního dokladu uvnitř transakce (§ 42 odst. 7),
  // takže předtransakční ČNB lookup nespouštíme přísně (jinak by výpadek ČNB blokoval platný dobropis nebo skryl 409).
  const isLinkedCorrective =
    (docType === "credit_note" || docType === "debit_note") &&
    Boolean(input.relatedDocumentId || input.originalDocumentNumber?.trim());
  const fx = await resolveDocumentFx({
    currency,
    duzp: input.duzp,
    exchangeRate: input.exchangeRate,
    exchangeRateAmount: input.exchangeRateAmount,
    exchangeRateDate: input.exchangeRateDate,
    exchangeRateSource: input.exchangeRateSource,
    exchangeRateMilli: input.exchangeRateMilli,
    strict: input.action === "issue" && (isTax || currency !== "CZK") && !isLinkedCorrective,
  });

  const normalizedItems = input.items.map((it) => {
    const taxCategory = it.taxCategory ?? defaultLineTaxCategoryForRegime(vatRegime, it.vatRate);
    return {
      ...it,
      taxCategory,
      pdpCode: it.pdpCode ?? (taxCategory === "domestic_rc_92a" ? (input.pdpCode ?? "") : ""),
      priceType: it.priceType ?? priceType,
    };
  });

  const initialAdvanceDeductions = input.advanceDeductions
    ? applyAdvanceDeductionTargetOverrides(
        input.advanceDeductions,
        input.advanceDeductionTargets,
      )
    : undefined;

  const totals = calculateInvoiceTotals({
    items: normalizedItems,
    vatMode,
    vatRegime,
    roundToWhole: effectiveRound,
    discountPercent,
    priceType,
    proformaDeductionMinor: input.proformaDeductionMinor ?? 0,
    advanceDeductions: initialAdvanceDeductions,
    duzp: input.duzp,
    currency,
    exchangeRate: fx.rateNumeric,
    exchangeRateAmount: fx.amount,
  });
  if (
    input.action === "issue" &&
    !(docType === "invoice" && relatedRows[0]?.docType === "proforma") &&
    initialAdvanceDeductions &&
    initialAdvanceDeductions.length > 0
  ) {
    const ambiguous = findAmbiguousAdvanceTargetRates({
      items: normalizedItems,
      vatMode,
      vatRegime,
      discountPercent,
      priceType,
      advanceDeductions: initialAdvanceDeductions,
      duzp: input.duzp,
    });
    if (ambiguous.length > 0) {
      const a = ambiguous[0];
      throw new DocumentDomainError(
        `Zdaněná záloha ${a.sourceNumber || ""} (${a.taxRate} %) odpovídá více cílovým sazbám plnění (${a.candidateTargetRates.join(" %, ")} %) po zákonné změně sazeb — zadejte prosím cílovou sazbu DPH (targetTaxRate).`,
        400,
      );
    }
  }

  const supplierSnapshot = buildSupplierSnapshot(company);
  const customerSnapshot = {
    name: input.customer.name.trim(),
    ico: (input.customer.ico ?? "").trim(),
    dic: (input.customer.dic ?? "").trim(),
    vatPayer: Boolean(input.customer.vatPayer),
    street: (input.customer.street ?? "").trim(),
    city: (input.customer.city ?? "").trim(),
    zip: (input.customer.zip ?? "").trim(),
    country: (input.customer.country ?? "Česká republika").trim() || "Česká republika",
    email: (input.customer.email ?? "").trim(),
  };

  const originalDocumentNumber =
    input.originalDocumentNumber?.trim() || relatedRows[0]?.number || "";
  const originalDuzp = input.originalDuzp ?? relatedRows[0]?.duzp ?? null;

  const clauses = getStatutoryVatClauses(
    vatStatus,
    vatRegime,
    normalizedItems.map((i) => i.taxCategory),
    printLanguage,
    input.pdpCode ?? "",
  );
  const vatClause = clauses.join(" ");

  const vatSnapshot = buildVatBreakdownSnapshot(totals, {
    currency,
    exchangeRate: fx.rate,
    exchangeRateAmount: fx.amount,
    exchangeRateDate: fx.date || null,
  });

  const invoiceId = crypto.randomUUID();
  const status: "draft" | "issued" = input.action === "draft" ? "draft" : "issued";

  let warnings: string[] = [];

  const normalizedIdempotencyKey = input.idempotencyKey?.trim().slice(0, 128) || null;

  try {
    const result = await db.transaction(async (tx) => {
      // Idempotence na straně serveru: dvojklik během navigace nebo síťový retry se stejným klíčem
      // vrátí již vzniklý doklad a nikdy nevystaví druhé číslo v číselné řadě.
      if (normalizedIdempotencyKey) {
        const idemLockKey = `inv_idem:${company.id}:${normalizedIdempotencyKey}`;
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${idemLockKey}))`);
        const [existingIdem] = await tx
          .select()
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, company.id),
              eq(invoices.idempotencyKey, normalizedIdempotencyKey),
            ),
          )
          .limit(1);
        if (existingIdem) {
          if (existingIdem.status !== status || existingIdem.docType !== docType) {
            throw new DocumentDomainError(
              "Idempotency klíč byl již použit pro jiný stav nebo typ dokladu. Obnovte formulář a zkuste akci znovu.",
              409,
            );
          }
          const existingRate = Number(existingIdem.exchangeRate) || 1;
          return {
            id: existingIdem.id,
            number: existingIdem.number,
            docType: existingIdem.docType as SalesDocType,
            status: (existingIdem.status === "draft" ? "draft" : "issued") as "draft" | "issued",
            totalMinor: existingIdem.totalMinor,
            totalCzkMinor: existingIdem.totalCzkMinor,
            spaydString: existingIdem.spaydString,
            fx: {
              rate: existingIdem.exchangeRate || "1",
              rateNumeric: existingRate,
              amount: existingIdem.exchangeRateAmount || 1,
              date: existingIdem.exchangeRateDate || "",
              source: existingIdem.exchangeRateSource || "czk",
              milli: existingIdem.exchangeRateMilli || 1000,
            },
          };
        }
      }

      let resolvedRelatedId = input.relatedDocumentId ?? null;
      let effectiveFx = fx;
      let effectiveTotals = totals;
      let effectiveVatSnapshot = vatSnapshot;
      let effectiveDeductions = initialAdvanceDeductions ?? [];
      let lockedParentProforma: Invoice | null = null;
      let postDuzpAllocs: ProformaPostDuzpAlloc[] = [];

      // Atomická ochrana souběhu pro daňové doklady k záloze a vyúčtovací faktury (§ 37a ZDPH)
      if (resolvedRelatedId && (docType === "tax_document" || docType === "invoice")) {
        const parentDoc = await lockInvoice(tx, company.id, resolvedRelatedId);
        if (parentDoc && parentDoc.docType === "proforma") {
          if (parentDoc.status !== "issued") {
            throw new DocumentDomainError(
              "Zdrojová zálohová faktura není vystavená (byla stornována nebo je koncept) — navazující doklad nelze vystavit.",
              409,
            );
          }
          lockedParentProforma = parentDoc;
          if (docType === "tax_document") {
            // Sdílené pořadí zámků s reverseInvoicePayment: nejprve faktura (výše), pak řádek platby.
            if (input.sourcePaymentId) {
              const [lockedPay] = await tx
                .select({ id: payments.id, paidAt: payments.paidAt, direction: payments.direction })
                .from(payments)
                .where(
                  and(
                    eq(payments.id, input.sourcePaymentId),
                    eq(payments.companyId, company.id),
                  ),
                )
                .for("update");
              if (!lockedPay) {
                throw new DocumentDomainError(
                  "Přijatá platba byla mezitím odebrána — daňový doklad k přijaté platbě nelze vystavit.",
                  409,
                );
              }
              if (lockedPay.direction !== "in") {
                throw new DocumentDomainError(
                  "Daňový doklad k přijaté platbě lze vystavit pouze k příchozí platbě (§ 20a ZDPH).",
                  409,
                );
              }
              const payDayLocked = lockedPay.paidAt.trim().slice(0, 10);
              if (!isRealIsoDate(payDayLocked) || payDayLocked !== input.duzp.slice(0, 10)) {
                throw new DocumentDomainError(
                  `DUZP daňového dokladu (${input.duzp.slice(0, 10)}) musí přesně odpovídat dni přijetí platby (${payDayLocked || "neplatné datum"}) dle § 20a ZDPH.`,
                  409,
                );
              }
              const [activeAlloc] = await tx
                .select({ id: paymentAllocations.id })
                .from(paymentAllocations)
                .where(
                  and(
                    eq(paymentAllocations.paymentId, input.sourcePaymentId),
                    eq(paymentAllocations.invoiceId, parentDoc.id),
                  ),
                )
                .limit(1);
              if (!activeAlloc) {
                throw new DocumentDomainError(
                  "Alokace platby k zálohové faktuře byla mezitím odebrána — daňový doklad nelze vystavit.",
                  409,
                );
              }
              const [allProformaAllocsRaw, allProformaTaxDocs] = await Promise.all([
                tx
                  .select({
                    paymentId: paymentAllocations.paymentId,
                    amountMinor: paymentAllocations.amountMinor,
                    paidAt: payments.paidAt,
                    direction: payments.direction,
                  })
                  .from(paymentAllocations)
                  .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
                  .where(
                    and(
                      eq(paymentAllocations.invoiceId, parentDoc.id),
                      eq(payments.companyId, company.id),
                    ),
                  )
                  .orderBy(asc(payments.paidAt), asc(paymentAllocations.createdAt), asc(payments.id)),
                tx
                  .select({
                    id: invoices.id,
                    number: invoices.number,
                    sourcePaymentId: invoices.sourcePaymentId,
                    duzp: invoices.duzp,
                    totalMinor: invoices.totalMinor,
                    roundingMinor: invoices.roundingMinor,
                    vatBreakdownJson: invoices.vatBreakdownJson,
                  })
                  .from(invoices)
                  .where(
                    and(
                      eq(invoices.companyId, company.id),
                      eq(invoices.relatedDocumentId, parentDoc.id),
                      eq(invoices.docType, "tax_document"),
                      eq(invoices.status, "issued"),
                    ),
                  )
                  .orderBy(asc(invoices.duzp), asc(invoices.createdAt)),
              ]);
              if (allProformaAllocsRaw.some((a) => a.direction !== "in" && a.amountMinor !== 0)) {
                throw new DocumentDomainError(
                  `Zálohová faktura ${parentDoc.number} obsahuje evidovanou vratku platby — před vystavením daňového dokladu k přijaté platbě nejprve vyrovnejte vratku.`,
                  409,
                );
              }
              const tdIdsMissingSnap = allProformaTaxDocs
                .filter((td) => {
                  const p = parseVatBreakdownSnapshot(td.vatBreakdownJson);
                  return !p || p.vatBreakdown.length === 0;
                })
                .map((td) => td.id);
              const tdItemsByInv = new Map<string, Array<{ totalMinor: number }>>();
              if (tdIdsMissingSnap.length > 0) {
                const rows = await tx
                  .select({ invoiceId: invoiceItems.invoiceId, totalMinor: invoiceItems.totalMinor })
                  .from(invoiceItems)
                  .where(inArray(invoiceItems.invoiceId, tdIdsMissingSnap));
                for (const r of rows) {
                  const list = tdItemsByInv.get(r.invoiceId) ?? [];
                  list.push({ totalMinor: r.totalMinor });
                  tdItemsByInv.set(r.invoiceId, list);
                }
              }
              const normalizedTaxDocs = allProformaTaxDocs.map((td) => ({
                sourcePaymentId: td.sourcePaymentId,
                duzp: td.duzp,
                totalMinor: resolveTaxDocumentGrossMinor(td, tdItemsByInv.get(td.id)),
                number: td.number,
              }));
              const allocSumForLegacy = allProformaAllocsRaw.reduce(
                (s, a) => s + Math.max(0, a.amountMinor),
                0,
              );
              const parentLegacy = resolveLegacyPaidSnapshot(parentDoc, allocSumForLegacy);
              const slotsWithLegacy =
                parentLegacy.legacyMinor > 0 && parentLegacy.legacyPaidAt
                  ? [
                      ...allProformaAllocsRaw,
                      {
                        paymentId: `legacy:${parentDoc.id}`,
                        amountMinor: parentLegacy.legacyMinor,
                        paidAt: parentLegacy.legacyPaidAt,
                      },
                    ]
                  : allProformaAllocsRaw;
              const currentRec = reconcileProformaTaxDocsToSlots(
                slotsWithLegacy,
                normalizedTaxDocs,
              );
              if (!currentRec.ok) {
                throw new DocumentDomainError(currentRec.error, 409);
              }
              const existingDirect = allProformaTaxDocs.some(
                (td) => td.sourcePaymentId === input.sourcePaymentId,
              );
              const uncoveredMinor = currentRec.uncoveredByPayment.get(input.sourcePaymentId) ?? 0;
              if (existingDirect || uncoveredMinor <= 0) {
                throw new DocumentDomainError(
                  "Pro tuto platbu již byl daňový doklad k přijaté platbě vystaven.",
                  409,
                );
              }
              const newTdGross = effectiveTotals.totalMinor - effectiveTotals.roundingMinor;
              if (newTdGross <= 0 || newTdGross > uncoveredMinor) {
                throw new DocumentDomainError(
                  `Částka daňového dokladu (${formatCzk(newTdGross, { currency })}) převyšuje dosud nepokrytou část přijaté platby (${formatCzk(uncoveredMinor, { currency })}).`,
                  409,
                );
              }
              // Simulace po přidání nového navázaného DD: ověříme, že stávající nenavázané historické DD
              // zůstanou jednoznačně přiřaditelné i při následném vyúčtování (§ 37a ZDPH).
              const projectedRec = reconcileProformaTaxDocsToSlots(slotsWithLegacy, [
                ...normalizedTaxDocs,
                {
                  sourcePaymentId: input.sourcePaymentId,
                  duzp: input.duzp.slice(0, 10),
                  totalMinor: newTdGross,
                },
              ]);
              if (!projectedRec.ok) {
                throw new DocumentDomainError(projectedRec.error, 409);
              }
            }
            const issuedSettlement = await findIssuedSettlementForProforma(
              tx,
              company.id,
              parentDoc.id,
            );
            if (issuedSettlement) {
              throw new DocumentDomainError(
                `Zálohová faktura ${parentDoc.number} již byla vyúčtována konečnou fakturou ${issuedSettlement.number} — daňový doklad k záloze nelze vystavit dodatečně (hrozilo by dvojí zdanění DPH).`,
                409,
              );
            }
          } else if (docType === "invoice") {
            const [existingSettlementByLink, existingIssuedByDeduction] = await Promise.all([
              tx
                .select({ id: invoices.id, number: invoices.number })
                .from(invoices)
                .where(
                  and(
                    eq(invoices.companyId, company.id),
                    eq(invoices.relatedDocumentId, parentDoc.id),
                    eq(invoices.docType, "invoice"),
                    ne(invoices.status, "cancelled"),
                  ),
                )
                .limit(1),
              findIssuedSettlementForProforma(tx, company.id, parentDoc.id),
            ]);
            const existingSettlement = existingSettlementByLink[0] ?? existingIssuedByDeduction;
            if (existingSettlement) {
              throw new DocumentDomainError(
                `K této zálohové faktuře již existuje vyúčtovací faktura (${existingSettlement.number}). Upravte ji místo zakládání duplicitního vyúčtování.`,
                409,
              );
            }
            if (parentDoc.currency.toUpperCase() !== currency) {
              throw new DocumentDomainError(
                `Vyúčtovací faktura musí být ve stejné měně jako zálohová faktura (${parentDoc.currency}).`,
                400,
              );
            }
            if (
              !sameSettlementCustomer(
                parentDoc.customerSnapshotJson,
                input.customer,
                parentDoc.contactId,
                input.contactId,
              )
            ) {
              throw new DocumentDomainError(
                "Odběratel na vyúčtovací faktuře se neshoduje s odběratelem zdrojové zálohové faktury — zálohu nelze převést na jiný subjekt.",
                409,
              );
            }
            // I při přímém vystavení vyúčtovací faktury (POST /api/invoices) načteme autoritativní
            // zdaněné zálohy pod zámkem zálohy a rozdělíme platby podle DUZP (§ 20a / § 37a).
            const split = await buildProformaAdvanceDeductionsTx(
              tx,
              company.id,
              parentDoc,
              status === "issued" ? input.duzp : undefined,
              status === "issued" ? vatStatus : undefined,
            );
            effectiveDeductions = applyAdvanceDeductionTargetOverrides(
              split.deductions,
              input.advanceDeductionTargets,
              initialAdvanceDeductions,
            );
            postDuzpAllocs = split.postDuzpAllocs;
            if (status === "issued" && effectiveDeductions.length > 0) {
              const ambiguous = findAmbiguousAdvanceTargetRates({
                items: normalizedItems,
                vatMode,
                vatRegime,
                discountPercent,
                priceType,
                advanceDeductions: effectiveDeductions,
                duzp: input.duzp,
              });
              if (ambiguous.length > 0) {
                const a = ambiguous[0];
                throw new DocumentDomainError(
                  `Zdaněná záloha ${a.sourceNumber || ""} (${a.taxRate} %) odpovídá více cílovým sazbám plnění (${a.candidateTargetRates.join(" %, ")} %) po zákonné změně sazeb — zadejte prosím cílovou sazbu DPH (targetTaxRate).`,
                  400,
                );
              }
            }
            effectiveTotals = calculateInvoiceTotals({
              items: normalizedItems,
              vatMode,
              vatRegime,
              roundToWhole: effectiveRound,
              discountPercent,
              priceType,
              proformaDeductionMinor: effectiveDeductions.reduce(
                (a, d) => a + Math.max(0, d.totalMinor),
                0,
              ),
              advanceDeductions: effectiveDeductions.length > 0 ? effectiveDeductions : undefined,
              duzp: input.duzp,
              currency,
              exchangeRate: effectiveFx.rateNumeric,
              exchangeRateAmount: effectiveFx.amount,
            });
            effectiveVatSnapshot = buildVatBreakdownSnapshot(effectiveTotals, {
              currency,
              exchangeRate: effectiveFx.rate,
              exchangeRateAmount: effectiveFx.amount,
              exchangeRateDate: effectiveFx.date || null,
            });
          }
        }
      }

      if (status === "issued") {
        // Při vystavení opravného dokladu automaticky dohledáme původní doklad i podle čísla a zamkneme jej (§ 42–45 ZDPH)
        if (
          (docType === "credit_note" || docType === "debit_note") &&
          !resolvedRelatedId &&
          originalDocumentNumber
        ) {
          const [matchedOrig] = await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(
              and(
                eq(invoices.companyId, company.id),
                eq(invoices.number, originalDocumentNumber),
                eq(invoices.status, "issued"),
              ),
            )
            .limit(1);
          if (matchedOrig) resolvedRelatedId = matchedOrig.id;
        }
        if ((docType === "credit_note" || docType === "debit_note") && resolvedRelatedId) {
          const orig = await lockInvoice(tx, company.id, resolvedRelatedId);
          if (!orig || orig.status !== "issued") {
            throw new DocumentDomainError(
              "Opravný doklad lze vystavit pouze k vystavenému (nestornovanému) původnímu dokladu.",
              409,
            );
          }
          if (orig.currency.toUpperCase() !== currency) {
            throw new DocumentDomainError(
              `Opravný doklad musí být ve stejné měně jako původní doklad (${orig.currency}).`,
              400,
            );
          }
          // § 42 odst. 7 / § 43 ZDPH: cizoměnový opravný daňový doklad musí použít původní směnný kurz
          if (currency !== "CZK") {
            const origHist = resolveTaxDocHistoricalRate(orig, currency);
            if (origHist.historicalRate) {
              const origRateNum = origHist.historicalRate;
              const origAmt = origHist.historicalRateAmount ?? 1;
              effectiveFx = {
                rate:
                  orig.exchangeRate &&
                  Number(String(orig.exchangeRate).replace(",", ".")) === origRateNum
                    ? String(orig.exchangeRate).trim().replace(",", ".")
                    : String(origRateNum),
                rateNumeric: origRateNum,
                amount: origAmt,
                milli: rateToMilli(origRateNum, origAmt),
                date: orig.exchangeRateDate || orig.duzp,
                source: "inherited",
              };
              effectiveTotals = calculateInvoiceTotals({
                items: normalizedItems,
                vatMode,
                vatRegime,
                roundToWhole: effectiveRound,
                discountPercent,
                priceType,
                proformaDeductionMinor: input.proformaDeductionMinor,
                advanceDeductions: effectiveDeductions.length > 0 ? effectiveDeductions : undefined,
                duzp: input.duzp,
                currency,
                exchangeRate: effectiveFx.rateNumeric,
                exchangeRateAmount: effectiveFx.amount,
              });
              effectiveVatSnapshot = buildVatBreakdownSnapshot(effectiveTotals, {
                currency,
                exchangeRate: effectiveFx.rate,
                exchangeRateAmount: effectiveFx.amount,
                exchangeRateDate: effectiveFx.date || null,
              });
            } else if (effectiveFx.source !== "manual" || effectiveFx.rateNumeric <= 0) {
              throw new DocumentDomainError(
                `Původní cizoměnový doklad ${orig.number} (${currency}) nemá ověřený směnný kurz — před vystavením opravného dokladu (§ 42 odst. 7 ZDPH) zadejte ručně kurz původního plnění.`,
                409,
              );
            }
          }
          if (docType === "credit_note") {
            const [existingCredits, existingDebits] = await Promise.all([
              tx
                .select({ totalMinor: invoices.totalMinor })
                .from(invoices)
                .where(
                  and(
                    eq(invoices.companyId, company.id),
                    eq(invoices.relatedDocumentId, orig.id),
                    eq(invoices.docType, "credit_note"),
                    eq(invoices.status, "issued"),
                  ),
                ),
              tx
                .select({ totalMinor: invoices.totalMinor })
                .from(invoices)
                .where(
                  and(
                    eq(invoices.companyId, company.id),
                    eq(invoices.relatedDocumentId, orig.id),
                    eq(invoices.docType, "debit_note"),
                    eq(invoices.status, "issued"),
                  ),
                ),
            ]);
            const origCap =
              computeOriginalGrossSupplyMinor(orig) +
              existingDebits.reduce((a, r) => a + Math.max(0, r.totalMinor), 0);
            const alreadyCredited = existingCredits.reduce((a, r) => a + Math.abs(r.totalMinor), 0);
            if (alreadyCredited + Math.abs(effectiveTotals.totalMinor) > origCap) {
              throw new DocumentDomainError(
                `Součet dobropisů (${formatCzk(alreadyCredited + Math.abs(effectiveTotals.totalMinor), { currency })}) by překročil hodnotu původního dokladu (${formatCzk(origCap, { currency })}).`,
                409,
              );
            }
          }
        }

        // Doklad se vystaví jen s částkami, které uživatel viděl (platby zálohy se mohly mezitím změnit).
        if (input.expectedAmounts) {
          assertAmountsConfirmed(amountsDifference(input.expectedAmounts, effectiveTotals), {
            currency,
            reason: "changed",
          });
        }

        const closedThrough = await getClosedThroughDuzp(tx, company.id);
        assertSupplyNotNegative(docType, effectiveTotals);
        const validation = validateForIssue({
          docType,
          vatStatus,
          vatRegime,
          pdpCode: input.pdpCode ?? "",
          issueDate: input.issueDate,
          duzp: input.duzp,
          dueDate: input.dueDate,
          paymentMethod: input.paymentMethod,
          currency,
          exchangeRate: effectiveFx.rateNumeric,
          exchangeRateAmount: effectiveFx.amount,
          exchangeRateDate: effectiveFx.date || null,
          exchangeRateSource: effectiveFx.source,
          totalMinor: effectiveTotals.totalMinor,
          totalCzkMinor: effectiveTotals.totalCzkMinor,
          supplier: supplierSnapshot,
          customer: customerSnapshot,
          originalDocumentNumber,
          correctionReason: input.correctionReason ?? "",
          closedThroughDuzp: closedThrough,
          items: normalizedItems,
        });
        if (!validation.ok) {
          throw new DocumentDomainError(validation.errors[0], 400, validation.warnings);
        }
        warnings = validation.warnings;

        // Hotovostní prodejka je ihned uhrazena — musí projít agregovanou kontrolou denního limitu 270 000 Kč (§ 4 zák. 254/2004 Sb.)
        if (docType === "sales_receipt" && input.paymentMethod === "cash" && effectiveTotals.totalMinor !== 0) {
          const cashCheck = await checkDailyCashLimit(tx, {
            companyId: company.id,
            date: input.issueDate,
            amountMinor: Math.abs(effectiveTotals.totalMinor),
            currency,
            direction: "in",
            counterpartyName: customerSnapshot.name,
            counterpartyIco: customerSnapshot.ico,
          });
          if (!cashCheck.ok) {
            throw new DocumentDomainError(cashCheck.error, 400);
          }
        }
      }

      // Kontakt: při vystavení volitelně založit do adresáře
      const contactId =
        createsContact && customerSnapshot.name
          ? await saveNewContact(tx, { companyId: company.id, party: customerSnapshot, now })
          : linkedContactId;

      // Číslo dokladu: koncept nespotřebovává řadu; vystavení přiděluje atomicky.
      let number: string;
      let sequenceId: string | null = input.sequenceId || null;
      if (status === "draft") {
        number = buildDraftPlaceholderNumber(invoiceId);
      } else {
        const requestedNum =
          input.number && !isDraftPlaceholderNumber(input.number) ? input.number.trim() : "";
        const allocated = await allocateDocumentNumber(tx, {
          companyId: company.id,
          docType,
          issueDate: input.issueDate,
          sequenceId: input.sequenceId || null,
          requestedNumber: requestedNum,
        });
        number = allocated.number;
        sequenceId = allocated.sequenceId;

        const [dup] = await tx
          .select({ id: invoices.id })
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, company.id),
              eq(invoices.docType, docType),
              eq(invoices.number, number),
            ),
          );
        if (dup) {
          throw new NumberingError(
            `Doklad s číslem ${number} už existuje. Zvolte jiné číslo.`,
            409,
          );
        }
      }

      const rawInputVs = (input.variableSymbol ?? "").trim();
      const requestedNumTrim = (input.number ?? "").trim();
      const wasDerivedFromRequestedNumber =
        Boolean(rawInputVs) &&
        Boolean(requestedNumTrim) &&
        (rawInputVs === extractVariableSymbol(requestedNumTrim, docType) ||
          rawInputVs === extractVariableSymbol(requestedNumTrim));
      const explicitVs = isExplicitVariableSymbol({
        variableSymbol: rawInputVs,
        source: input.variableSymbolSource,
        requestedNumber: requestedNumTrim,
        docType,
      });
      const shouldAutoDeriveVs =
        status === "issued" &&
        !explicitVs &&
        (!rawInputVs || (wasDerivedFromRequestedNumber && number !== requestedNumTrim));

      let variableSymbol = shouldAutoDeriveVs
        ? await resolveUniqueAutoVs(tx, company.id, number, docType)
        : rawInputVs || (status === "issued" ? await resolveUniqueAutoVs(tx, company.id, number, docType) : "");

      // Pokud prohlížeč poslal VS odvozený z čísla (které se nezměnilo), stejně jej prověříme
      // pod firemním zámkem proti kolizím napříč řadami a kanonickým duplicitám.
      if (status === "issued" && !explicitVs && !shouldAutoDeriveVs && wasDerivedFromRequestedNumber) {
        variableSymbol = await resolveUniqueAutoVs(tx, company.id, number, docType);
      }
      const constantSymbol = (input.constantSymbol ?? "").trim();
      const specificSymbol = (input.specificSymbol ?? "").trim();

      const creditedPostDuzpMinor =
        status === "issued" && docType === "invoice"
          ? computePostDuzpAppliedMinor(postDuzpAllocs, effectiveTotals.totalMinor)
          : 0;
      const qrDueMinor = Math.max(0, effectiveTotals.totalMinor - creditedPostDuzpMinor);
      const spaydString = buildPaymentQrPayload({
        showQr: (input.showQr ?? true) && qrDueMinor > 0,
        docType,
        paymentMethod: input.paymentMethod,
        iban: bankSnapshot.iban,
        swift: bankSnapshot.swift,
        supplierName: supplierSnapshot.name,
        amountMinor: qrDueMinor,
        currency,
        dueDate: input.dueDate,
        variableSymbol,
        constantSymbol,
        specificSymbol,
        number,
      });

      const receiptEet = resolveReceiptEet({
        docType,
        status,
        method: input.paymentMethod,
        channel: input.paymentChannel,
        explicit: input.subjectToEet,
        date: input.issueDate,
      });

      const effectiveImmediatePaidMinor =
        (docType === "sales_receipt" || docType === "tax_document") && status === "issued"
          ? effectiveTotals.totalMinor
          : 0;

      await tx.insert(invoices).values({
        id: invoiceId,
        companyId: company.id,
        sequenceId,
        contactId,
        docType,
        number,
        status,
        quoteStatus: "open",
        description: input.description?.trim() || normalizedItems[0]?.description || "",
        issueDate: input.issueDate,
        duzp: input.duzp,
        dueDate: input.dueDate,
        paymentMethod: input.paymentMethod,
        ...receiptEet,
        variableSymbol,
        explicitVariableSymbol: explicitVs ? variableSymbol : null,
        constantSymbol,
        specificSymbol,
        orderNumber: (input.orderNumber ?? "").trim(),
        discountPercent,
        currency,
        exchangeRateMilli: effectiveFx.milli,
        exchangeRate: effectiveFx.rate,
        exchangeRateAmount: effectiveFx.amount,
        exchangeRateDate: effectiveFx.date || null,
        exchangeRateSource: effectiveFx.source,
        printLanguage,
        priceType,
        vatMode,
        vatRegime,
        pdpCode: (input.pdpCode ?? "").trim(),
        vatClause,
        roundToWhole: effectiveRound,
        showQr: docType !== "tax_document" && docType !== "quote" && docType !== "credit_note" && (input.showQr ?? true),
        noteBefore: input.noteBefore ?? "",
        settlementNote: docType === "invoice" && lockedParentProforma ? SETTLEMENT_NOTE_AUTO : null,
        noteAfter: input.noteAfter ?? "",
        internalNote: input.internalNote ?? "",
        tagsJson: JSON.stringify(input.tags ?? []),
        relatedDocumentId: resolvedRelatedId,
        sourcePaymentId: input.sourcePaymentId ?? null,
        originalDocumentNumber,
        originalDuzp,
        correctionReason: (input.correctionReason ?? "").trim(),
        correctionType: (input.correctionType ?? "").trim(),
        proformaDeductionMinor: effectiveTotals.proformaDeductionMinor,
        recurringId: input.recurringId ?? null,
        supplierSnapshotJson: JSON.stringify(supplierSnapshot),
        customerSnapshotJson: JSON.stringify(customerSnapshot),
        bankSnapshotJson: JSON.stringify(bankSnapshot),
        bankAccountSource: isStoredBankAccountSource(input.bankAccountSource) ? input.bankAccountSource : null,
        bankAccountSourceRef: isStoredBankAccountSource(input.bankAccountSource)
          ? bankSnapshotRef(bankSnapshot)
          : null,
        subtotalMinor: effectiveTotals.subtotalMinor,
        vatTotalMinor: effectiveTotals.taxableVatTotalMinor,
        roundingMinor: effectiveTotals.roundingMinor,
        totalMinor: effectiveTotals.totalMinor,
        subtotalCzkMinor: effectiveTotals.subtotalCzkMinor,
        vatTotalCzkMinor: effectiveTotals.vatTotalCzkMinor,
        totalCzkMinor: effectiveTotals.totalCzkMinor,
        vatBreakdownJson: JSON.stringify(effectiveVatSnapshot),
        paidMinor: effectiveImmediatePaidMinor,
        legacyPaidMinor: effectiveImmediatePaidMinor !== 0 ? Math.abs(effectiveImmediatePaidMinor) : 0,
        legacyPaidAt:
          effectiveImmediatePaidMinor !== 0
            ? docType === "tax_document"
              ? input.duzp
              : input.issueDate
            : null,
        spaydString,
        idempotencyKey: normalizedIdempotencyKey,
        issuedAt: status === "issued" ? now : null,
        paidAt: effectiveImmediatePaidMinor !== 0 ? (docType === "tax_document" ? input.duzp : input.issueDate) : null,
        createdAt: now,
        updatedAt: now,
      });

      const itemClassifications = resolveItemClassifications({
        docType, status, vatStatus, vatRegime, items: normalizedItems, calculated: effectiveTotals.items, warnings,
      });
      await tx.insert(invoiceItems).values(
        normalizedItems.map((it, i) => {
          const calc = effectiveTotals.items[i];
          return {
            id: crypto.randomUUID(),
            invoiceId,
            position: i,
            description: it.description,
            quantityMilli: it.quantityMilli,
            unit: it.unit,
            unitPriceMinor: it.unitPriceMinor,
            priceType: it.priceType,
            catalogItemId: it.catalogItemId ?? null,
            vatRate: calc.effectiveVatRate,
            taxCategory: calc.taxCategory,
            pdpCode: it.pdpCode,
            vatClassification: itemClassifications[i],
            subtotalMinor: calc.subtotalMinor,
            vatMinor: calc.vatMinor,
            totalMinor: calc.totalMinor,
          };
        }),
      );

      if (effectiveDeductions.length > 0) {
        await tx.insert(invoiceAdvanceDeductions).values(
          effectiveDeductions.map((d) => {
            const resolvedCzk = resolveAdvanceDeductionCzk(
              d,
              currency,
              effectiveFx.rateNumeric,
              effectiveFx.amount,
            );
            return {
              id: crypto.randomUUID(),
              companyId: company.id,
              invoiceId,
              sourceProformaId: d.sourceProformaId ?? null,
              sourceTaxDocumentId: d.sourceTaxDocumentId ?? null,
              sourceNumber: d.sourceNumber ?? "",
              taxRate: d.taxRate,
              targetTaxRate: d.targetTaxRate ?? null,
              baseMinor: d.baseMinor,
              vatMinor: d.vatMinor,
              totalMinor: d.totalMinor,
              // Jednotný resolver CZK shodný s výpočtem DPH i ISDOC exportem (§ 37a ZDPH)
              baseCzkMinor: resolvedCzk.baseCzkMinor,
              vatCzkMinor: resolvedCzk.vatCzkMinor,
              hasHistoricalCzk: Boolean(resolvedCzk.hasHistoricalCzk || currency === "CZK"),
              sourceDate: d.sourceDate ?? "",
              wasTaxed: d.wasTaxed,
              createdAt: now,
            };
          }),
        );
      }

      // Pokud je vyúčtovací faktura vystavena k zálohové faktuře, uzavřeme zálohu jako vyúčtovanou
      // a případné platby přijaté až po DUZP převedeme na úhradu konečné faktury.
      if (status === "issued" && docType === "invoice" && resolvedRelatedId) {
        await tx
          .update(invoices)
          .set({ quoteStatus: "converted", updatedAt: now })
          .where(
            and(
              eq(invoices.id, resolvedRelatedId),
              eq(invoices.companyId, company.id),
              eq(invoices.docType, "proforma"),
            ),
          );
        if (lockedParentProforma && postDuzpAllocs.length > 0) {
          await applyPostDuzpPaymentsToFinalInvoiceTx(tx, {
            proforma: lockedParentProforma,
            finalInvoiceId: invoiceId,
            finalTotalMinor: effectiveTotals.totalMinor,
            postDuzpAllocs,
            now,
          });
        }
      }

      // Automatický výdej / vratka ze skladu při vystavení faktury, prodejky nebo dobropisu
      // Řadíme deterministicky podle `catalogItemId ASC` (shodně se stornem -> brání AB-BA deadlocku).
      if (
        status === "issued" &&
        (docType === "invoice" || docType === "sales_receipt" || docType === "credit_note")
      ) {
        const isReturn = docType === "credit_note";
        const trackedItems = normalizedItems
          .filter((it) => {
            const cat = it.catalogItemId ? catalogById.get(it.catalogItemId) : undefined;
            return Boolean(cat && cat.trackStock);
          })
          .sort((a, b) => (a.catalogItemId ?? "").localeCompare(b.catalogItemId ?? ""));
        for (const it of trackedItems) {
          const cat = catalogById.get(it.catalogItemId!)!;
          const qty = Math.abs(it.quantityMilli);
          await tx.insert(stockMovements).values({
            id: crypto.randomUUID(),
            companyId: company.id,
            catalogItemId: cat.id,
            direction: isReturn ? "in" : "out",
            quantityMilli: qty,
            unitPriceMinor: Math.abs(it.unitPriceMinor),
            sourceDocType: docType,
            sourceDocId: invoiceId,
            note: isReturn ? `Vratka na sklad k dobropisu ${number}` : `Výdej k dokladu ${number}`,
            movedAt: input.issueDate,
            createdAt: now,
          });
          await tx
            .update(catalogItems)
            .set({
              stockQuantityMilli: isReturn
                ? sql`${catalogItems.stockQuantityMilli} + ${qty}`
                : sql`${catalogItems.stockQuantityMilli} - ${qty}`,
              updatedAt: now,
            })
            .where(and(eq(catalogItems.id, cat.id), eq(catalogItems.companyId, company.id)));
        }
      }

      if (status === "issued") {
        await recordDocumentAudit(tx, {
          companyId: company.id,
          documentId: invoiceId,
          action: "issued",
          actorUserId: input.actorUserId,
          actorLabel: input.actorLabel ?? "web",
          detail: {
            number,
            docType,
            vatRegime,
            currency,
            exchangeRate: effectiveFx.rate,
            totalMinor: effectiveTotals.totalMinor,
            totalCzkMinor: effectiveTotals.totalCzkMinor,
          },
          now,
        });
      }

      return {
        id: invoiceId,
        number,
        docType,
        status,
        spaydString,
        totalMinor: effectiveTotals.totalMinor,
        totalCzkMinor: effectiveTotals.totalCzkMinor,
        fx: effectiveFx,
      };
    });

    return {
      id: result.id,
      number: result.number,
      docType: result.docType,
      status: result.status,
      warnings: [
        ...(result.status === "draft" ? missingRateWarnings(currency, input.duzp, result.fx.rateNumeric) : []),
        ...warnings,
      ],
      totalMinor: result.totalMinor,
      totalCzkMinor: result.totalCzkMinor,
      vatRegime,
      exchangeRate: result.fx.rateNumeric,
      exchangeRateAmount: result.fx.amount,
      exchangeRateDate: result.fx.date,
      currency,
      spaydString: result.spaydString,
    };
  } catch (err) {
    if (err instanceof DocumentDomainError) throw err;
    if (err instanceof NumberingError) {
      throw new DocumentDomainError(err.message, err.status);
    }
    if (isUniqueViolation(err)) {
      throw new DocumentDomainError(
        "Doklad s tímto číslem už existuje. Zkuste to prosím znovu nebo zvolte jiné číslo.",
        409,
      );
    }
    throw err;
  }
}

/**
 * Storno vystaveného dokladu dle přísných českých účetních a daňových pravidel.
 * Zrušený doklad nelze tiše obnovit (tiché `restore -> issued` bylo odstraněno).
 */
export async function cancelIssuedDocument(params: {
  companyId: string;
  invoiceId: string;
  reason: string;
  actorUserId?: string | null;
  actorLabel?: string;
}): Promise<{ status: "cancelled" }> {
  const cleanReason = params.reason.trim();
  if (!cleanReason) {
    throw new DocumentDomainError("Zadejte důvod storna dokladu.", 400);
  }
  const now = new Date().toISOString();

  await db.transaction(async (tx) => {
    // Zamkneme všechny dotčené řádky faktur najednou v deterministickém pořadí podle ID
    // (pro `tax_document` i vyúčtovací `invoice` společně se zdrojovými zálohami),
    // čímž vyloučíme AB-BA deadlock proti exportu (`markExported`), importu i stornu platby.
    const [preTarget] = await tx
      .select({ docType: invoices.docType, relatedDocumentId: invoices.relatedDocumentId })
      .from(invoices)
      .where(and(eq(invoices.id, params.invoiceId), eq(invoices.companyId, params.companyId)))
      .limit(1);
    let inv: Invoice | null = null;
    if (preTarget?.docType === "tax_document" && preTarget.relatedDocumentId) {
      const lockIds = [...new Set([preTarget.relatedDocumentId, params.invoiceId])].sort();
      const lockedRows = await tx
        .select()
        .from(invoices)
        .where(and(eq(invoices.companyId, params.companyId), inArray(invoices.id, lockIds)))
        .orderBy(asc(invoices.id))
        .for("update");
      inv = lockedRows.find((r) => r.id === params.invoiceId) ?? null;
    } else if (preTarget?.docType === "invoice") {
      const preDedSources = await tx
        .select({ sourceProformaId: invoiceAdvanceDeductions.sourceProformaId })
        .from(invoiceAdvanceDeductions)
        .where(
          and(
            eq(invoiceAdvanceDeductions.companyId, params.companyId),
            eq(invoiceAdvanceDeductions.invoiceId, params.invoiceId),
          ),
        );
      const lockIds = [
        ...new Set([
          params.invoiceId,
          ...(preTarget.relatedDocumentId ? [preTarget.relatedDocumentId] : []),
          ...preDedSources.map((d) => d.sourceProformaId).filter((v): v is string => Boolean(v)),
        ]),
      ].sort();
      const lockedRows = await tx
        .select()
        .from(invoices)
        .where(and(eq(invoices.companyId, params.companyId), inArray(invoices.id, lockIds)))
        .orderBy(asc(invoices.id))
        .for("update");
      inv = lockedRows.find((r) => r.id === params.invoiceId) ?? null;
    } else {
      inv = (await lockInvoice(tx, params.companyId, params.invoiceId)) ?? null;
    }
    if (!inv) throw new DocumentDomainError("Doklad nenalezen.", 404);
    if (inv.status === "cancelled") {
      throw new DocumentDomainError("Doklad je již stornován.", 409);
    }
    if (inv.status !== "issued") {
      throw new DocumentDomainError(
        "Koncept nestornujte — jednoduše jej smažte.",
        409,
      );
    }
    // Kontrola alokovaných úhrad (u prodejky a daňového dokladu je paidMinor automatický bez alokace)
    const [allocRow] = await tx
      .select({ id: paymentAllocations.id })
      .from(paymentAllocations)
      .where(eq(paymentAllocations.invoiceId, inv.id))
      .limit(1);
    const isAutoPaidDoc = inv.docType === "sales_receipt" || inv.docType === "tax_document";
    if (allocRow || (!isAutoPaidDoc && inv.paidMinor !== 0)) {
      throw new DocumentDomainError(
        "Doklad s evidovanou úhradou nelze stornovat. Zrušte úhradu nebo vystavte opravný daňový doklad (dobropis).",
        409,
      );
    }

    // Kontrola aktivních vystavených navázaných dokladů (koncepty a stornované neblokují)
    const [linkedDoc] = await tx
      .select({ id: invoices.id, number: invoices.number })
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, params.companyId),
          eq(invoices.relatedDocumentId, inv.id),
          eq(invoices.status, "issued"),
        ),
      )
      .limit(1);
    if (linkedDoc) {
      throw new DocumentDomainError(
        `K dokladu existuje vystavený navázaný doklad č. ${linkedDoc.number} — nelze jej stornovat. Použijte opravný doklad.`,
        409,
      );
    }

    // U zálohové faktury ověříme i vyúčtování vedené pouze přes `invoice_advance_deductions`
    if (inv.docType === "proforma") {
      const settledByDeduction = await findIssuedSettlementForProforma(
        tx,
        params.companyId,
        inv.id,
      );
      if (settledByDeduction) {
        throw new DocumentDomainError(
          `Zálohová faktura je již vyúčtována vystavenou fakturou č. ${settledByDeduction.number} — nelze ji stornovat.`,
          409,
        );
      }
    }

    // U daňového dokladu k přijaté platbě nesmí existovat vyúčtovací faktura, která z něj čerpá odpočet
    if (inv.docType === "tax_document") {
      const [dedRef] = await tx
        .select({ invoiceId: invoiceAdvanceDeductions.invoiceId })
        .from(invoiceAdvanceDeductions)
        .innerJoin(invoices, eq(invoiceAdvanceDeductions.invoiceId, invoices.id))
        .where(
          and(
            eq(invoiceAdvanceDeductions.companyId, params.companyId),
            eq(invoiceAdvanceDeductions.sourceTaxDocumentId, inv.id),
            ne(invoices.status, "cancelled"),
          ),
        )
        .limit(1);
      if (dedRef) {
        throw new DocumentDomainError(
          "Daňový doklad k přijaté platbě je již uplatněn na vyúčtovací faktuře — nelze jej stornovat.",
          409,
        );
      }
    }

    const isNonTax = inv.docType === "quote" || inv.docType === "proforma";
    if (!isNonTax) {
      // Ověříme jak sentAt, tak trvalý záznam v email_logs a auditních událostech (odolné vůči clear_export_flag)
      const [sentMail, exportedAudit] = await Promise.all([
        tx
          .select({ id: emailLogs.id })
          .from(emailLogs)
          .where(
            and(
              eq(emailLogs.companyId, params.companyId),
              eq(emailLogs.documentId, inv.id),
              eq(emailLogs.status, "sent"),
            ),
          )
          .limit(1),
        tx
          .select({ id: documentAuditEvents.id })
          .from(documentAuditEvents)
          .where(
            and(
              eq(documentAuditEvents.companyId, params.companyId),
              eq(documentAuditEvents.documentId, inv.id),
              eq(documentAuditEvents.action, "exported"),
            ),
          )
          .limit(1),
      ]);
      if (inv.sentAt || sentMail.length > 0) {
        throw new DocumentDomainError(
          "Odeslaný doklad nelze stornovat — vystavte opravný daňový doklad (dobropis dle § 42 ZDPH).",
          409,
        );
      }
      if (inv.exportedAt || exportedAudit.length > 0) {
        throw new DocumentDomainError(
          "Doklad již byl exportován do účetnictví — nelze jej stornovat, vystavte opravný daňový doklad (dobropis).",
          409,
        );
      }
      const closedThrough = await getClosedThroughDuzp(tx, params.companyId);
      const supplierSnap = JSON.parse(inv.supplierSnapshotJson) as {
        vatPayer?: boolean;
        vatStatus?: string;
      };
      const customerSnap = JSON.parse(inv.customerSnapshotJson) as {
        country?: string;
        dic?: string;
      };
      const cancelVatStatus = normalizeCompanyVatStatus(
        supplierSnap.vatStatus,
        supplierSnap.vatPayer,
      );
      const cancelVatRegime: VatRegime =
        (inv.vatRegime as VatRegime) ||
        deriveRegimeFromLegacyVatMode(
          inv.vatMode,
          cancelVatStatus,
          customerSnap.country,
          customerSnap.dic,
        );
      const isTaxDoc = isVatTaxDocument(
        inv.docType as SalesDocType,
        cancelVatStatus,
        cancelVatRegime,
      );
      const lockDate = isTaxDoc ? inv.duzp : inv.issueDate;
      if (closedThrough && lockDate <= closedThrough) {
        throw new DocumentDomainError(
          `Období do ${closedThrough} je účetně uzavřeno (uzávěrka) — vystavte opravný daňový doklad.`,
          409,
        );
      }
    }

    await tx
      .update(invoices)
      .set({
        status: "cancelled",
        paidMinor: isAutoPaidDoc ? 0 : inv.paidMinor,
        paidAt: isAutoPaidDoc ? null : inv.paidAt,
        legacyPaidMinor: isAutoPaidDoc ? 0 : inv.legacyPaidMinor,
        legacyPaidAt: isAutoPaidDoc ? null : inv.legacyPaidAt,
        cancelledAt: now,
        cancelReason: cleanReason,
        updatedAt: now,
      })
      .where(and(eq(invoices.id, inv.id), eq(invoices.companyId, params.companyId)));

    // Při stornu vyúčtovací faktury vrátíme zdrojovou zálohovou fakturu (vázanou přes relatedDocumentId
    // i pouze přes řádky odpočtů) do stavu „open“, pokud k ní neexistuje jiná VYSTAVENÁ vyúčtovací faktura.
    if (inv.docType === "invoice") {
      const dedSources = await tx
        .select({ sourceProformaId: invoiceAdvanceDeductions.sourceProformaId })
        .from(invoiceAdvanceDeductions)
        .where(
          and(
            eq(invoiceAdvanceDeductions.companyId, params.companyId),
            eq(invoiceAdvanceDeductions.invoiceId, inv.id),
          ),
        );
      const sourceProformaIds = [
        ...new Set([
          ...(inv.relatedDocumentId ? [inv.relatedDocumentId] : []),
          ...dedSources.map((d) => d.sourceProformaId).filter((v): v is string => Boolean(v)),
        ]),
      ].sort();
      for (const pfId of sourceProformaIds) {
        const lockedPf = await lockInvoice(tx, params.companyId, pfId);
        if (!lockedPf || lockedPf.docType !== "proforma") continue;
        const otherIssuedSettlement = await findIssuedSettlementForProforma(
          tx,
          params.companyId,
          pfId,
        );
        if (!otherIssuedSettlement) {
          await tx
            .update(invoices)
            .set({ quoteStatus: "open", updatedAt: now })
            .where(
              and(
                eq(invoices.id, pfId),
                eq(invoices.companyId, params.companyId),
                eq(invoices.docType, "proforma"),
              ),
            );
        }
      }
    }

    // Vrácení skladových zásob u stornované faktury, prodejky nebo dobropisu
    if (
      inv.docType === "invoice" ||
      inv.docType === "sales_receipt" ||
      inv.docType === "credit_note"
    ) {
      const priorDirection = inv.docType === "credit_note" ? "in" : "out";
      const reverseDirection = inv.docType === "credit_note" ? "out" : "in";
      const priorMoves = await tx
        .select()
        .from(stockMovements)
        .where(
          and(
            eq(stockMovements.companyId, params.companyId),
            eq(stockMovements.sourceDocId, inv.id),
            eq(stockMovements.direction, priorDirection),
          ),
        )
        .orderBy(asc(stockMovements.catalogItemId), asc(stockMovements.id));
      for (const mv of priorMoves) {
        await tx.insert(stockMovements).values({
          id: crypto.randomUUID(),
          companyId: params.companyId,
          catalogItemId: mv.catalogItemId,
          direction: reverseDirection,
          quantityMilli: mv.quantityMilli,
          unitPriceMinor: mv.unitPriceMinor,
          sourceDocType: inv.docType,
          sourceDocId: inv.id,
          note:
            inv.docType === "credit_note"
              ? `Storno vratky z dobropisu ${inv.number}`
              : `Storno výdeje k dokladu ${inv.number}`,
          movedAt: todayIso(),
          createdAt: now,
        });
        await tx
          .update(catalogItems)
          .set({
            stockQuantityMilli:
              reverseDirection === "in"
                ? sql`${catalogItems.stockQuantityMilli} + ${mv.quantityMilli}`
                : sql`${catalogItems.stockQuantityMilli} - ${mv.quantityMilli}`,
            updatedAt: now,
          })
          .where(
            and(
              eq(catalogItems.id, mv.catalogItemId),
              eq(catalogItems.companyId, params.companyId),
            ),
          );
      }
    }

    await recordDocumentAudit(tx, {
      companyId: params.companyId,
      documentId: inv.id,
      action: "cancelled",
      actorUserId: params.actorUserId,
      actorLabel: params.actorLabel ?? "web",
      reason: cleanReason,
      detail: { number: inv.number, docType: inv.docType },
      now,
    });
  });

  return { status: "cancelled" };
}

export interface IssuedDeleteEligibility {
  canDelete: boolean;
  reason: string;
  willRollbackSequence: boolean;
}

/**
 * Rychlé čtecí vyhodnocení pro UI, zda lze vystavený doklad smazat jako omylem
 * vystavený (nepředaný zákazníkovi, neexportovaný, neuhrazený, bez návazností
 * a jako poslední číslo v číselné řadě). Finální ověření vždy probíhá atomicky
 * pod zámky uvnitř `deleteDocument`.
 */
export async function checkIssuedDocumentDeletable(
  companyId: string,
  inv: Invoice,
): Promise<IssuedDeleteEligibility> {
  if (inv.status !== "issued") {
    return {
      canDelete: inv.status === "draft",
      reason:
        inv.status === "cancelled"
          ? "Stornovaný doklad je součástí auditní historie a nelze jej smazat."
          : "",
      willRollbackSequence: false,
    };
  }

  const isAutoPaidDoc = inv.docType === "sales_receipt" || inv.docType === "tax_document";
  const [
    allocRow,
    matchedBank,
    linkedVoucher,
    linkedChild,
    sentMail,
    exportedAudit,
    closedThrough,
    seqCheck,
  ] = await Promise.all([
    db
      .select({ id: paymentAllocations.id })
      .from(paymentAllocations)
      .where(eq(paymentAllocations.invoiceId, inv.id))
      .limit(1),
    db
      .select({ id: bankTransactions.id })
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.companyId, companyId),
          eq(bankTransactions.matchedInvoiceId, inv.id),
        ),
      )
      .limit(1),
    db
      .select({ id: cashVouchers.id })
      .from(cashVouchers)
      .where(
        and(
          eq(cashVouchers.companyId, companyId),
          eq(cashVouchers.invoiceId, inv.id),
          ne(cashVouchers.status, "cancelled"),
        ),
      )
      .limit(1),
    db
      .select({ id: invoices.id, number: invoices.number })
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, companyId),
          eq(invoices.relatedDocumentId, inv.id),
          ne(invoices.status, "cancelled"),
        ),
      )
      .limit(1),
    db
      .select({ id: emailLogs.id })
      .from(emailLogs)
      .where(
        and(
          eq(emailLogs.companyId, companyId),
          eq(emailLogs.documentId, inv.id),
          eq(emailLogs.status, "sent"),
        ),
      )
      .limit(1),
    db
      .select({ id: documentAuditEvents.id })
      .from(documentAuditEvents)
      .where(
        and(
          eq(documentAuditEvents.companyId, companyId),
          eq(documentAuditEvents.documentId, inv.id),
          eq(documentAuditEvents.action, "exported"),
        ),
      )
      .limit(1),
    getClosedThroughDuzp(db, companyId),
    inspectAndRollbackDocumentNumber(db, {
      companyId,
      docType: inv.docType as SequenceDocType,
      issueDate: inv.issueDate,
      number: inv.number,
      sequenceId: inv.sequenceId,
      commitRollback: false,
    }),
  ]);

  if (allocRow.length > 0 || (!isAutoPaidDoc && inv.paidMinor !== 0) || matchedBank.length > 0) {
    return {
      canDelete: false,
      reason: "Doklad má evidovanou úhradu nebo spárovaný bankovní pohyb — nelze jej smazat.",
      willRollbackSequence: false,
    };
  }
  if (linkedVoucher.length > 0) {
    return {
      canDelete: false,
      reason: "K dokladu existuje navázaný pokladní doklad — nelze jej smazat.",
      willRollbackSequence: false,
    };
  }
  if (linkedChild.length > 0) {
    return {
      canDelete: false,
      reason: `K dokladu existuje navázaný doklad č. ${linkedChild[0].number} — nelze jej smazat.`,
      willRollbackSequence: false,
    };
  }
  if (inv.docType === "proforma") {
    const [dedRef] = await db
      .select({ number: invoices.number })
      .from(invoiceAdvanceDeductions)
      .innerJoin(invoices, eq(invoiceAdvanceDeductions.invoiceId, invoices.id))
      .where(
        and(
          eq(invoiceAdvanceDeductions.companyId, companyId),
          eq(invoiceAdvanceDeductions.sourceProformaId, inv.id),
          ne(invoices.status, "cancelled"),
        ),
      )
      .limit(1);
    if (dedRef) {
      return {
        canDelete: false,
        reason: `Zálohová faktura je navázána na vyúčtovací fakturu č. ${dedRef.number} — nelze ji smazat.`,
        willRollbackSequence: false,
      };
    }
  }
  if (inv.docType === "tax_document") {
    const [dedRef] = await db
      .select({ number: invoices.number })
      .from(invoiceAdvanceDeductions)
      .innerJoin(invoices, eq(invoiceAdvanceDeductions.invoiceId, invoices.id))
      .where(
        and(
          eq(invoiceAdvanceDeductions.companyId, companyId),
          eq(invoiceAdvanceDeductions.sourceTaxDocumentId, inv.id),
          ne(invoices.status, "cancelled"),
        ),
      )
      .limit(1);
    if (dedRef) {
      return {
        canDelete: false,
        reason: `Daňový doklad je již uplatněn na vyúčtovací faktuře č. ${dedRef.number} — nelze jej smazat.`,
        willRollbackSequence: false,
      };
    }
  }
  if (inv.sentAt || sentMail.length > 0) {
    return {
      canDelete: false,
      reason: "Doklad již byl odeslán zákazníkovi — nelze jej smazat. Vystavte dobropis (§ 42 ZDPH).",
      willRollbackSequence: false,
    };
  }
  if (inv.exportedAt || exportedAudit.length > 0) {
    return {
      canDelete: false,
      reason: "Doklad již byl exportován do účetnictví — nelze jej smazat. Vystavte dobropis.",
      willRollbackSequence: false,
    };
  }
  const supplierSnap = JSON.parse(inv.supplierSnapshotJson) as {
    vatPayer?: boolean;
    vatStatus?: string;
  };
  const customerSnap = JSON.parse(inv.customerSnapshotJson) as {
    country?: string;
    dic?: string;
  };
  const delVatStatus = normalizeCompanyVatStatus(supplierSnap.vatStatus, supplierSnap.vatPayer);
  const delVatRegime: VatRegime =
    (inv.vatRegime as VatRegime) ||
    deriveRegimeFromLegacyVatMode(inv.vatMode, delVatStatus, customerSnap.country, customerSnap.dic);
  const isTaxDoc = isVatTaxDocument(inv.docType as SalesDocType, delVatStatus, delVatRegime);
  const lockDate = isTaxDoc ? inv.duzp : inv.issueDate;
  if (closedThrough && lockDate <= closedThrough) {
    return {
      canDelete: false,
      reason: `Období do ${closedThrough} je účetně uzavřeno (uzávěrka) — doklad nelze smazat.`,
      willRollbackSequence: false,
    };
  }
  if (seqCheck.belongsToSequence && !seqCheck.isLatestInSequence) {
    return {
      canDelete: false,
      reason:
        "Smazat s vrácením číselné řady lze pouze poslední vystavený doklad v řadě (po něm již existuje novější doklad). Pro starší neodeslaný doklad použijte Storno.",
      willRollbackSequence: false,
    };
  }

  return {
    canDelete: true,
    reason: "",
    willRollbackSequence: seqCheck.belongsToSequence && seqCheck.isLatestInSequence,
  };
}

/**
 * Smaže koncept nebo omylem vystavený doklad (dosud nepředaný zákazníkovi, neexportovaný,
 * neuhrazený, bez navázaných dokladů a jako poslední číslo v číselné řadě) a atomicky:
 * - vrátí čítač číselné řady (`number_sequences.next_number`) o 1 zpět,
 * - vrátí skladové zásoby a odstraní skladové pohyby dokladu,
 * - obnoví stav zdrojové zálohy / nabídky zpět na `open`,
 * - zapíše auditní záznam `deleted`.
 */
export async function deleteDocument(params: {
  companyId: string;
  invoiceId: string;
  actorUserId?: string | null;
  actorLabel?: string;
  reason?: string;
}): Promise<{
  id: string;
  number: string;
  wasIssued: boolean;
  sequenceRolledBack: boolean;
  nextSequenceNumber: number | null;
}> {
  const now = new Date().toISOString();
  const cleanReason = params.reason?.trim() ?? "";

  return db.transaction(async (tx) => {
    // Jednotné deterministické pořadí zámků (vzestupně podle ID faktur -> číselná řada -> sklad)
    const [preTarget] = await tx
      .select({
        docType: invoices.docType,
        relatedDocumentId: invoices.relatedDocumentId,
      })
      .from(invoices)
      .where(and(eq(invoices.id, params.invoiceId), eq(invoices.companyId, params.companyId)))
      .limit(1);

    let inv: Invoice | null = null;
    if (preTarget?.docType === "invoice") {
      const preDedSources = await tx
        .select({ sourceProformaId: invoiceAdvanceDeductions.sourceProformaId })
        .from(invoiceAdvanceDeductions)
        .where(
          and(
            eq(invoiceAdvanceDeductions.companyId, params.companyId),
            eq(invoiceAdvanceDeductions.invoiceId, params.invoiceId),
          ),
        );
      const lockIds = [
        ...new Set([
          params.invoiceId,
          ...(preTarget.relatedDocumentId ? [preTarget.relatedDocumentId] : []),
          ...preDedSources.map((d) => d.sourceProformaId).filter((v): v is string => Boolean(v)),
        ]),
      ].sort();
      const lockedRows = await tx
        .select()
        .from(invoices)
        .where(and(eq(invoices.companyId, params.companyId), inArray(invoices.id, lockIds)))
        .orderBy(asc(invoices.id))
        .for("update");
      inv = lockedRows.find((r) => r.id === params.invoiceId) ?? null;
    } else if (preTarget?.relatedDocumentId) {
      const lockIds = [...new Set([preTarget.relatedDocumentId, params.invoiceId])].sort();
      const lockedRows = await tx
        .select()
        .from(invoices)
        .where(and(eq(invoices.companyId, params.companyId), inArray(invoices.id, lockIds)))
        .orderBy(asc(invoices.id))
        .for("update");
      inv = lockedRows.find((r) => r.id === params.invoiceId) ?? null;
    } else {
      inv = (await lockInvoice(tx, params.companyId, params.invoiceId)) ?? null;
    }

    if (!inv) {
      throw new DocumentDomainError("Doklad nenalezen.", 404);
    }

    if (inv.status === "draft") {
      await tx
        .delete(invoices)
        .where(
          and(
            eq(invoices.id, inv.id),
            eq(invoices.companyId, params.companyId),
            eq(invoices.status, "draft"),
          ),
        );
      return {
        id: inv.id,
        number: inv.number,
        wasIssued: false,
        sequenceRolledBack: false,
        nextSequenceNumber: null,
      };
    }

    if (inv.status === "cancelled") {
      throw new DocumentDomainError(
        "Stornovaný doklad je součástí auditní historie a nelze jej smazat.",
        409,
      );
    }

    const isAutoPaidDoc = inv.docType === "sales_receipt" || inv.docType === "tax_document";
    const [allocRow] = await tx
      .select({ id: paymentAllocations.id })
      .from(paymentAllocations)
      .where(eq(paymentAllocations.invoiceId, inv.id))
      .limit(1);
    const [matchedBank] = await tx
      .select({ id: bankTransactions.id })
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.companyId, params.companyId),
          eq(bankTransactions.matchedInvoiceId, inv.id),
        ),
      )
      .limit(1);
    if (allocRow || (!isAutoPaidDoc && inv.paidMinor !== 0) || matchedBank) {
      throw new DocumentDomainError(
        "Doklad má evidovanou úhradu nebo spárovaný bankovní pohyb — nelze jej smazat. Zrušte úhradu nebo vystavte dobropis.",
        409,
      );
    }

    const [linkedVoucher] = await tx
      .select({ id: cashVouchers.id })
      .from(cashVouchers)
      .where(
        and(
          eq(cashVouchers.companyId, params.companyId),
          eq(cashVouchers.invoiceId, inv.id),
          ne(cashVouchers.status, "cancelled"),
        ),
      )
      .limit(1);
    if (linkedVoucher) {
      throw new DocumentDomainError(
        "K dokladu existuje navázaný pokladní doklad — nelze jej smazat.",
        409,
      );
    }

    const [linkedChild] = await tx
      .select({ id: invoices.id, number: invoices.number })
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, params.companyId),
          eq(invoices.relatedDocumentId, inv.id),
          ne(invoices.status, "cancelled"),
        ),
      )
      .limit(1);
    if (linkedChild) {
      throw new DocumentDomainError(
        `K dokladu existuje navázaný doklad č. ${linkedChild.number} — nelze jej smazat.`,
        409,
      );
    }

    if (inv.docType === "proforma") {
      const [dedRef] = await tx
        .select({ number: invoices.number })
        .from(invoiceAdvanceDeductions)
        .innerJoin(invoices, eq(invoiceAdvanceDeductions.invoiceId, invoices.id))
        .where(
          and(
            eq(invoiceAdvanceDeductions.companyId, params.companyId),
            eq(invoiceAdvanceDeductions.sourceProformaId, inv.id),
            ne(invoices.status, "cancelled"),
          ),
        )
        .limit(1);
      if (dedRef) {
        throw new DocumentDomainError(
          `Zálohová faktura je navázána na vyúčtovací fakturu č. ${dedRef.number} — nelze ji smazat.`,
          409,
        );
      }
    }

    if (inv.docType === "tax_document") {
      const [dedRef] = await tx
        .select({ number: invoices.number })
        .from(invoiceAdvanceDeductions)
        .innerJoin(invoices, eq(invoiceAdvanceDeductions.invoiceId, invoices.id))
        .where(
          and(
            eq(invoiceAdvanceDeductions.companyId, params.companyId),
            eq(invoiceAdvanceDeductions.sourceTaxDocumentId, inv.id),
            ne(invoices.status, "cancelled"),
          ),
        )
        .limit(1);
      if (dedRef) {
        throw new DocumentDomainError(
          `Daňový doklad k přijaté platbě je již uplatněn na vyúčtovací faktuře č. ${dedRef.number} — nelze jej smazat.`,
          409,
        );
      }
    }

    const [sentMail, exportedAudit] = await Promise.all([
      tx
        .select({ id: emailLogs.id })
        .from(emailLogs)
        .where(
          and(
            eq(emailLogs.companyId, params.companyId),
            eq(emailLogs.documentId, inv.id),
            eq(emailLogs.status, "sent"),
          ),
        )
        .limit(1),
      tx
        .select({ id: documentAuditEvents.id })
        .from(documentAuditEvents)
        .where(
          and(
            eq(documentAuditEvents.companyId, params.companyId),
            eq(documentAuditEvents.documentId, inv.id),
            eq(documentAuditEvents.action, "exported"),
          ),
        )
        .limit(1),
    ]);
    if (inv.sentAt || sentMail.length > 0) {
      throw new DocumentDomainError(
        "Doklad již byl odeslán zákazníkovi — nelze jej smazat. Vystavte opravný daňový doklad (dobropis dle § 42 ZDPH).",
        409,
      );
    }
    if (inv.exportedAt || exportedAudit.length > 0) {
      throw new DocumentDomainError(
        "Doklad již byl exportován do účetnictví — nelze jej smazat. Vystavte opravný daňový doklad (dobropis).",
        409,
      );
    }

    const closedThrough = await getClosedThroughDuzp(tx, params.companyId);
    const supplierSnap = JSON.parse(inv.supplierSnapshotJson) as {
      vatPayer?: boolean;
      vatStatus?: string;
    };
    const customerSnap = JSON.parse(inv.customerSnapshotJson) as {
      country?: string;
      dic?: string;
    };
    const delVatStatus = normalizeCompanyVatStatus(supplierSnap.vatStatus, supplierSnap.vatPayer);
    const delVatRegime: VatRegime =
      (inv.vatRegime as VatRegime) ||
      deriveRegimeFromLegacyVatMode(inv.vatMode, delVatStatus, customerSnap.country, customerSnap.dic);
    const isTaxDoc = isVatTaxDocument(inv.docType as SalesDocType, delVatStatus, delVatRegime);
    const lockDate = isTaxDoc ? inv.duzp : inv.issueDate;
    if (closedThrough && lockDate <= closedThrough) {
      throw new DocumentDomainError(
        `Období do ${closedThrough} je účetně uzavřeno (uzávěrka) — doklad nelze smazat.`,
        409,
      );
    }

    // Zamkneme číselnou řadu (`FOR UPDATE`) a ověříme, že doklad je posledním číslem v řadě
    const rollback = await inspectAndRollbackDocumentNumber(tx, {
      companyId: params.companyId,
      docType: inv.docType as SequenceDocType,
      issueDate: inv.issueDate,
      number: inv.number,
      sequenceId: inv.sequenceId,
      commitRollback: true,
    });
    if (rollback.belongsToSequence && !rollback.isLatestInSequence) {
      throw new DocumentDomainError(
        "Smazat doklad s vrácením číselné řady lze pouze u posledního vystaveného dokladu v řadě (po něm již existuje novější doklad). Pro starší neodeslaný doklad použijte Storno.",
        409,
      );
    }

    // Před smazáním si načteme vazby na zdrojové zálohy / nabídku (cascade smaže `invoice_advance_deductions`)
    let sourceProformaIds: string[] = [];
    if (inv.docType === "invoice") {
      const dedSources = await tx
        .select({ sourceProformaId: invoiceAdvanceDeductions.sourceProformaId })
        .from(invoiceAdvanceDeductions)
        .where(
          and(
            eq(invoiceAdvanceDeductions.companyId, params.companyId),
            eq(invoiceAdvanceDeductions.invoiceId, inv.id),
          ),
        );
      sourceProformaIds = [
        ...new Set([
          ...(inv.relatedDocumentId ? [inv.relatedDocumentId] : []),
          ...dedSources.map((d) => d.sourceProformaId).filter((v): v is string => Boolean(v)),
        ]),
      ].sort();
    }

    // Vrácení skladových zásob a odstranění skladových pohybů smazaného dokladu
    if (
      inv.docType === "invoice" ||
      inv.docType === "sales_receipt" ||
      inv.docType === "credit_note"
    ) {
      const priorMoves = await tx
        .select()
        .from(stockMovements)
        .where(
          and(
            eq(stockMovements.companyId, params.companyId),
            eq(stockMovements.sourceDocId, inv.id),
          ),
        )
        .orderBy(asc(stockMovements.catalogItemId), asc(stockMovements.id));
      for (const mv of priorMoves) {
        await tx
          .update(catalogItems)
          .set({
            stockQuantityMilli:
              mv.direction === "out"
                ? sql`${catalogItems.stockQuantityMilli} + ${mv.quantityMilli}`
                : sql`${catalogItems.stockQuantityMilli} - ${mv.quantityMilli}`,
            updatedAt: now,
          })
          .where(
            and(
              eq(catalogItems.id, mv.catalogItemId),
              eq(catalogItems.companyId, params.companyId),
            ),
          );
      }
      if (priorMoves.length > 0) {
        await tx
          .delete(stockMovements)
          .where(
            and(
              eq(stockMovements.companyId, params.companyId),
              eq(stockMovements.sourceDocId, inv.id),
            ),
          );
      }
    }

    // Smazání samotného dokladu (kaskádově smaže položky, přílohy i řádky odpočtů záloh)
    await tx
      .delete(invoices)
      .where(
        and(
          eq(invoices.id, inv.id),
          eq(invoices.companyId, params.companyId),
          eq(invoices.status, "issued"),
        ),
      );

    // Obnovení stavu zdrojových záloh nebo nabídky zpět na `open`, pokud je neváže jiný aktivní doklad
    for (const srcId of sourceProformaIds) {
      const [srcDoc] = await tx
        .select({ id: invoices.id, docType: invoices.docType })
        .from(invoices)
        .where(and(eq(invoices.id, srcId), eq(invoices.companyId, params.companyId)))
        .limit(1);
      if (!srcDoc) continue;
      if (srcDoc.docType === "proforma") {
        const otherIssuedSettlement = await findIssuedSettlementForProforma(
          tx,
          params.companyId,
          srcDoc.id,
        );
        if (!otherIssuedSettlement) {
          await tx
            .update(invoices)
            .set({ quoteStatus: "open", updatedAt: now })
            .where(
              and(
                eq(invoices.id, srcDoc.id),
                eq(invoices.companyId, params.companyId),
                eq(invoices.docType, "proforma"),
              ),
            );
        }
      } else if (srcDoc.docType === "quote") {
        const [otherFromQuote] = await tx
          .select({ id: invoices.id })
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, params.companyId),
              eq(invoices.relatedDocumentId, srcDoc.id),
              ne(invoices.status, "cancelled"),
            ),
          )
          .limit(1);
        if (!otherFromQuote) {
          await tx
            .update(invoices)
            .set({ quoteStatus: "open", updatedAt: now })
            .where(
              and(
                eq(invoices.id, srcDoc.id),
                eq(invoices.companyId, params.companyId),
                eq(invoices.docType, "quote"),
              ),
            );
        }
      }
    }

    const sequenceRolledBack = rollback.belongsToSequence && rollback.isLatestInSequence;
    await recordDocumentAudit(tx, {
      companyId: params.companyId,
      documentId: inv.id,
      action: "deleted",
      actorUserId: params.actorUserId,
      actorLabel: params.actorLabel ?? "web",
      reason: cleanReason || "Smazání omylem vystaveného dokladu",
      detail: {
        number: inv.number,
        docType: inv.docType,
        sequenceId: rollback.sequenceId,
        sequenceRolledBack,
        rolledBackToNumber: sequenceRolledBack ? rollback.seriesNumber : null,
      },
      now,
    });

    return {
      id: inv.id,
      number: inv.number,
      wasIssued: true,
      sequenceRolledBack,
      nextSequenceNumber: sequenceRolledBack ? rollback.seriesNumber : null,
    };
  });
}

/**
 * Vytvoří KONCEPT opravného dokladu (dobropisu nebo vrubopisu dle § 42–45 ZDPH).
 * - Ověří způsobilost zdrojového dokladu (pouze vystavená faktura, prodejka nebo daňový doklad).
 * - Zachová původní měnu, daňový režim a kurz ČNB (§ 42 odst. 5 ZDPH).
 * - U dobropisu hlídá, aby součet dobropisů nepřekročil původní částku.
 * - Vrací ID konceptu, který uživatel může před vystavením upravit (částečný dobropis, důvod, DUZP opravy).
 */
export async function createCorrectiveDocumentDraft(params: {
  company: Company;
  sourceInvoiceId: string;
  docType: "credit_note" | "debit_note";
  reason?: string;
  correctionType?: "base_42" | "tax_43";
  actorUserId?: string | null;
  actorLabel?: string;
}): Promise<{ id: string; number: string; docType: "credit_note" | "debit_note" }> {
  const { company, sourceInvoiceId, docType } = params;
  const [src] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, sourceInvoiceId), eq(invoices.companyId, company.id)));
  if (!src) {
    throw new DocumentDomainError("Zdrojový doklad nenalezen.", 404);
  }
  if (src.status !== "issued") {
    throw new DocumentDomainError(
      "Opravný doklad lze vystavit pouze k vystavenému dokladu (nikoli ke konceptu nebo stornu).",
      409,
    );
  }
  if (
    src.docType !== "invoice" &&
    src.docType !== "sales_receipt" &&
    src.docType !== "tax_document"
  ) {
    throw new DocumentDomainError(
      "Opravný doklad lze vystavit pouze k vydané faktuře, prodejce nebo daňovému dokladu k platbě.",
      400,
    );
  }

  // Kontrola kumulativního stropu dobropisů (včetně plné hodnoty vyúčtovaných záloh a vrubopisů)
  if (docType === "credit_note") {
    const [existingCredits, existingDebits] = await Promise.all([
      db
        .select({ totalMinor: invoices.totalMinor, status: invoices.status })
        .from(invoices)
        .where(
          and(
            eq(invoices.companyId, company.id),
            eq(invoices.relatedDocumentId, src.id),
            eq(invoices.docType, "credit_note"),
          ),
        ),
      db
        .select({ totalMinor: invoices.totalMinor })
        .from(invoices)
        .where(
          and(
            eq(invoices.companyId, company.id),
            eq(invoices.relatedDocumentId, src.id),
            eq(invoices.docType, "debit_note"),
            eq(invoices.status, "issued"),
          ),
        ),
    ]);
    const origCap =
      computeOriginalGrossSupplyMinor(src) +
      existingDebits.reduce((acc, d) => acc + Math.max(0, d.totalMinor), 0);
    const alreadyCreditedAbs = existingCredits
      .filter((c) => c.status !== "cancelled")
      .reduce((acc, c) => acc + Math.abs(c.totalMinor), 0);
    if (alreadyCreditedAbs >= origCap && origCap > 0) {
      throw new DocumentDomainError(
        `Faktura č. ${src.number} je již v plné výši dobropisována.`,
        409,
      );
    }
  }

  const srcItems = await db
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, src.id))
    .orderBy(asc(invoiceItems.position));

  const today = todayIso();
  const dueDate = addDaysIso(today, company.defaultDueDays);
  const sign = docType === "credit_note" ? -1 : 1;
  const bank = JSON.parse(src.bankSnapshotJson) as BankSnapshotInput;
  const customer = JSON.parse(src.customerSnapshotJson) as CustomerSnapshotInput;

  const srcCur = (src.currency || "CZK").trim().toUpperCase();
  const srcHist = srcCur === "CZK" ? null : resolveTaxDocHistoricalRate(src, srcCur);
  const hasVerifiedSrcFx = srcCur === "CZK" || Boolean(srcHist?.historicalRate);

  const created = await createOrIssueDocument({
    company,
    actorUserId: params.actorUserId,
    actorLabel: params.actorLabel,
    action: "draft",
    docType,
    contactId: src.contactId,
    copiedFromDocument: true,
    saveContact: false,
    description:
      docType === "credit_note"
        ? `Dobropis k dokladu ${src.number}`
        : `Vrubopis k dokladu ${src.number}`,
    customer,
    issueDate: today,
    duzp: today,
    dueDate,
    paymentMethod: (src.paymentMethod as "bank_transfer" | "cash" | "card") || "bank_transfer",
    bankAccountSource: trustedBankAccountSource(src),
    bankAccountNumber: bank.accountNumber,
    bankIban: bank.iban,
    bankSwift: bank.swift,
    constantSymbol: src.constantSymbol,
    specificSymbol: src.specificSymbol,
    orderNumber: src.orderNumber,
    discountPercent: src.discountPercent,
    currency: srcCur,
    // § 42 odst. 7 ZDPH: opravný daňový doklad přebírá ověřený kurz z původního dokladu;
    // chybějící/placeholder kurz původního dokladu nikdy neoznačíme jako "inherited"!
    exchangeRate:
      srcCur === "CZK"
        ? "1"
        : srcHist?.historicalRate
          ? String(srcHist.historicalRate)
          : undefined,
    exchangeRateAmount:
      srcCur === "CZK"
        ? 1
        : srcHist?.historicalRate
          ? (srcHist.historicalRateAmount ?? 1)
          : undefined,
    exchangeRateDate: hasVerifiedSrcFx ? (src.exchangeRateDate ?? src.duzp) : null,
    exchangeRateSource:
      srcCur === "CZK" ? "czk" : srcHist?.historicalRate ? "inherited" : "cnb",
    exchangeRateMilli:
      srcCur === "CZK"
        ? 1000
        : srcHist?.historicalRate
          ? rateToMilli(srcHist.historicalRate, srcHist.historicalRateAmount ?? 1)
          : undefined,
    printLanguage: await followUpDocumentLanguage(company.id, src),
    priceType: src.priceType === "with_vat" ? "with_vat" : "without_vat",
    vatMode: src.vatMode as VatMode,
    vatRegime: (src.vatRegime as VatRegime) || undefined,
    pdpCode: src.pdpCode,
    roundToWhole: src.roundToWhole,
    showQr: docType === "debit_note",
    relatedDocumentId: src.id,
    originalDocumentNumber: src.number,
    originalDuzp: src.duzp,
    correctionReason: params.reason?.trim() || "",
    correctionType: params.correctionType ?? "base_42",
    noteBefore: "",
    noteAfter: src.noteAfter,
    items: srcItems.map((it) => ({
      description: it.description,
      quantityMilli: Math.abs(it.quantityMilli),
      unit: it.unit,
      unitPriceMinor: sign * Math.abs(it.unitPriceMinor),
      priceType: (it.priceType as PriceType) || "without_vat",
      catalogItemId: it.catalogItemId,
      vatRate: it.vatRate,
      taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
      pdpCode: it.pdpCode,
      vatClassification: carriedVatClassification(company, src, it),
    })),
  });

  return { id: created.id, number: created.number, docType };
}

/**
 * Vystaví zákonný Daňový doklad k přijaté platbě (§ 20a, § 28 odst. 4, § 29 ZDPH)
 * navázaný na konkrétní přijatou platbu zálohové faktury.
 * - Pouze pro plátce DPH.
 * - Částka = skutečně přijatá platba (podporuje částečné i vícenásobné úhrady).
 * - DUZP = datum přijetí platby (`payment.paidAt`), kurz ČNB ke dni přijetí platby.
 * - DPH spočítána shora (§ 37 ZDPH) poměrově dle sazeb na zálohové faktuře.
 * - Bez QR kódu a bez výzvy k úhradě.
 */
export async function issueAdvanceTaxDocument(params: {
  company: Company;
  proformaId: string;
  paymentId?: string;
  actorUserId?: string | null;
  actorLabel?: string;
}): Promise<{ id: string; number: string }> {
  const { company, proformaId } = params;
  const vatStatus = normalizeCompanyVatStatus(company.vatStatus, company.vatPayer);
  if (vatStatus !== "vat_payer") {
    throw new DocumentDomainError(
      "Daňový doklad k přijaté platbě smí vystavit pouze plátce DPH.",
      400,
    );
  }

  const [proforma] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, proformaId), eq(invoices.companyId, company.id)));
  if (!proforma) throw new DocumentDomainError("Zálohová faktura nenalezena.", 404);
  if (proforma.docType !== "proforma" || proforma.status !== "issued") {
    throw new DocumentDomainError(
      "Daňový doklad k přijaté platbě lze vystavit pouze k vystavené zálohové faktuře.",
      400,
    );
  }

  // § 20a / § 22 / § 64 / § 66 ZDPH: záloha na dodání zboží do EU, vývoz nebo službu mimo EU nezakládá povinnost přiznat DPH
  if (
    proforma.vatRegime === "eu_goods_exempt" ||
    proforma.vatRegime === "export_goods_exempt" ||
    proforma.vatRegime === "third_country_service" ||
    proforma.vatRegime === "non_vat"
  ) {
    throw new DocumentDomainError(
      "K záloze v režimu osvobozeného dodání zboží do EU (§ 64), vývozu (§ 66) nebo služby mimo EU nevzniká povinnost vystavit daňový doklad k přijaté platbě.",
      400,
    );
  }

  const allocs = await db
    .select({
      paymentId: payments.id,
      amountMinor: paymentAllocations.amountMinor,
      paidAt: payments.paidAt,
      method: payments.method,
      direction: payments.direction,
    })
    .from(paymentAllocations)
    .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
    .where(
      and(
        eq(paymentAllocations.invoiceId, proforma.id),
        eq(payments.companyId, company.id),
      ),
    )
    .orderBy(asc(payments.paidAt), asc(paymentAllocations.createdAt), asc(payments.id));

  if (allocs.some((a) => a.direction !== "in" && a.amountMinor !== 0)) {
    throw new DocumentDomainError(
      `Zálohová faktura ${proforma.number} obsahuje evidovanou vratku platby — před vystavením daňového dokladu k přijaté platbě nejprve vyrovnejte vratku.`,
      409,
    );
  }

  if (allocs.length === 0) {
    throw new DocumentDomainError(
      "K zálohové faktuře zatím nebyla zapsána žádná přijatá platba.",
      400,
    );
  }

  // Zjistit, pro které platby už existuje nestornovaný daňový doklad (včetně nenavázaných historických DD ze stejného dne)
  const existingTaxDocs = await db
    .select({
      id: invoices.id,
      sourcePaymentId: invoices.sourcePaymentId,
      number: invoices.number,
      duzp: invoices.duzp,
      totalMinor: invoices.totalMinor,
      roundingMinor: invoices.roundingMinor,
      vatBreakdownJson: invoices.vatBreakdownJson,
    })
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, company.id),
        eq(invoices.relatedDocumentId, proforma.id),
        eq(invoices.docType, "tax_document"),
        eq(invoices.status, "issued"),
      ),
    )
    .orderBy(asc(invoices.duzp), asc(invoices.createdAt));
  const tdIdsMissingSnap = existingTaxDocs
    .filter((td) => {
      const p = parseVatBreakdownSnapshot(td.vatBreakdownJson);
      return !p || p.vatBreakdown.length === 0;
    })
    .map((td) => td.id);
  const tdItemsByInv = new Map<string, Array<{ totalMinor: number }>>();
  if (tdIdsMissingSnap.length > 0) {
    const rows = await db
      .select({ invoiceId: invoiceItems.invoiceId, totalMinor: invoiceItems.totalMinor })
      .from(invoiceItems)
      .where(inArray(invoiceItems.invoiceId, tdIdsMissingSnap));
    for (const r of rows) {
      const list = tdItemsByInv.get(r.invoiceId) ?? [];
      list.push({ totalMinor: r.totalMinor });
      tdItemsByInv.set(r.invoiceId, list);
    }
  }
  const documentedPayments = new Set(
    existingTaxDocs.map((d) => d.sourcePaymentId).filter((v): v is string => Boolean(v)),
  );
  const allocSumForLegacy = allocs.reduce((s, a) => s + Math.max(0, a.amountMinor), 0);
  const pfLegacy = resolveLegacyPaidSnapshot(proforma, allocSumForLegacy);
  const slotsWithLegacy =
    pfLegacy.legacyMinor > 0 && pfLegacy.legacyPaidAt
      ? [
          ...allocs,
          {
            paymentId: `legacy:${proforma.id}`,
            amountMinor: pfLegacy.legacyMinor,
            paidAt: pfLegacy.legacyPaidAt,
          },
        ]
      : allocs;
  const rec = reconcileProformaTaxDocsToSlots(
    slotsWithLegacy,
    existingTaxDocs.map((td) => ({
      sourcePaymentId: td.sourcePaymentId,
      duzp: td.duzp,
      totalMinor: resolveTaxDocumentGrossMinor(td, tdItemsByInv.get(td.id)),
      number: td.number,
    })),
  );
  if (!rec.ok) {
    throw new DocumentDomainError(rec.error, 409);
  }
  const uncoveredByPayment = rec.uncoveredByPayment;
  const isCovered = (paymentId: string) =>
    documentedPayments.has(paymentId) || (uncoveredByPayment.get(paymentId) ?? 0) <= 0;

  const targetAlloc = params.paymentId
    ? allocs.find((a) => a.paymentId === params.paymentId)
    : allocs.find((a) => !isCovered(a.paymentId));

  if (!targetAlloc) {
    throw new DocumentDomainError(
      "Pro všechny přijaté platby této zálohové faktury již byl vystaven daňový doklad.",
      409,
    );
  }
  if (isCovered(targetAlloc.paymentId)) {
    throw new DocumentDomainError(
      "Pro tuto platbu již byl daňový doklad k přijaté platbě vystaven.",
      409,
    );
  }

  const proformaItems = await db
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, proforma.id))
    .orderBy(asc(invoiceItems.position));

  // Poměrové rozdělení přijaté platby podle hrubého podílu sazeb DPH na záloze
  // (a podle ručně zvoleného členění DPH, aby se odlišné řádky neslily).
  const grossByRate = new Map<
    string,
    { rate: number; gross: number; taxCategory: LineTaxCategory; pdpCode: string; vatClassification: string | null }
  >();
  let totalProformaGross = 0;
  for (const it of proformaItems) {
    const g = Math.max(0, it.totalMinor);
    totalProformaGross += g;
    const vatClassification = carriedVatClassification(company, proforma, it);
    const key = `${it.vatRate}|${vatClassification ?? ""}`;
    const prev = grossByRate.get(key) ?? {
      rate: it.vatRate,
      gross: 0,
      taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
      pdpCode: it.pdpCode,
      vatClassification,
    };
    prev.gross += g;
    grossByRate.set(key, prev);
  }

  const printLanguage = await followUpDocumentLanguage(company.id, proforma);
  const uncoveredMinor = uncoveredByPayment.get(targetAlloc.paymentId) ?? 0;
  const receivedGross = Math.min(targetAlloc.amountMinor, uncoveredMinor);
  if (receivedGross <= 0) {
    throw new DocumentDomainError(
      "Pro tuto platbu již byl daňový doklad k přijaté platbě vystaven.",
      409,
    );
  }
  const rateEntries = [...grossByRate.values()].sort((a, b) => b.rate - a.rate);
  const taxDocItems: DocumentItemInput[] = [];

  if (rateEntries.length === 0 || totalProformaGross <= 0) {
    taxDocItems.push({
      description: advancePaymentItemText(printLanguage, proforma.number),
      quantityMilli: 1000,
      unit: printLanguage === "en" ? "pcs" : "ks",
      unitPriceMinor: receivedGross,
      priceType: "with_vat",
      vatRate: company.defaultVatRate,
      taxCategory: "standard",
    });
  } else {
    const shares = allocateProportionally(receivedGross, rateEntries.map((entry) => entry.gross));
    rateEntries.forEach(({ rate, ...info }, idx) => {
      const share = shares[idx]!;
      if (share <= 0) return;
      taxDocItems.push({
        description: advancePaymentItemText(printLanguage, proforma.number, rate),
        quantityMilli: 1000,
        unit: printLanguage === "en" ? "pcs" : "ks",
        unitPriceMinor: share,
        priceType: "with_vat",
        vatRate: rate,
        taxCategory: info.taxCategory,
        pdpCode: info.pdpCode,
        vatClassification: info.vatClassification,
      });
    });
  }

  const today = todayIso();
  const normalizedPaidDay = (targetAlloc.paidAt ?? "").trim().slice(0, 10);
  if (!isRealIsoDate(normalizedPaidDay)) {
    throw new DocumentDomainError(
      "Přijatá platba nemá platné datum přijetí (DUZP) — doplňte datum platby před vystavením daňového dokladu (§ 20a ZDPH).",
      400,
    );
  }
  const paymentDate = normalizedPaidDay;
  const bank = JSON.parse(proforma.bankSnapshotJson) as BankSnapshotInput;
  const customer = JSON.parse(proforma.customerSnapshotJson) as CustomerSnapshotInput;

  const created = await createOrIssueDocument({
    company,
    actorUserId: params.actorUserId,
    actorLabel: params.actorLabel,
    action: "issue",
    docType: "tax_document",
    contactId: proforma.contactId,
    copiedFromDocument: true,
    saveContact: false,
    description: `Daňový doklad k přijaté platbě ze zálohy ${proforma.number}`,
    customer,
    issueDate: today,
    // § 20a odst. 2 ZDPH: DUZP = den přijetí úplaty!
    duzp: paymentDate,
    dueDate: paymentDate,
    paymentMethod: (targetAlloc.method as "bank_transfer" | "cash" | "card") || "bank_transfer",
    bankAccountSource: trustedBankAccountSource(proforma),
    bankAccountNumber: bank.accountNumber,
    bankIban: bank.iban,
    bankSwift: bank.swift,
    constantSymbol: proforma.constantSymbol,
    specificSymbol: proforma.specificSymbol,
    orderNumber: proforma.orderNumber,
    discountPercent: 0,
    currency: proforma.currency,
    // Kurz ČNB se načte čerstvý ke dni přijetí platby (`paymentDate`)
    exchangeRateSource: "cnb",
    printLanguage,
    priceType: "with_vat",
    vatMode: proforma.vatMode as VatMode,
    vatRegime: (proforma.vatRegime as VatRegime) || undefined,
    pdpCode: proforma.pdpCode,
    roundToWhole: false,
    showQr: false,
    relatedDocumentId: proforma.id,
    sourcePaymentId: targetAlloc.paymentId,
    noteBefore: advanceTaxDocumentNote(printLanguage, {
      amountMinor: receivedGross,
      currency: proforma.currency,
      paymentDate,
      proformaNumber: proforma.number,
    }),
    noteAfter: proforma.noteAfter,
    items: taxDocItems,
  });

  return { id: created.id, number: created.number };
}

/**
 * Převede cenovou nabídku nebo zálohovou fakturu na KONCEPT konečné (vyúčtovací) faktury.
 * - U nabídky: načte aktuální kurz ČNB ke dni DUZP a označí nabídku jako převedenou.
 * - U zálohové faktury: automaticky načte všechny vystavené daňové doklady k platbě (§ 37a ZDPH)
 *   i nezdaněné přijaté platby a vloží je do `invoice_advance_deductions`, aby DPH nebyla zdaněna dvakrát!
 */
export type ProformaSettlementPrefill =
  | {
      kind: "existing";
      settlementId: string;
      settlementNumber: string;
    }
  | {
      kind: "prefill";
      proformaId: string;
      proformaNumber: string;
      contactId: string;
      customer: CustomerSnapshotInput;
      paymentMethod: "bank_transfer" | "cash" | "card";
      bankAccountNumber: string;
      bankIban: string;
      bankSwift: string;
      constantSymbol: string;
      specificSymbol: string;
      orderNumber: string;
      discountPercent: number;
      currency: string;
      printLanguage: DocumentLanguage;
      priceType: PriceType;
      vatMode: VatMode;
      vatRegime: VatRegime;
      pdpCode: string;
      roundToWhole: boolean;
      proformaDeductionMinor: number;
      advanceDeductions: AdvanceDeductionInput[];
      noteBefore: string;
      noteAfter: string;
      prefillWarning?: string;
      items: Array<{
        description: string;
        quantityMilli: number;
        unit: string;
        unitPriceMinor: number;
        vatRate: number;
        taxCategory: LineTaxCategory;
        pdpCode: string;
        vatClassification: string | null;
        catalogItemId: string | null;
      }>;
    };

/**
 * Připraví read-only předvyplnění konečné vyúčtovací faktury ze zálohy — nic nezapisuje do DB.
 * Konečná faktura vznikne až ve chvíli, kdy uživatel klikne na „Vystavit fakturu“ (nebo „Uložit koncept“).
 */
export async function prepareProformaSettlementPrefill(
  company: Company,
  proformaId: string,
): Promise<ProformaSettlementPrefill | null> {
  const [src] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, proformaId), eq(invoices.companyId, company.id)))
    .limit(1);
  if (!src || src.docType !== "proforma" || src.status !== "issued") {
    return null;
  }

  const [existingSettlement] = await db
    .select({ id: invoices.id, number: invoices.number })
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, company.id),
        eq(invoices.relatedDocumentId, src.id),
        eq(invoices.docType, "invoice"),
        ne(invoices.status, "cancelled"),
      ),
    )
    .limit(1);
  if (existingSettlement) {
    return {
      kind: "existing",
      settlementId: existingSettlement.id,
      settlementNumber: existingSettlement.number,
    };
  }

  const srcItems = await db
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, src.id))
    .orderBy(asc(invoiceItems.position));

  let advanceDeductions: AdvanceDeductionInput[] = [];
  let prefillWarning: string | undefined;
  try {
    const split = await buildProformaAdvanceDeductionsTx(db, company.id, src);
    advanceDeductions = split.deductions;
  } catch (err) {
    if (err instanceof DocumentDomainError) {
      prefillWarning = err.message;
    } else {
      throw err;
    }
  }

  const totalDeducted = advanceDeductions.reduce((a, d) => a + Math.max(0, d.totalMinor), 0);
  const printLanguage = await followUpDocumentLanguage(company.id, src);
  // Větu o vyúčtování skládá `documentSettlementNote` do vlastního pole.
  const noteBefore = totalDeducted > 0 ? "" : src.noteBefore;

  const rawBank = JSON.parse(src.bankSnapshotJson) as BankSnapshotInput;
  const checkedBank =
    rawBank.accountNumber || rawBank.iban
      ? validateBankAccountInput({
          accountNumber: rawBank.accountNumber,
          iban: rawBank.iban,
          currency: src.currency,
        })
      : null;
  const bankAccountNumber =
    checkedBank && checkedBank.ok ? checkedBank.accountNumber : (rawBank.accountNumber ?? "");
  const bankIban = checkedBank && checkedBank.ok ? checkedBank.iban : (rawBank.iban ?? "");

  const customer = JSON.parse(src.customerSnapshotJson) as CustomerSnapshotInput;
  const vatStatus = normalizeCompanyVatStatus(company.vatStatus, company.vatPayer);
  const vatRegime: VatRegime =
    (src.vatRegime as VatRegime) ||
    deriveRegimeFromLegacyVatMode(src.vatMode as VatMode, vatStatus, customer.country, customer.dic);

  return {
    kind: "prefill",
    proformaId: src.id,
    proformaNumber: src.number,
    contactId: src.contactId ?? "",
    customer,
    paymentMethod: (src.paymentMethod as "bank_transfer" | "cash" | "card") || "bank_transfer",
    bankAccountNumber,
    bankIban,
    bankSwift: rawBank.swift ?? "",
    constantSymbol: src.constantSymbol || "0308",
    specificSymbol: src.specificSymbol ?? "",
    orderNumber: src.orderNumber ?? "",
    discountPercent: src.discountPercent,
    currency: src.currency || company.defaultCurrency || "CZK",
    printLanguage,
    priceType: (src.priceType as PriceType) || "without_vat",
    vatMode: (src.vatMode as VatMode) || (vatStatus === "vat_payer" ? "standard" : "non_vat"),
    vatRegime,
    pdpCode: src.pdpCode ?? "",
    roundToWhole: src.roundToWhole,
    proformaDeductionMinor: totalDeducted,
    advanceDeductions,
    noteBefore,
    noteAfter: src.noteAfter || company.defaultNoteAfter || "",
    prefillWarning,
    items: srcItems.map((it) => ({
      description: stripDepositPrefixFromItemDescription(it.description),
      quantityMilli: it.quantityMilli,
      unit: it.unit,
      unitPriceMinor: it.unitPriceMinor,
      vatRate: it.vatRate,
      taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
      pdpCode: it.pdpCode ?? "",
      vatClassification: carriedVatClassification(company, src, it),
      catalogItemId: it.catalogItemId ?? null,
    })),
  };
}

export async function convertToInvoiceDraft(params: {
  company: Company;
  sourceId: string;
  actorUserId?: string | null;
  actorLabel?: string;
}): Promise<{ id: string; number: string }> {
  const { company, sourceId } = params;
  const [src] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, sourceId), eq(invoices.companyId, company.id)));
  if (!src) throw new DocumentDomainError("Zdrojový doklad nenalezen.", 404);
  if (src.docType !== "quote" && src.docType !== "proforma") {
    throw new DocumentDomainError(
      "Na konečnou fakturu lze převést pouze cenovou nabídku nebo zálohovou fakturu.",
      400,
    );
  }
  if (src.status !== "issued") {
    throw new DocumentDomainError(
      "Převést na konečnou fakturu lze pouze vystavený (nestornovaný) doklad.",
      409,
    );
  }

  // Zamezit dvojímu vyúčtování téže zálohové faktury (dvojitému odpočtu stejných záloh § 37a)
  if (src.docType === "proforma") {
    const [existingSettlement] = await db
      .select({ id: invoices.id, number: invoices.number })
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, company.id),
          eq(invoices.relatedDocumentId, src.id),
          eq(invoices.docType, "invoice"),
          ne(invoices.status, "cancelled"),
        ),
      )
      .limit(1);
    if (existingSettlement) {
      throw new DocumentDomainError(
        `K této zálohové faktuře již existuje vyúčtovací faktura (${existingSettlement.number}). Upravte ji místo zakládání duplicitního vyúčtování.`,
        409,
      );
    }
  }

  const srcItems = await db
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, src.id))
    .orderBy(asc(invoiceItems.position));

  const advanceDeductions: AdvanceDeductionInput[] = [];
  if (src.docType === "proforma" && src.paidMinor > 0) {
    const linkedTaxDocs = await db
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, company.id),
          eq(invoices.relatedDocumentId, src.id),
          eq(invoices.docType, "tax_document"),
          eq(invoices.status, "issued"),
        ),
      );

    let taxedGrossSum = 0;
    for (const td of linkedTaxDocs) {
      const snap = parseVatBreakdownSnapshot(td.vatBreakdownJson);
      const tdHist = resolveTaxDocHistoricalRate(td, src.currency);
      const tdHasHistCzk =
        (src.currency || "CZK").trim().toUpperCase() === "CZK" || Boolean(tdHist.historicalRate);
      if (snap && snap.vatBreakdown.length > 0) {
        for (const b of snap.vatBreakdown) {
          if (b.totalMinor <= 0) continue;
          taxedGrossSum += b.totalMinor;
          advanceDeductions.push({
            sourceNumber: td.number,
            sourceProformaId: src.id,
            sourceTaxDocumentId: td.id,
            sourceDate: td.duzp,
            taxRate: b.rate,
            baseMinor: b.baseMinor,
            vatMinor: b.vatMinor,
            totalMinor: b.totalMinor,
            baseCzkMinor: tdHasHistCzk ? b.baseCzkMinor : undefined,
            vatCzkMinor: tdHasHistCzk ? b.vatCzkMinor : undefined,
            hasHistoricalCzk: tdHasHistCzk,
            ...tdHist,
            wasTaxed: true,
          });
        }
      } else {
        // Zpětná kompatibilita pro starší importované daňové doklady bez vatBreakdownJson
        const tdItems = await db
          .select()
          .from(invoiceItems)
          .where(eq(invoiceItems.invoiceId, td.id));
        const byRate = new Map<number, { base: number; vat: number; total: number }>();
        for (const it of tdItems) {
          const cur = byRate.get(it.vatRate) ?? { base: 0, vat: 0, total: 0 };
          cur.base += it.subtotalMinor;
          cur.vat += it.vatMinor;
          cur.total += it.totalMinor;
          byRate.set(it.vatRate, cur);
        }
        for (const [rate, sums] of byRate.entries()) {
          taxedGrossSum += sums.total;
          advanceDeductions.push({
            sourceNumber: td.number,
            sourceProformaId: src.id,
            sourceTaxDocumentId: td.id,
            sourceDate: td.duzp,
            taxRate: rate,
            baseMinor: sums.base,
            vatMinor: sums.vat,
            totalMinor: sums.total,
            ...tdHist,
            wasTaxed: true,
          });
        }
      }
    }

    // Případná dosud nezdaněná část přijaté zálohy (např. u neplátce DPH)
    const untaxedGross = Math.max(0, src.paidMinor - taxedGrossSum);
    if (untaxedGross > 0) {
      advanceDeductions.push({
        sourceNumber: src.number,
        sourceProformaId: src.id,
        sourceTaxDocumentId: null,
        sourceDate: src.paidAt ?? src.issueDate,
        taxRate: 0,
        baseMinor: untaxedGross,
        vatMinor: 0,
        totalMinor: untaxedGross,
        wasTaxed: false,
      });
    }
  }

  const today = todayIso();
  const dueDate = addDaysIso(today, company.defaultDueDays);
  const bank = JSON.parse(src.bankSnapshotJson) as BankSnapshotInput;
  const customer = JSON.parse(src.customerSnapshotJson) as CustomerSnapshotInput;

  const totalDeducted = advanceDeductions.reduce((a, d) => a + d.totalMinor, 0);
  const printLanguage = await followUpDocumentLanguage(company.id, src);
  // Větu o vyúčtování skládá `documentSettlementNote` do vlastního pole.
  const noteBefore = totalDeducted > 0 ? "" : src.noteBefore;

  const created = await createOrIssueDocument({
    company,
    actorUserId: params.actorUserId,
    actorLabel: params.actorLabel,
    action: "draft",
    docType: "invoice",
    contactId: src.contactId,
    copiedFromDocument: true,
    saveContact: false,
    description: src.description,
    customer,
    issueDate: today,
    duzp: today,
    dueDate,
    paymentMethod: (src.paymentMethod as "bank_transfer" | "cash" | "card") || "bank_transfer",
    bankAccountSource: trustedBankAccountSource(src),
    bankAccountNumber: bank.accountNumber,
    bankIban: bank.iban,
    bankSwift: bank.swift,
    constantSymbol: src.constantSymbol,
    specificSymbol: src.specificSymbol,
    orderNumber: src.orderNumber,
    discountPercent: src.discountPercent,
    currency: src.currency,
    // Aktuální kurz ČNB ke dni nového DUZP (nikoli zastaralý kurz nabídky/zálohy)
    exchangeRateSource: "cnb",
    printLanguage,
    priceType: src.priceType === "with_vat" ? "with_vat" : "without_vat",
    vatMode: src.vatMode as VatMode,
    vatRegime: (src.vatRegime as VatRegime) || undefined,
    pdpCode: src.pdpCode,
    roundToWhole: src.roundToWhole,
    showQr: true,
    relatedDocumentId: src.id,
    advanceDeductions,
    noteBefore,
    noteAfter: src.noteAfter,
    items: srcItems.map((it) => ({
      description: it.description,
      quantityMilli: it.quantityMilli,
      unit: it.unit,
      unitPriceMinor: it.unitPriceMinor,
      priceType: (it.priceType as PriceType) || "without_vat",
      catalogItemId: it.catalogItemId,
      vatRate: it.vatRate,
      taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
      pdpCode: it.pdpCode,
      vatClassification: carriedVatClassification(company, src, it),
    })),
  });

  if (src.docType === "quote") {
    await db
      .update(invoices)
      .set({ quoteStatus: "converted", updatedAt: new Date().toISOString() })
      .where(and(eq(invoices.id, src.id), eq(invoices.companyId, company.id)));
  }

  return { id: created.id, number: created.number };
}

/**
 * Pomocný typ pro aktualizaci konceptu (nebo jeho vystavení).
 */
interface DraftAuditState {
  number: string;
  sequenceId: string | null;
  contactId: string | null;
  customerSnapshotJson: string;
  issueDate: string;
  duzp: string;
  dueDate: string;
  paymentMethod: string;
  paymentChannel: string | null;
  subjectToEet: boolean | null;
  bank: BankSnapshotInput;
  bankAccountSource: string | null;
  variableSymbol: string;
  constantSymbol: string;
  specificSymbol: string;
  orderNumber: string;
  discountPercent: number;
  currency: string;
  exchangeRate: string;
  exchangeRateAmount: number;
  exchangeRateDate: string | null;
  exchangeRateSource: string;
  description: string;
  printLanguage: string;
  priceType: string;
  vatMode: string;
  vatRegime: string;
  pdpCode: string;
  roundToWhole: boolean;
  originalDocumentNumber: string;
  originalDuzp: string | null;
  correctionReason: string;
  correctionType: string;
  showQr: boolean;
  noteBefore: string;
  noteAfter: string;
  internalNote: string;
  vatTotalMinor: number;
  totalMinor: number;
  totalCzkMinor: number;
  items: DraftAuditItem[];
}

interface DraftAuditItem {
  id: string;
  description: string;
  quantityMilli: number;
  unit: string;
  unitPriceMinor: number;
  priceType: string;
  vatRate: number;
  taxCategory: string;
  pdpCode: string;
  vatClassification: string | null;
  catalogItemId: string | null;
}

/**
 * Rozdíl konceptu pro auditní stopu: seznam změněných polí a u platebních a daňových údajů (účet,
 * symboly, měna, kurz a jeho zdroj, režim DPH, typ ceny, zaokrouhlení, splatnost, částka) i původní
 * a nová hodnota. Texty a údaje odběratele se neukládají, jen fakt, že se změnily. U položek je
 * navíc seznam změněných polí (`items.changedFields`).
 */
export function diffDraftForAudit(
  before: Invoice,
  beforeItems: DraftAuditItem[],
  after: DraftAuditState,
): {
  changedFields: string[];
  changes: Record<string, { from: unknown; to: unknown }>;
  items?: { before: number; after: number; changedFields: string[] };
} {
  const changedFields: string[] = [];
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const track = (field: string, from: unknown, to: unknown, withValues: boolean) => {
    if (JSON.stringify(from ?? null) === JSON.stringify(to ?? null)) return;
    changedFields.push(field);
    if (withValues) changes[field] = { from: from ?? null, to: to ?? null };
  };
  const beforeBank = JSON.parse(before.bankSnapshotJson || "{}") as BankSnapshotInput;
  const bankView = (b: BankSnapshotInput) => ({
    accountNumber: (b.accountNumber ?? "").trim(),
    iban: (b.iban ?? "").replace(/\s+/g, "").toUpperCase(),
    swift: (b.swift ?? "").trim().toUpperCase(),
  });

  track("number", before.number, after.number, true);
  track("sequenceId", before.sequenceId, after.sequenceId, false);
  track("contactId", before.contactId, after.contactId, true);
  track("customer", before.customerSnapshotJson, after.customerSnapshotJson, false);
  track("issueDate", before.issueDate, after.issueDate, true);
  track("duzp", before.duzp, after.duzp, true);
  track("dueDate", before.dueDate, after.dueDate, true);
  track("paymentMethod", before.paymentMethod, after.paymentMethod, true);
  track("paymentChannel", before.paymentChannel, after.paymentChannel, true);
  track("subjectToEet", before.subjectToEet, after.subjectToEet, true);
  track("bankAccount", bankView(beforeBank), bankView(after.bank), true);
  track("bankAccountSource", before.bankAccountSource, after.bankAccountSource, true);
  track("variableSymbol", before.variableSymbol, after.variableSymbol, true);
  track("constantSymbol", before.constantSymbol, after.constantSymbol, true);
  track("specificSymbol", before.specificSymbol, after.specificSymbol, true);
  track("orderNumber", before.orderNumber, after.orderNumber, false);
  track("discountPercent", before.discountPercent, after.discountPercent, true);
  track("currency", before.currency, after.currency, true);
  track(
    "exchangeRate",
    { rate: before.exchangeRate, amount: before.exchangeRateAmount },
    { rate: after.exchangeRate, amount: after.exchangeRateAmount },
    true,
  );
  // U CZK kurz nemá datum (ukládá se DUZP), rozdíl by byl jen šum.
  if (before.currency !== "CZK" || after.currency !== "CZK") {
    track("exchangeRateDate", before.exchangeRateDate || null, after.exchangeRateDate || null, true);
  }
  track("exchangeRateSource", before.exchangeRateSource, after.exchangeRateSource, true);
  track("description", before.description, after.description, false);
  track("printLanguage", before.printLanguage, after.printLanguage, true);
  track("priceType", before.priceType, after.priceType, true);
  track("vatMode", before.vatMode, after.vatMode, true);
  track("vatRegime", before.vatRegime, after.vatRegime, true);
  track("pdpCode", before.pdpCode, after.pdpCode, true);
  track("roundToWhole", before.roundToWhole, after.roundToWhole, true);
  track("originalDocumentNumber", before.originalDocumentNumber, after.originalDocumentNumber, true);
  track("originalDuzp", before.originalDuzp || null, after.originalDuzp || null, true);
  track("correctionReason", before.correctionReason, after.correctionReason, false);
  track("correctionType", before.correctionType, after.correctionType, true);
  track("showQr", before.showQr, after.showQr, false);
  track("noteBefore", before.noteBefore, after.noteBefore, false);
  track("noteAfter", before.noteAfter, after.noteAfter, false);
  track("internalNote", before.internalNote, after.internalNote, false);
  const itemFields = [
    "description",
    "quantityMilli",
    "unit",
    "unitPriceMinor",
    "priceType",
    "vatRate",
    "taxCategory",
    "pdpCode",
    "vatClassification",
    "catalogItemId",
  ] as const satisfies ReadonlyArray<keyof DraftAuditItem>;
  const beforeById = new Map(beforeItems.map((it) => [it.id, it]));
  const changedItemFields = itemFields.filter((field) =>
    after.items.some((it) => {
      const prev = beforeById.get(it.id);
      return prev !== undefined && (prev[field] ?? null) !== (it[field] ?? null);
    }),
  );
  const itemsChanged =
    changedItemFields.length > 0 ||
    JSON.stringify(beforeItems.map((it) => it.id)) !== JSON.stringify(after.items.map((it) => it.id));
  if (itemsChanged) changedFields.push("items");
  track("vatTotalMinor", before.vatTotalMinor, after.vatTotalMinor, true);
  track("totalMinor", before.totalMinor, after.totalMinor, true);
  track("totalCzkMinor", before.totalCzkMinor, after.totalCzkMinor, true);
  return {
    changedFields,
    changes,
    ...(itemsChanged
      ? { items: { before: beforeItems.length, after: after.items.length, changedFields: changedItemFields } }
      : {}),
  };
}

export interface UpdateDraftInput {
  company: Company;
  existing: Invoice;
  /**
   * `updatedAt` revize, ze které volající vycházel (otevřený editor, get_invoice). Liší-li se od
   * uloženého dokladu pod zámkem, úprava i vystavení skončí 409 a nic se nezapíše.
   */
  expectedUpdatedAt?: string;
  actorUserId?: string | null;
  actorLabel?: string;
  /** ID API klíče (MCP), uloží se do auditní stopy úpravy konceptu. */
  actorApiKeyId?: string | null;
  action: "update" | "issue";
  /**
   * Potvrzení přepočtu při vystavení: celková částka (a DPH), kterou uživatel odsouhlasil. Porovnává
   * se s konečnými částkami dokladu pod zámkem; bez shody vystavení skončí 409 s aktuálními částkami.
   */
  confirmRecalculatedTotalMinor?: number;
  confirmRecalculatedVatTotalMinor?: number;
  /** Vazba na kontakt z adresáře (null = bez vazby); ověří se proti firmě a uloží se se snapshotem odběratele. */
  contactId?: string | null;
  /** Při vystavení založit nenavázaného odběratele do adresáře, pokud v něm jeho IČO ani DIČ není. */
  saveContact?: boolean;
  sequenceId?: string | null;
  number?: string;
  customer?: CustomerSnapshotInput;
  issueDate?: string;
  duzp?: string;
  dueDate?: string;
  paymentMethod?: "bank_transfer" | "cash" | "card";
  /** Prodejka: okolnost platby a příznak EET (null = výchozí podle způsobu, bez uvedení se nemění). */
  paymentChannel?: PaymentChannel | null;
  subjectToEet?: boolean | null;
  bankAccountId?: string | null;
  /** Původ volby účtu; bez uvedení zůstane uložený, při změně účtu platí `explicit`. */
  bankAccountSource?: StoredBankAccountSource | null;
  bankAccountNumber?: string;
  bankIban?: string;
  bankSwift?: string;
  variableSymbol?: string;
  /** Zadal VS uživatel (`explicit`), nebo se odvodí z čísla (`auto`)? Viz `isExplicitVariableSymbol`. */
  variableSymbolSource?: "explicit" | "auto";
  constantSymbol?: string;
  specificSymbol?: string;
  orderNumber?: string;
  discountPercent?: number;
  currency?: string;
  exchangeRate?: string | number | null;
  exchangeRateAmount?: number | null;
  exchangeRateDate?: string | null;
  exchangeRateSource?: string | null;
  exchangeRateMilli?: number | null;
  printLanguage?: DocumentLanguage;
  priceType?: PriceType;
  vatMode?: VatMode;
  vatRegime?: VatRegime;
  pdpCode?: string;
  roundToWhole?: boolean;
  showQr?: boolean;
  noteBefore?: string;
  noteAfter?: string;
  internalNote?: string;
  originalDocumentNumber?: string;
  originalDuzp?: string | null;
  correctionReason?: string;
  correctionType?: string;
  advanceDeductionTargets?: AdvanceDeductionTargetInput[];
  items?: DocumentItemInput[];
}

/** Kód chyby 409 (`details.code`): vystavení čeká na potvrzení přepočtených částek. */
export const AMOUNTS_CONFIRMATION_REQUIRED = "amounts_confirmation_required";

/** Odmítne vystavení (409), když se konečné částky liší od těch, které uživatel viděl a nepotvrdil je. */
function assertAmountsConfirmed(
  difference: AmountsDifference | null,
  p: {
    currency: string;
    reason: AmountsDifferenceReason;
    confirmedTotalMinor?: number;
    confirmedVatTotalMinor?: number;
  },
): void {
  if (!difference) return;
  const { totalMinor, vatTotalMinor } = difference.calculated;
  if (
    p.confirmedTotalMinor === totalMinor &&
    (p.confirmedVatTotalMinor === undefined || p.confirmedVatTotalMinor === vatTotalMinor)
  ) {
    return;
  }
  throw new DocumentDomainError(
    `${describeAmountsDifference(difference, p.currency, p.reason)} Vystavený doklad bude mít celkem ${formatCzk(totalMinor, { currency: p.currency })}, vystavení proto potvrďte.`,
    409,
    [],
    { code: AMOUNTS_CONFIRMATION_REQUIRED, amounts: difference, reason: p.reason },
  );
}

type DraftTotals = ReturnType<typeof calculateInvoiceTotals>;

/**
 * Uložené částky konceptu pro úpravu, která nemění jejich výpočet (`sameDraftCalculation`). Změní-li
 * se jen kurz, zůstanou částky v měně dokladu a přepočte se jejich hodnota v Kč (null = lze použít
 * přímo výpočet).
 */
function keepStoredDraftAmounts(p: {
  existing: Invoice;
  storedItems: Array<typeof invoiceItems.$inferSelect>;
  storedDeductions: AdvanceDeductionInput[];
  totals: DraftTotals;
  /** Výsledek výpočtu z uložených vstupů; pozná změnu daňové kategorie řádku. */
  storedCategories: LineTaxCategory[];
  currency: string;
  fx: ResolvedFx;
}): { totals: DraftTotals; vatBreakdownJson: string | null } | null {
  const { existing, storedItems, totals, fx } = p;
  const kept: DraftTotals = {
    ...totals,
    items: totals.items.map((calc, i) => ({
      ...calc,
      effectiveVatRate: storedItems[i]!.vatRate,
      taxCategory:
        calc.taxCategory === p.storedCategories[i]
          ? (storedItems[i]!.taxCategory as LineTaxCategory) || calc.taxCategory
          : calc.taxCategory,
      subtotalMinor: storedItems[i]!.subtotalMinor,
      vatMinor: storedItems[i]!.vatMinor,
      totalMinor: storedItems[i]!.totalMinor,
    })),
    subtotalMinor: existing.subtotalMinor,
    taxableVatTotalMinor: existing.vatTotalMinor,
    proformaDeductionMinor: existing.proformaDeductionMinor,
    roundingMinor: existing.roundingMinor,
    totalMinor: existing.totalMinor,
    subtotalCzkMinor: existing.subtotalCzkMinor,
    vatTotalCzkMinor: existing.vatTotalCzkMinor,
    totalCzkMinor: existing.totalCzkMinor,
  };
  const sameRate =
    p.currency === "CZK" ||
    (Number(String(existing.exchangeRate ?? "").replace(",", ".")) === fx.rateNumeric &&
      (existing.exchangeRateAmount || 1) === (fx.amount || 1));
  if (sameRate) return { totals: kept, vatBreakdownJson: existing.vatBreakdownJson };

  // Jiný kurz: přesný rozpis z výpočtu, pokud odpovídá uloženým částkám; jinak přepočet uložených.
  if (!amountsDifference(existing, totals) || p.storedDeductions.length > 0) return null;
  const toCzk = (minor: number) => convertMinorToCzk(minor, p.currency, fx.rateNumeric, fx.amount);
  return {
    totals: {
      ...kept,
      subtotalCzkMinor: toCzk(existing.subtotalMinor),
      vatTotalCzkMinor: toCzk(existing.vatTotalMinor),
      totalCzkMinor: toCzk(existing.totalMinor),
    },
    vatBreakdownJson: null,
  };
}

export async function updateOrIssueDraft(input: UpdateDraftInput): Promise<{
  id: string;
  number: string;
  status: "draft" | "issued";
  warnings: string[];
}> {
  const { company, existing } = input;
  if (existing.status !== "draft") {
    throw new DocumentDomainError(
      "Vystavený ani stornovaný doklad nelze upravovat. Pro opravu vystavte opravný daňový doklad (dobropis / vrubopis).",
      409,
    );
  }

  const staleRevision = () =>
    new DocumentDomainError(
      "Doklad se mezitím změnil (v jiném okně nebo přes MCP). Načtěte jej prosím znovu a úpravu zopakujte.",
      409,
    );
  const expectedUpdatedAt = input.expectedUpdatedAt ?? existing.updatedAt;
  if (expectedUpdatedAt !== existing.updatedAt) throw staleRevision();

  // Revize musí růst i při dvou úpravách v téže milisekundě, jinak by konflikt nešel poznat.
  const previousMs = Date.parse(existing.updatedAt);
  const now = new Date(
    Number.isFinite(previousMs) ? Math.max(Date.now(), previousMs + 1) : Date.now(),
  ).toISOString();
  const docType = existing.docType as SalesDocType;
  const currency = (input.currency ?? existing.currency).trim().toUpperCase();
  if (currency !== existing.currency.trim().toUpperCase() && !isSupportedCurrency(currency)) {
    throw new DocumentDomainError(unsupportedCurrencyMessage(currency), 400);
  }
  const nextIssueDate = input.issueDate ?? existing.issueDate;
  const nextDuzp = input.duzp ?? existing.duzp;
  const nextDueDate = input.dueDate ?? existing.dueDate;
  const nextPaymentMethod = (input.paymentMethod ?? existing.paymentMethod) as
    | "bank_transfer"
    | "cash"
    | "card";
  const nextDiscount = input.discountPercent ?? existing.discountPercent;
  const nextShowQr = input.showQr ?? existing.showQr;
  const nextPrintLang = input.printLanguage ?? asDocumentLanguage(existing.printLanguage) ?? "cs";

  const currentBank = JSON.parse(existing.bankSnapshotJson) as BankSnapshotInput;
  let nextBank: BankSnapshotInput = currentBank;
  if (input.bankAccountId) {
    const [savedAcc] = await db
      .select()
      .from(bankAccounts)
      .where(and(eq(bankAccounts.id, input.bankAccountId), eq(bankAccounts.companyId, company.id)));
    if (!savedAcc) {
      throw new DocumentDomainError("Vybraný bankovní účet nepatří do aktivní firmy.", 400);
    }
    const cleanAccNo = (savedAcc.accountNumber ?? "").trim();
    const cleanCode = (savedAcc.bankCode ?? "").replace(/\D/g, "");
    const formattedAccNo =
      cleanAccNo &&
      !cleanAccNo.includes("/") &&
      !/^[A-Z]{2}\d{2}/i.test(cleanAccNo.replace(/\s+/g, "")) &&
      /^\d{4}$/.test(cleanCode)
        ? `${cleanAccNo}/${cleanCode}`
        : cleanAccNo;
    nextBank = {
      label: savedAcc.label,
      accountNumber: formattedAccNo,
      iban: savedAcc.iban || czechAccountToIban(formattedAccNo, savedAcc.bankCode),
      swift: savedAcc.swift,
    };
  } else if (
    input.bankAccountNumber !== undefined ||
    input.bankIban !== undefined ||
    input.bankSwift !== undefined
  ) {
    nextBank = {
      ...currentBank,
      accountNumber:
        input.bankAccountNumber !== undefined
          ? input.bankAccountNumber.trim()
          : currentBank.accountNumber,
      iban:
        input.bankIban !== undefined
          ? input.bankIban.trim()
          : input.bankAccountNumber !== undefined
            ? ""
            : currentBank.iban,
      swift: input.bankSwift !== undefined ? input.bankSwift.trim() : currentBank.swift,
    };
  }
  if (
    !input.bankAccountId &&
    ((nextBank.accountNumber ?? "").trim() || (nextBank.iban ?? "").trim()) &&
    (input.action === "issue" ||
      input.bankAccountNumber !== undefined ||
      input.bankIban !== undefined)
  ) {
    const bankCheck = validateBankAccountInput({
      accountNumber: nextBank.accountNumber ?? "",
      iban: nextBank.iban ?? "",
    });
    if (!bankCheck.ok) {
      throw new DocumentDomainError(bankCheck.error, 400);
    }
    nextBank = {
      ...nextBank,
      accountNumber: bankCheck.accountNumber,
      iban: bankCheck.iban,
    };
  }

  // Změna účtu bez uvedeného původu (starší klient, přímé volání API) je ruční volba.
  const bankAccountChanged = bankSnapshotRef(nextBank) !== bankSnapshotRef(currentBank);
  const nextBankAccountSource: StoredBankAccountSource | null = isStoredBankAccountSource(input.bankAccountSource)
    ? input.bankAccountSource
    : bankAccountChanged
      ? "explicit"
      : trustedBankAccountSource(existing);

  const existingCustomer = JSON.parse(existing.customerSnapshotJson) as CustomerSnapshotInput;

  // Vazba na kontakt se ukládá spolu se snapshotem odběratele (jedna aktualizace řádku). Nový
  // kontakt bez údajů odběratele znamená převzít jeho údaje; zadané údaje mu nesmí odporovat.
  let nextContactId = existing.contactId;
  let contactSnapshot: CustomerSnapshotInput | null = null;
  if (input.contactId !== undefined) {
    const requested = (input.contactId ?? "").trim();
    if (!requested) {
      nextContactId = null;
    } else {
      const [contactRow] = await db
        .select()
        .from(contacts)
        .where(and(eq(contacts.id, requested), eq(contacts.companyId, company.id)));
      if (!contactRow) {
        throw new DocumentDomainError("Vybraný kontakt nepatří do aktivní firmy.", 400);
      }
      nextContactId = contactRow.id;
      if (nextContactId !== existing.contactId && !input.customer) {
        contactSnapshot = {
          name: contactRow.name,
          ico: contactRow.ico,
          dic: contactRow.dic,
          vatPayer: contactRow.vatPayer,
          street: contactRow.street,
          city: contactRow.city,
          zip: contactRow.zip,
          country: contactRow.country || "Česká republika",
          email: contactRow.email,
        };
      }
    }
  }

  const nextCustomer = input.customer
    ? {
        name: input.customer.name.trim(),
        ico: (input.customer.ico ?? "").trim(),
        dic: (input.customer.dic ?? "").trim(),
        vatPayer: Boolean(input.customer.vatPayer),
        street: (input.customer.street ?? "").trim(),
        city: (input.customer.city ?? "").trim(),
        zip: (input.customer.zip ?? "").trim(),
        country: (input.customer.country ?? "Česká republika").trim() || "Česká republika",
        email: (input.customer.email ?? "").trim(),
      }
    : (contactSnapshot ?? existingCustomer);

  // Kontroluje se jen změna: koncept, jehož kontakt se v adresáři upravil později, jde dál ukládat.
  if (
    (nextContactId && nextContactId !== existing.contactId) ||
    !samePartyIdentity(nextCustomer, existingCustomer)
  ) {
    const directory = await loadContactDirectory(company.id);
    const match = resolveContact(directory, nextCustomer, nextContactId);
    if (match.kind === "conflict" && (nextContactId || identifiersConflict(nextCustomer, directory))) {
      throw new DocumentDomainError(
        `${match.message} Vyberte správný kontakt, nebo vazbu na kontakt zrušte (contactId: null).`,
        400,
      );
    }
  }

  // Nový odběratel se do adresáře zakládá až při vystavení (viz createOrIssueDocument). Doklad uložený
  // bez vazby na kontakt, který v adresáři už je, bez ní zůstane.
  const createsContact =
    input.action === "issue" &&
    Boolean(input.saveContact) &&
    !nextContactId &&
    Boolean(nextCustomer.name) &&
    resolveContact(await loadContactDirectory(company.id), nextCustomer).kind === "none";

  const { vatStatus, vatRegime, vatMode } = resolveEffectiveRegime(
    company,
    input.vatRegime ?? ((existing.vatRegime as VatRegime) || undefined),
    input.vatMode ?? (existing.vatMode as VatMode),
    nextCustomer.country,
    nextCustomer.dic,
  );
  const nextPdpCode = input.pdpCode ?? existing.pdpCode;

  const storedItems = await db
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, existing.id))
    .orderBy(asc(invoiceItems.position));

  const headerPriceType: PriceType =
    (input.priceType ?? existing.priceType) === "with_vat" ? "with_vat" : "without_vat";
  const headerPriceTypeChanged =
    !input.items && input.priceType !== undefined && input.priceType !== existing.priceType;

  const rawItems: DocumentItemInput[] = input.items
    ? input.items
    : storedItems.map((it) => ({
        id: it.id,
        description: it.description,
        quantityMilli: it.quantityMilli,
        unit: it.unit,
        unitPriceMinor: it.unitPriceMinor,
        priceType:
          !headerPriceTypeChanged && (it.priceType === "with_vat" || it.priceType === "without_vat")
            ? it.priceType
            : headerPriceType,
        catalogItemId: it.catalogItemId,
        vatRate: it.vatRate,
        taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
        pdpCode: it.pdpCode,
        vatClassification: it.vatClassification,
      }));
  const storedClassifications = new Map(storedItems.map((it) => [it.id, it.vatClassification]));

  const normalizedItems = rawItems.map((it) => {
    const taxCategory = it.taxCategory ?? defaultLineTaxCategoryForRegime(vatRegime, it.vatRate);
    return {
      ...it,
      taxCategory,
      vatClassification:
        it.vatClassification !== undefined ? it.vatClassification : it.id ? (storedClassifications.get(it.id) ?? null) : null,
      pdpCode: it.pdpCode ?? (taxCategory === "domestic_rc_92a" ? nextPdpCode : ""),
      priceType: it.priceType ?? headerPriceType,
    };
  });

  // Nezměněný řádek (např. záporná sleva z importu) úpravu jiných polí neblokuje. Poznává se jen podle
  // ID skutečně uložené položky a každá platí jednou: jinak by šlo výjimkou přidat další záporné řádky.
  const itemRefs = normalizedItems.map((it) => it.id).filter((id): id is string => Boolean(id));
  const repeatedItemId = itemRefs.find((id, i) => itemRefs.indexOf(id) !== i);
  if (repeatedItemId) {
    throw new DocumentDomainError(`Položka s id ${repeatedItemId} je v požadavku vícekrát.`, 400);
  }
  const storedItemById = new Map(storedItems.map((it) => [it.id, it]));
  assertItemSigns(docType, normalizedItems, (i) => {
    const it = normalizedItems[i]!;
    const prev = it.id ? storedItemById.get(it.id) : undefined;
    return prev?.quantityMilli === it.quantityMilli && prev.unitPriceMinor === it.unitPriceMinor;
  });

  // Načtení existujících odpočtů záloh (pokud jde o vyúčtovací koncept) včetně historického kurzu DD
  const storedDeductions = await db
    .select()
    .from(invoiceAdvanceDeductions)
    .where(
      and(
        eq(invoiceAdvanceDeductions.invoiceId, existing.id),
        eq(invoiceAdvanceDeductions.companyId, company.id),
      ),
    );
  if (currency !== existing.currency.trim().toUpperCase()) {
    // Doklad navázaný na zálohu nebo opravovaný doklad musí zůstat v jeho měně (nabídka neváže).
    const [relatedDoc] = existing.relatedDocumentId
      ? await db
          .select({ docType: invoices.docType })
          .from(invoices)
          .where(and(eq(invoices.id, existing.relatedDocumentId), eq(invoices.companyId, company.id)))
      : [];
    if (
      storedDeductions.length > 0 ||
      existing.proformaDeductionMinor > 0 ||
      (relatedDoc && relatedDoc.docType !== "quote")
    ) {
      throw new DocumentDomainError(
        `Doklad ${existing.number} je navázaný na zálohu nebo původní doklad a musí zůstat v měně ${existing.currency.trim().toUpperCase()}.`,
        400,
      );
    }
  }
  const storedDedTdIds = [
    ...new Set(
      storedDeductions.map((d) => d.sourceTaxDocumentId).filter((v): v is string => Boolean(v)),
    ),
  ];
  const storedDedTdRows =
    storedDedTdIds.length > 0
      ? await db
          .select({
            id: invoices.id,
            exchangeRate: invoices.exchangeRate,
            exchangeRateAmount: invoices.exchangeRateAmount,
            exchangeRateMilli: invoices.exchangeRateMilli,
            exchangeRateSource: invoices.exchangeRateSource,
          })
          .from(invoices)
          .where(and(eq(invoices.companyId, company.id), inArray(invoices.id, storedDedTdIds)))
      : [];
  const storedDedTdById = new Map(storedDedTdRows.map((r) => [r.id, r]));
  const rawStoredDeductions: AdvanceDeductionInput[] = storedDeductions.map((d) => {
    const td = d.sourceTaxDocumentId ? storedDedTdById.get(d.sourceTaxDocumentId) : undefined;
    const hist = resolveTaxDocHistoricalRate(td, currency);
    return {
      sourceNumber: d.sourceNumber,
      sourceProformaId: d.sourceProformaId,
      sourceTaxDocumentId: d.sourceTaxDocumentId,
      sourceDate: d.sourceDate || undefined,
      taxRate: d.taxRate,
      targetTaxRate: d.targetTaxRate ?? undefined,
      baseMinor: d.baseMinor,
      vatMinor: d.vatMinor,
      totalMinor: d.totalMinor,
      baseCzkMinor: d.baseCzkMinor,
      vatCzkMinor: d.vatCzkMinor,
      hasHistoricalCzk: d.hasHistoricalCzk,
      ...hist,
      wasTaxed: d.wasTaxed,
    };
  });
  const advanceDeductions: AdvanceDeductionInput[] = applyAdvanceDeductionTargetOverrides(
    rawStoredDeductions,
    input.advanceDeductionTargets,
  );

  const effectiveRound =
    currency === "CZK" && docType !== "tax_document"
      ? nextPaymentMethod === "cash"
        ? true
        : (input.roundToWhole ?? existing.roundToWhole)
      : false;

  const isTax = isVatTaxDocument(docType, vatStatus, vatRegime);
  const effectiveSource = input.exchangeRateSource ?? existing.exchangeRateSource;
  const duzpOrCurrencyChanged =
    nextDuzp !== existing.duzp || currency !== existing.currency.trim().toUpperCase();
  const isLinkedCorrective =
    (docType === "credit_note" || docType === "debit_note") &&
    Boolean(
      existing.relatedDocumentId ||
        (input.originalDocumentNumber !== undefined
          ? input.originalDocumentNumber.trim()
          : existing.originalDocumentNumber),
    );
  // Úprava konceptu bez změny měny, DUZP a kurzu (např. jen poznámka) ponechá uložený kurz:
  // nenačítá ČNB znovu (u importovaného konceptu by jinak zmizel jeho kurz, při výpadku ČNB by
  // spadl na nulu). Při vystavení se kurz ověřuje jako dosud.
  // Uložené 1:1 u cizí měny (historický placeholder, typicky z importu) kurzem není: použije se
  // přesnější exchangeRateMilli, jinak se kurz načte z ČNB.
  const storedRateNumeric = Number(String(existing.exchangeRate ?? "").replace(",", "."));
  const storedFx = resolveTaxDocHistoricalRate(existing, currency);
  const sameNumber = (a: unknown, b: number) =>
    a === undefined || a === null || (String(a).trim() !== "" && Number(String(a).replace(",", ".")) === b);
  const fxInputsMatchStored =
    sameNumber(input.exchangeRate, storedRateNumeric) &&
    (input.exchangeRateAmount === undefined ||
      input.exchangeRateAmount === null ||
      input.exchangeRateAmount === existing.exchangeRateAmount) &&
    (input.exchangeRateMilli === undefined ||
      input.exchangeRateMilli === null ||
      input.exchangeRateMilli === existing.exchangeRateMilli) &&
    (input.exchangeRateSource === undefined ||
      input.exchangeRateSource === null ||
      input.exchangeRateSource === existing.exchangeRateSource) &&
    (input.exchangeRateDate === undefined ||
      (input.exchangeRateDate || null) === (existing.exchangeRateDate || null) ||
      !input.exchangeRateDate);
  // Vstupy výpočtu bez kurzu: rozhodují, jestli úprava mění částky v měně dokladu.
  const calculationInputs: DraftCalculation = {
    items: normalizedItems,
    vatMode,
    vatRegime,
    roundToWhole: effectiveRound,
    discountPercent: nextDiscount,
    priceType: headerPriceType,
    proformaDeductionMinor: existing.proformaDeductionMinor,
    advanceDeductions: advanceDeductions.length > 0 ? advanceDeductions : undefined,
    duzp: nextDuzp,
    currency,
  };
  const storedPriceType: PriceType = existing.priceType === "with_vat" ? "with_vat" : "without_vat";
  const storedRegime = resolveEffectiveRegime(
    company,
    (existing.vatRegime as VatRegime) || undefined,
    existing.vatMode as VatMode,
    existingCustomer.country,
    existingCustomer.dic,
  );
  const storedCalculation: DraftCalculation = {
    ...calculationInputs,
    items: storedItems.map((it) => ({
      ...it,
      priceType: it.priceType === "with_vat" || it.priceType === "without_vat" ? it.priceType : storedPriceType,
      taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
    })),
    vatMode: storedRegime.vatMode,
    vatRegime: storedRegime.vatRegime,
    roundToWhole:
      currency === "CZK" && docType !== "tax_document"
        ? existing.paymentMethod === "cash" || existing.roundToWhole
        : false,
    discountPercent: existing.discountPercent,
    priceType: storedPriceType,
    advanceDeductions: rawStoredDeductions.length > 0 ? rawStoredDeductions : undefined,
    duzp: existing.duzp,
    currency: existing.currency.trim().toUpperCase(),
  };
  const calculationUnchanged = sameDraftCalculation(storedCalculation, calculationInputs);
  // Úprava, která nemění výpočet ani kurz (jazyk, poznámka, účet…), nechá uložený kurz doslova, i když
  // chybí nebo je to 1:1 z importu: donačtený kurz by jinak přepsal částky v Kč i položky. Kurz se
  // doplní, až uživatel změní částky, měnu nebo DUZP, a při vystavení.
  const keepFxVerbatim =
    input.action === "update" && !duzpOrCurrencyChanged && fxInputsMatchStored && calculationUnchanged;
  const keepStoredFx =
    input.action === "update" &&
    currency !== "CZK" &&
    !duzpOrCurrencyChanged &&
    fxInputsMatchStored &&
    Boolean(storedFx.historicalRate);
  const fx: ResolvedFx = keepFxVerbatim
    ? {
        rate: existing.exchangeRate,
        rateNumeric: storedRateNumeric || 0,
        amount: existing.exchangeRateAmount,
        date: existing.exchangeRateDate ?? "",
        source: existing.exchangeRateSource as ResolvedFx["source"],
        milli: existing.exchangeRateMilli,
      }
    : keepStoredFx
    ? {
        rate:
          storedFx.historicalRate === storedRateNumeric
            ? existing.exchangeRate
            : String(storedFx.historicalRate),
        rateNumeric: storedFx.historicalRate ?? 0,
        amount: storedFx.historicalRateAmount ?? 1,
        date: existing.exchangeRateDate ?? "",
        source: (existing.exchangeRateSource || "cnb") as ResolvedFx["source"],
        milli:
          existing.exchangeRateMilli > 0
            ? existing.exchangeRateMilli
            : rateToMilli(storedFx.historicalRate ?? 0, storedFx.historicalRateAmount ?? 1),
      }
    : await resolveDocumentFx({
    currency,
    duzp: nextDuzp,
    exchangeRate:
      effectiveSource === "cnb" && duzpOrCurrencyChanged
        ? undefined
        : (input.exchangeRate ?? existing.exchangeRate),
    exchangeRateAmount:
      effectiveSource === "cnb" && duzpOrCurrencyChanged
        ? undefined
        : (input.exchangeRateAmount ?? existing.exchangeRateAmount),
    exchangeRateDate:
      effectiveSource === "cnb" && duzpOrCurrencyChanged
        ? undefined
        : (input.exchangeRateDate ?? existing.exchangeRateDate),
    exchangeRateSource: effectiveSource,
    exchangeRateMilli:
      effectiveSource === "cnb" && duzpOrCurrencyChanged
        ? undefined
        : (input.exchangeRateMilli ?? existing.exchangeRateMilli),
    strict: input.action === "issue" && (isTax || currency !== "CZK") && !isLinkedCorrective,
  });
  // Korunový doklad kurz nemá; úprava bez změny měny a DUZP mu nedoplňuje ani jeho datum (import).
  if (input.action === "update" && currency === "CZK" && !duzpOrCurrencyChanged) fx.date = existing.exchangeRateDate ?? "";
  const fxWarnings = input.action === "update" ? missingRateWarnings(currency, nextDuzp, keepFxVerbatim ? (storedFx.historicalRate ?? 0) : fx.rateNumeric, keepFxVerbatim) : [];

  const calculation: DraftCalculation = {
    ...calculationInputs,
    exchangeRate: fx.rateNumeric,
    exchangeRateAmount: fx.amount,
  };
  const totals = calculateInvoiceTotals(calculation);

  // Částky z importu mohou být zaokrouhlené jinak než náš výpočet (100,00 místo 3 × 33,33 = 99,99).
  // Úprava, která nemění výpočet (poznámka, účet, VS…), ponechá uložené částky i položky. Vystavený
  // doklad musí odpovídat položkám a sazbám, proto se přepočítá, ale nikdy potichu.
  // Rozdíl při vystavení se posuzuje až proti konečným částkám v transakci (platby zálohy se mohly změnit).
  const storedDifference = calculationUnchanged ? amountsDifference(existing, totals) : null;
  const storedCategories = calculationUnchanged
    ? calculateInvoiceTotals(storedCalculation).items.map((it) => it.taxCategory)
    : [];
  const keptAmounts =
    input.action === "update" && calculationUnchanged
      ? keepStoredDraftAmounts({
          existing,
          storedItems,
          storedDeductions: rawStoredDeductions,
          totals,
          storedCategories,
          currency,
          fx,
        })
      : null;
  const taxCategoriesChanged = totals.items.some((it, i) => it.taxCategory !== storedCategories[i]);

  const supplierSnapshot = buildSupplierSnapshot(company);
  const originalDocumentNumber =
    input.originalDocumentNumber !== undefined
      ? input.originalDocumentNumber.trim()
      : existing.originalDocumentNumber;
  const originalDuzp = input.originalDuzp !== undefined ? input.originalDuzp : existing.originalDuzp;
  const correctionReason =
    input.correctionReason !== undefined
      ? input.correctionReason.trim()
      : existing.correctionReason;
  const correctionType =
    input.correctionType !== undefined ? input.correctionType.trim() : existing.correctionType;

  const clauses = getStatutoryVatClauses(
    vatStatus,
    vatRegime,
    normalizedItems.map((i) => i.taxCategory),
    nextPrintLang,
    nextPdpCode,
  );
  const vatClause = clauses.join(" ");
  const vatSnapshot = buildVatBreakdownSnapshot(totals, {
    currency,
    exchangeRate: fx.rate,
    exchangeRateAmount: fx.amount,
    exchangeRateDate: fx.date || null,
  });

  // Bez změny výpočtu zůstávají i uložené daňové údaje, ke kterým se částky vztahují.
  const nextVatMode = keptAmounts ? existing.vatMode : vatMode;
  const nextVatRegime = keptAmounts ? existing.vatRegime : vatRegime;
  const nextRoundToWhole = keptAmounts ? existing.roundToWhole : effectiveRound;
  const nextVatClause =
    keptAmounts &&
    !taxCategoriesChanged &&
    nextPrintLang === existing.printLanguage &&
    nextPdpCode === existing.pdpCode
      ? existing.vatClause
      : vatClause;

  // Popis dokladu převzatý z první položky se mění s ní; vlastní popis zůstává.
  const previousFirstItem = storedItems[0]?.description.trim() ?? "";
  const nextFirstItem = normalizedItems[0]?.description.trim() ?? "";
  const nextDescription =
    nextFirstItem !== previousFirstItem &&
    (!existing.description.trim() || existing.description.trim() === previousFirstItem)
      ? nextFirstItem
      : existing.description;

  const nextStatus: "draft" | "issued" = input.action === "issue" ? "issued" : "draft";
  let warnings: string[] =
    keptAmounts && storedDifference
      ? [
          `${describeAmountsDifference(storedDifference, currency)} Koncept si uložené částky ponechal, přepočet se potvrzuje při vystavení.`,
        ]
      : [];

  const catalogIds = [
    ...new Set(normalizedItems.map((it) => it.catalogItemId).filter((v): v is string => Boolean(v))),
  ];
  const catalogRows =
    catalogIds.length > 0
      ? await db
          .select()
          .from(catalogItems)
          .where(and(inArray(catalogItems.id, catalogIds), eq(catalogItems.companyId, company.id)))
      : [];
  if (catalogRows.length !== catalogIds.length) {
    throw new DocumentDomainError("Položka ceníku nepatří do aktivní firmy.", 400);
  }
  const catalogById = new Map(catalogRows.map((c) => [c.id, c]));

  if (input.sequenceId) {
    const [seqRow] = await db
      .select({ id: numberSequences.id })
      .from(numberSequences)
      .where(and(eq(numberSequences.id, input.sequenceId), eq(numberSequences.companyId, company.id)));
    if (!seqRow) {
      throw new DocumentDomainError("Vybraná číselná řada nepatří do aktivní firmy.", 400);
    }
  }

  try {
    const finalNumber = await db.transaction(async (tx) => {
      // Jednotné deterministické pořadí zámků (asc ID) i při vystavování vyúčtovacího konceptu k záloze —
      // brání AB-BA deadlocku proti souběžnému `cancelIssuedDocument`!
      const candidateProformaId =
        nextStatus === "issued" && docType === "invoice"
          ? (existing.relatedDocumentId ??
            storedDeductions.find((d) => Boolean(d.sourceProformaId))?.sourceProformaId ??
            null)
          : null;
      let locked: Invoice | null = null;
      let preLockedParent: Invoice | null = null;
      if (candidateProformaId) {
        const lockIds = [...new Set([existing.id, candidateProformaId])].sort();
        const lockedRows = await tx
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, company.id), inArray(invoices.id, lockIds)))
          .orderBy(asc(invoices.id))
          .for("update");
        const byId = new Map(lockedRows.map((r) => [r.id, r]));
        locked = byId.get(existing.id) ?? null;
        preLockedParent = byId.get(candidateProformaId) ?? null;
      } else {
        locked = (await lockInvoice(tx, company.id, existing.id)) ?? null;
      }
      if (!locked || locked.status !== "draft" || locked.updatedAt !== expectedUpdatedAt) {
        throw staleRevision();
      }

      let effectiveFx = fx;
      let effectiveTotals = keptAmounts?.totals ?? totals;
      let effectiveVatSnapshot = vatSnapshot;
      let effectiveRelatedId = locked.relatedDocumentId;
      let lockedParentProforma: Invoice | null = null;
      let postDuzpAllocs: ProformaPostDuzpAlloc[] = [];

      // Daňový doklad k přijaté platbě nesmí obcházet zámky zdroje a vyúčtování přes obecný koncept
      if (nextStatus === "issued" && docType === "tax_document") {
        throw new DocumentDomainError(
          "Daňový doklad k přijaté platbě nelze vystavit úpravou obecného konceptu — vystavte jej přímo z uhrazené zálohové faktury (§ 20a ZDPH).",
          409,
        );
      }

      // Při vystavení vyúčtovacího konceptu k záloze (vázané přes relatedDocumentId i pouze přes
      // odpočty záloh) znovunačteme aktuální daňové doklady pod zámkem zálohy (§ 37a),
      // ověříme, že záloha nebyla stornována ani již vyúčtována, a rozdělíme platby podle DUZP!
      const resolvedProformaId =
        locked.relatedDocumentId ??
        storedDeductions.find((d) => Boolean(d.sourceProformaId))?.sourceProformaId ??
        null;
      if (nextStatus === "issued" && docType === "invoice" && resolvedProformaId) {
        const parentProforma =
          preLockedParent && preLockedParent.id === resolvedProformaId
            ? preLockedParent
            : await lockInvoice(tx, company.id, resolvedProformaId);
        if (parentProforma && parentProforma.docType === "proforma") {
          effectiveRelatedId = parentProforma.id;
          if (parentProforma.status !== "issued") {
            throw new DocumentDomainError(
              "Zdrojová zálohová faktura byla stornována — vyúčtovací fakturu nelze vystavit.",
              409,
            );
          }
          const alreadySettled = await findIssuedSettlementForProforma(
            tx,
            company.id,
            parentProforma.id,
          );
          if (alreadySettled && alreadySettled.id !== locked.id) {
            throw new DocumentDomainError(
              `Zálohová faktura ${parentProforma.number} již byla vyúčtována vystavenou fakturou č. ${alreadySettled.number} — nelze uplatnit stejnou zálohu dvakrát.`,
              409,
            );
          }
          if (parentProforma.currency.toUpperCase() !== currency) {
            throw new DocumentDomainError(
              `Vyúčtovací faktura musí být ve stejné měně jako zálohová faktura (${parentProforma.currency}).`,
              400,
            );
          }
          if (
            !sameSettlementCustomer(
              parentProforma.customerSnapshotJson,
              nextCustomer,
              parentProforma.contactId,
              nextContactId,
            )
          ) {
            throw new DocumentDomainError(
              "Odběratel na vyúčtovací faktuře se neshoduje s odběratelem zdrojové zálohové faktury — zálohu nelze převést na jiný subjekt.",
              409,
            );
          }
          lockedParentProforma = parentProforma;
          const split = await buildProformaAdvanceDeductionsTx(
            tx,
            company.id,
            parentProforma,
            nextDuzp,
            vatStatus,
          );
          const freshDeductions = applyAdvanceDeductionTargetOverrides(
            split.deductions,
            input.advanceDeductionTargets,
            storedDeductions,
          );
          postDuzpAllocs = split.postDuzpAllocs;
          await tx
            .delete(invoiceAdvanceDeductions)
            .where(
              and(
                eq(invoiceAdvanceDeductions.invoiceId, locked.id),
                eq(invoiceAdvanceDeductions.companyId, company.id),
              ),
            );
          if (freshDeductions.length > 0) {
            const ambiguous = findAmbiguousAdvanceTargetRates({
              items: normalizedItems,
              vatMode,
              vatRegime,
              discountPercent: nextDiscount,
              priceType: headerPriceType,
              advanceDeductions: freshDeductions,
              duzp: nextDuzp,
            });
            if (ambiguous.length > 0) {
              const a = ambiguous[0];
              throw new DocumentDomainError(
                `Zdaněná záloha ${a.sourceNumber || ""} (${a.taxRate} %) odpovídá více cílovým sazbám plnění (${a.candidateTargetRates.join(" %, ")} %) po zákonné změně sazeb — zadejte prosím cílovou sazbu DPH (targetTaxRate).`,
                400,
              );
            }
            await tx.insert(invoiceAdvanceDeductions).values(
              freshDeductions.map((d) => {
                const resolvedCzk = resolveAdvanceDeductionCzk(
                  d,
                  currency,
                  effectiveFx.rateNumeric,
                  effectiveFx.amount,
                );
                return {
                  id: crypto.randomUUID(),
                  companyId: company.id,
                  invoiceId: locked.id,
                  sourceProformaId: d.sourceProformaId ?? null,
                  sourceTaxDocumentId: d.sourceTaxDocumentId ?? null,
                  sourceNumber: d.sourceNumber ?? "",
                  taxRate: d.taxRate,
                  targetTaxRate: d.targetTaxRate ?? null,
                  baseMinor: d.baseMinor,
                  vatMinor: d.vatMinor,
                  totalMinor: d.totalMinor,
                  baseCzkMinor: resolvedCzk.baseCzkMinor,
                  vatCzkMinor: resolvedCzk.vatCzkMinor,
                  hasHistoricalCzk: Boolean(resolvedCzk.hasHistoricalCzk || currency === "CZK"),
                  sourceDate: d.sourceDate ?? "",
                  wasTaxed: d.wasTaxed,
                  createdAt: now,
                };
              }),
            );
          }
          effectiveTotals = calculateInvoiceTotals({
            items: normalizedItems,
            vatMode,
            vatRegime,
            roundToWhole: effectiveRound,
            discountPercent: nextDiscount,
            priceType: headerPriceType,
            proformaDeductionMinor: freshDeductions.reduce(
              (a, d) => a + Math.max(0, d.totalMinor),
              0,
            ),
            advanceDeductions: freshDeductions.length > 0 ? freshDeductions : undefined,
            duzp: nextDuzp,
            currency,
            exchangeRate: effectiveFx.rateNumeric,
            exchangeRateAmount: effectiveFx.amount,
          });
          effectiveVatSnapshot = buildVatBreakdownSnapshot(effectiveTotals, {
            currency,
            exchangeRate: effectiveFx.rate,
            exchangeRateAmount: effectiveFx.amount,
            exchangeRateDate: effectiveFx.date || null,
          });
        }
      }

      if (!lockedParentProforma && storedDeductions.length > 0) {
        if (input.advanceDeductionTargets && input.advanceDeductionTargets.length > 0) {
          for (let i = 0; i < storedDeductions.length; i++) {
            const origRow = storedDeductions[i];
            const updatedRow = advanceDeductions[i];
            const nextTarget =
              typeof updatedRow?.targetTaxRate === "number" ? updatedRow.targetTaxRate : null;
            if (nextTarget !== (origRow.targetTaxRate ?? null)) {
              await tx
                .update(invoiceAdvanceDeductions)
                .set({ targetTaxRate: nextTarget })
                .where(
                  and(
                    eq(invoiceAdvanceDeductions.id, origRow.id),
                    eq(invoiceAdvanceDeductions.invoiceId, locked.id),
                    eq(invoiceAdvanceDeductions.companyId, company.id),
                  ),
                );
            }
          }
        }
        if (nextStatus === "issued") {
          const ambiguous = findAmbiguousAdvanceTargetRates({
            items: normalizedItems,
            vatMode,
            vatRegime,
            discountPercent: nextDiscount,
            priceType: headerPriceType,
            advanceDeductions,
            duzp: nextDuzp,
          });
          if (ambiguous.length > 0) {
            const a = ambiguous[0];
            throw new DocumentDomainError(
              `Zdaněná záloha ${a.sourceNumber || ""} (${a.taxRate} %) odpovídá více cílovým sazbám plnění (${a.candidateTargetRates.join(" %, ")} %) po zákonné změně sazeb — zadejte prosím cílovou sazbu DPH (targetTaxRate).`,
              400,
            );
          }
        }
      }

      if (nextStatus === "issued") {
        // Při vystavení opravného konceptu dohledáme původní doklad i podle čísla, zamkneme jej,
        // vynutíme historický kurz cizí měny (§ 42/§ 43) a ověříme strop dobropisu (§ 42–45 ZDPH).
        if (
          (docType === "credit_note" || docType === "debit_note") &&
          !effectiveRelatedId &&
          originalDocumentNumber
        ) {
          const [matchedOrig] = await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(
              and(
                eq(invoices.companyId, company.id),
                eq(invoices.number, originalDocumentNumber),
                eq(invoices.status, "issued"),
              ),
            )
            .limit(1);
          if (matchedOrig) effectiveRelatedId = matchedOrig.id;
        }
        if ((docType === "credit_note" || docType === "debit_note") && effectiveRelatedId) {
          const orig = await lockInvoice(tx, company.id, effectiveRelatedId);
          if (!orig || orig.status !== "issued") {
            throw new DocumentDomainError(
              "Opravný doklad lze vystavit pouze k vystavenému (nestornovanému) původnímu dokladu.",
              409,
            );
          }
          if (orig.currency.toUpperCase() !== currency) {
            throw new DocumentDomainError(
              `Opravný doklad musí být ve stejné měně jako původní doklad (${orig.currency}).`,
              400,
            );
          }
          // § 42 odst. 7 / § 43 ZDPH: cizoměnový opravný daňový doklad musí použít původní směnný kurz
          if (currency !== "CZK") {
            const origHist = resolveTaxDocHistoricalRate(orig, currency);
            if (origHist.historicalRate) {
              const origRateNum = origHist.historicalRate;
              const origAmt = origHist.historicalRateAmount ?? 1;
              effectiveFx = {
                rate:
                  orig.exchangeRate &&
                  Number(String(orig.exchangeRate).replace(",", ".")) === origRateNum
                    ? String(orig.exchangeRate).trim().replace(",", ".")
                    : String(origRateNum),
                rateNumeric: origRateNum,
                amount: origAmt,
                milli: rateToMilli(origRateNum, origAmt),
                date: orig.exchangeRateDate || orig.duzp,
                source: "inherited",
              };
              effectiveTotals = calculateInvoiceTotals({
                items: normalizedItems,
                vatMode,
                vatRegime,
                roundToWhole: effectiveRound,
                discountPercent: nextDiscount,
                priceType: headerPriceType,
                proformaDeductionMinor: existing.proformaDeductionMinor,
                advanceDeductions: advanceDeductions.length > 0 ? advanceDeductions : undefined,
                duzp: nextDuzp,
                currency,
                exchangeRate: effectiveFx.rateNumeric,
                exchangeRateAmount: effectiveFx.amount,
              });
              effectiveVatSnapshot = buildVatBreakdownSnapshot(effectiveTotals, {
                currency,
                exchangeRate: effectiveFx.rate,
                exchangeRateAmount: effectiveFx.amount,
                exchangeRateDate: effectiveFx.date || null,
              });
            } else if (effectiveFx.source !== "manual" || effectiveFx.rateNumeric <= 0) {
              throw new DocumentDomainError(
                `Původní cizoměnový doklad ${orig.number} (${currency}) nemá ověřený směnný kurz — před vystavením opravného dokladu (§ 42 odst. 7 ZDPH) zadejte ručně kurz původního plnění.`,
                409,
              );
            }
          }
          if (docType === "credit_note") {
            const [existingCredits, existingDebits] = await Promise.all([
              tx
                .select({ totalMinor: invoices.totalMinor })
                .from(invoices)
                .where(
                  and(
                    eq(invoices.companyId, company.id),
                    eq(invoices.relatedDocumentId, orig.id),
                    eq(invoices.docType, "credit_note"),
                    eq(invoices.status, "issued"),
                  ),
                ),
              tx
                .select({ totalMinor: invoices.totalMinor })
                .from(invoices)
                .where(
                  and(
                    eq(invoices.companyId, company.id),
                    eq(invoices.relatedDocumentId, orig.id),
                    eq(invoices.docType, "debit_note"),
                    eq(invoices.status, "issued"),
                  ),
                ),
            ]);
            const origCap =
              computeOriginalGrossSupplyMinor(orig) +
              existingDebits.reduce((a, r) => a + Math.max(0, r.totalMinor), 0);
            const alreadyCredited = existingCredits.reduce((a, r) => a + Math.abs(r.totalMinor), 0);
            if (alreadyCredited + Math.abs(effectiveTotals.totalMinor) > origCap) {
              throw new DocumentDomainError(
                `Součet dobropisů (${formatCzk(alreadyCredited + Math.abs(effectiveTotals.totalMinor), { currency })}) by překročil hodnotu původního dokladu (${formatCzk(origCap, { currency })}).`,
                409,
              );
            }
          }
        }

        // Konečné částky po všech přepočtech pod zámkem musí odpovídat tomu, co uživatel viděl
        // (uložené částky, nebo výpočet z upraveného konceptu), jinak je musí výslovně potvrdit.
        // Odmítnutí vrátí celou transakci: číslo se nespotřebuje a odpočty záloh zůstanou.
        const recalculated = amountsDifference(calculationUnchanged ? existing : headerAmounts(totals), effectiveTotals);
        assertAmountsConfirmed(recalculated, {
          currency,
          reason: calculationUnchanged && !lockedParentProforma ? "stored" : "changed",
          confirmedTotalMinor: input.confirmRecalculatedTotalMinor,
          confirmedVatTotalMinor: input.confirmRecalculatedVatTotalMinor,
        });

        const closedThrough = await getClosedThroughDuzp(tx, company.id);
        assertSupplyNotNegative(docType, effectiveTotals);
        const validation = validateForIssue({
          docType,
          vatStatus,
          vatRegime,
          pdpCode: nextPdpCode,
          issueDate: nextIssueDate,
          duzp: nextDuzp,
          dueDate: nextDueDate,
          paymentMethod: nextPaymentMethod,
          currency,
          exchangeRate: effectiveFx.rateNumeric,
          exchangeRateAmount: effectiveFx.amount,
          exchangeRateDate: effectiveFx.date || null,
          exchangeRateSource: effectiveFx.source,
          totalMinor: effectiveTotals.totalMinor,
          totalCzkMinor: effectiveTotals.totalCzkMinor,
          supplier: supplierSnapshot,
          customer: {
            name: nextCustomer.name,
            dic: nextCustomer.dic ?? "",
            ico: nextCustomer.ico ?? "",
            street: nextCustomer.street ?? "",
            city: nextCustomer.city ?? "",
            zip: nextCustomer.zip ?? "",
            country: nextCustomer.country,
          },
          originalDocumentNumber,
          correctionReason,
          closedThroughDuzp: closedThrough,
          items: normalizedItems,
        });
        if (!validation.ok) {
          throw new DocumentDomainError(validation.errors[0], 400, validation.warnings);
        }
        warnings = validation.warnings;

        if (docType === "sales_receipt" && nextPaymentMethod === "cash" && effectiveTotals.totalMinor !== 0) {
          const cashCheck = await checkDailyCashLimit(tx, {
            companyId: company.id,
            date: nextIssueDate,
            amountMinor: Math.abs(effectiveTotals.totalMinor),
            currency,
            direction: "in",
            counterpartyName: nextCustomer.name,
            counterpartyIco: nextCustomer.ico,
          });
          if (!cashCheck.ok) {
            throw new DocumentDomainError(cashCheck.error, 400);
          }
        }
      }

      const savedContactId = createsContact
        ? await saveNewContact(tx, { companyId: company.id, party: nextCustomer, now })
        : nextContactId;

      let nextNumber = locked.number;
      let nextSeqId = input.sequenceId !== undefined ? input.sequenceId : locked.sequenceId;

      if (nextStatus === "issued") {
        const requestedNum =
          input.number && !isDraftPlaceholderNumber(input.number)
            ? input.number.trim()
            : !isDraftPlaceholderNumber(locked.number)
              ? locked.number
              : "";
        // Koncept, který už číslo řady má (uložené dříve z editoru), si ho nechá a čítač se posune za něj.
        const keepsNumber = !isDraftPlaceholderNumber(locked.number) && requestedNum === locked.number;
        const kept = keepsNumber
          ? await claimSequenceNumber(tx, {
              companyId: company.id,
              docType,
              issueDate: nextIssueDate,
              number: locked.number,
              sequenceId: nextSeqId,
            })
          : null;
        if (kept && (kept.claimed || locked.sequenceId)) {
          nextSeqId = kept.sequenceId;
        } else {
          const allocated = await allocateDocumentNumber(tx, {
            companyId: company.id,
            docType,
            issueDate: nextIssueDate,
            sequenceId: nextSeqId,
            requestedNumber: requestedNum,
          });
          nextNumber = allocated.number;
          nextSeqId = allocated.sequenceId;
        }
      } else if (input.number?.trim()) {
        nextNumber = input.number.trim();
      }

      const rawInputVs = input.variableSymbol !== undefined ? input.variableSymbol.trim() : existing.variableSymbol;
      const explicitVs = isExplicitVariableSymbol({
        variableSymbol: rawInputVs,
        source: input.variableSymbol !== undefined ? input.variableSymbolSource : undefined,
        requestedNumber: (input.number ?? "").trim(),
        docType,
        stored: existing,
      });
      const isPlaceholderVs =
        isDraftPlaceholderNumber(locked.number) &&
        Boolean(rawInputVs) &&
        (rawInputVs === extractVariableSymbol(locked.number) ||
          rawInputVs === extractVariableSymbol(locked.number, docType));
      const requestedNumTrim = (input.number ?? "").trim();
      const wasDerivedFromRequestedNumber =
        Boolean(rawInputVs) &&
        Boolean(requestedNumTrim) &&
        (rawInputVs === extractVariableSymbol(requestedNumTrim, docType) ||
          rawInputVs === extractVariableSymbol(requestedNumTrim));
      const shouldAutoDeriveVs =
        nextStatus === "issued" &&
        !explicitVs &&
        (!rawInputVs ||
          isPlaceholderVs ||
          (wasDerivedFromRequestedNumber && nextNumber !== requestedNumTrim));
      let nextVs = shouldAutoDeriveVs
        ? await resolveUniqueAutoVs(tx, company.id, nextNumber, docType, locked.id)
        : rawInputVs;

      if (nextStatus === "issued" && !explicitVs && !shouldAutoDeriveVs && wasDerivedFromRequestedNumber) {
        nextVs = await resolveUniqueAutoVs(tx, company.id, nextNumber, docType, locked.id);
      }
      const [settledProforma] =
        docType === "invoice" && resolvedProformaId
          ? await tx
              .select({ number: invoices.number })
              .from(invoices)
              .where(and(eq(invoices.id, resolvedProformaId), eq(invoices.companyId, company.id), eq(invoices.docType, "proforma")))
          : [];
      const settlement = splitSettlementNote({
        settlementNote: locked.settlementNote,
        noteBefore: locked.noteBefore,
        currency: locked.currency,
        proformaNumber: settledProforma?.number ?? null,
        deductions: rawStoredDeductions,
      });
      let nextNoteBefore =
        input.noteBefore === undefined || input.noteBefore === locked.noteBefore
          ? settlement.noteBefore
          : settlement.managed && settledProforma
            ? incomingSettlementNote(input.noteBefore, {
                proformaNumber: settledProforma.number,
                currency: locked.currency,
                deductions: rawStoredDeductions,
              })
            : input.noteBefore;
      let nextSettlementNote = settlement.managed ? SETTLEMENT_NOTE_AUTO : locked.settlementNote;
      // Větu staršího konceptu uživatel v editoru starší verze obalil vlastním textem: celé je to jeho text.
      if (locked.settlementNote === null && settlement.managed && nextNoteBefore.includes(locked.noteBefore)) {
        nextNoteBefore = input.noteBefore ?? locked.noteBefore;
        nextSettlementNote = null;
      }
      const nextKs = input.constantSymbol ?? existing.constantSymbol;
      const nextSs = input.specificSymbol ?? existing.specificSymbol;

      const creditedPostDuzpMinor =
        nextStatus === "issued" && docType === "invoice"
          ? computePostDuzpAppliedMinor(postDuzpAllocs, effectiveTotals.totalMinor)
          : 0;
      const qrDueMinor = Math.max(0, effectiveTotals.totalMinor - creditedPostDuzpMinor);
      const spaydString = buildPaymentQrPayload({
        showQr: nextShowQr && qrDueMinor > 0,
        docType,
        paymentMethod: nextPaymentMethod,
        iban: nextBank.iban,
        swift: nextBank.swift,
        supplierName: supplierSnapshot.name,
        amountMinor: qrDueMinor,
        currency,
        dueDate: nextDueDate,
        variableSymbol: nextVs,
        constantSymbol: nextKs,
        specificSymbol: nextSs,
        number: nextNumber,
      });

      const receiptEet = resolveReceiptEet({
        docType,
        status: nextStatus,
        method: nextPaymentMethod,
        // Okolnost patří ke způsobu úhrady: po jeho změně se uložená nepřebírá.
        channel:
          input.paymentChannel !== undefined
            ? input.paymentChannel
            : nextPaymentMethod === existing.paymentMethod
              ? existing.paymentChannel
              : null,
        explicit: input.subjectToEet !== undefined ? input.subjectToEet : existing.subjectToEet,
        date: nextIssueDate,
      });

      const immediatePaidMinor =
        (docType === "sales_receipt" || docType === "tax_document") && nextStatus === "issued"
          ? effectiveTotals.totalMinor
          : locked.paidMinor;

      await tx
        .update(invoices)
        .set({
          sequenceId: nextSeqId,
          relatedDocumentId: effectiveRelatedId,
          number: nextNumber,
          status: nextStatus,
          description: nextDescription,
          issueDate: nextIssueDate,
          duzp: nextDuzp,
          dueDate: nextDueDate,
          paymentMethod: nextPaymentMethod,
          ...receiptEet,
          variableSymbol: nextVs,
          explicitVariableSymbol: explicitVs ? nextVs : null,
          constantSymbol: nextKs,
          specificSymbol: nextSs,
          orderNumber: input.orderNumber ?? existing.orderNumber,
          discountPercent: nextDiscount,
          currency,
          exchangeRateMilli: effectiveFx.milli,
          exchangeRate: effectiveFx.rate,
          exchangeRateAmount: effectiveFx.amount,
          exchangeRateDate: effectiveFx.date || null,
          exchangeRateSource: effectiveFx.source,
          printLanguage: nextPrintLang,
          priceType: headerPriceType,
          vatMode: nextVatMode,
          vatRegime: nextVatRegime,
          pdpCode: nextPdpCode,
          vatClause: nextVatClause,
          roundToWhole: nextRoundToWhole,
          showQr: nextShowQr,
          noteBefore: nextNoteBefore,
          settlementNote: nextSettlementNote,
          noteAfter: input.noteAfter ?? existing.noteAfter,
          internalNote: input.internalNote ?? existing.internalNote,
          originalDocumentNumber,
          originalDuzp,
          correctionReason,
          correctionType,
          proformaDeductionMinor: effectiveTotals.proformaDeductionMinor,
          supplierSnapshotJson:
            nextStatus === "issued" ? JSON.stringify(supplierSnapshot) : existing.supplierSnapshotJson,
          contactId: savedContactId,
          customerSnapshotJson: JSON.stringify(nextCustomer),
          bankSnapshotJson: JSON.stringify(nextBank),
          bankAccountSource: nextBankAccountSource,
          bankAccountSourceRef: nextBankAccountSource ? bankSnapshotRef(nextBank) : null,
          subtotalMinor: effectiveTotals.subtotalMinor,
          vatTotalMinor: effectiveTotals.taxableVatTotalMinor,
          roundingMinor: effectiveTotals.roundingMinor,
          totalMinor: effectiveTotals.totalMinor,
          subtotalCzkMinor: effectiveTotals.subtotalCzkMinor,
          vatTotalCzkMinor: effectiveTotals.vatTotalCzkMinor,
          totalCzkMinor: effectiveTotals.totalCzkMinor,
          vatBreakdownJson: keptAmounts ? keptAmounts.vatBreakdownJson : JSON.stringify(effectiveVatSnapshot),
          paidMinor: immediatePaidMinor,
          paidAt:
            immediatePaidMinor !== 0 && !locked.paidAt
              ? docType === "tax_document"
                ? nextDuzp
                : nextIssueDate
              : locked.paidAt,
          legacyPaidMinor:
            immediatePaidMinor !== 0 && locked.paidMinor === 0
              ? Math.abs(immediatePaidMinor)
              : locked.legacyPaidMinor,
          legacyPaidAt:
            immediatePaidMinor !== 0 && locked.paidMinor === 0
              ? docType === "tax_document"
                ? nextDuzp
                : nextIssueDate
              : locked.legacyPaidAt,
          spaydString,
          issuedAt: nextStatus === "issued" ? now : null,
          updatedAt: now,
        })
        .where(eq(invoices.id, existing.id));

      if (nextStatus === "issued" && docType === "invoice" && effectiveRelatedId) {
        await tx
          .update(invoices)
          .set({ quoteStatus: "converted", updatedAt: now })
          .where(
            and(
              eq(invoices.id, effectiveRelatedId),
              eq(invoices.companyId, company.id),
              eq(invoices.docType, "proforma"),
            ),
          );
        if (lockedParentProforma && postDuzpAllocs.length > 0) {
          await applyPostDuzpPaymentsToFinalInvoiceTx(tx, {
            proforma: lockedParentProforma,
            finalInvoiceId: existing.id,
            finalTotalMinor: effectiveTotals.totalMinor,
            postDuzpAllocs,
            now,
          });
        }
      }

      // ID položek zůstávají stabilní (MCP i UI na ně odkazují); cizí ID dostane nové.
      const itemIds = normalizedItems.map((it) =>
        it.id && storedItemById.has(it.id) ? it.id : crypto.randomUUID(),
      );
      const itemClassifications = resolveItemClassifications({
        docType, status: nextStatus, vatStatus, vatRegime, items: normalizedItems, calculated: effectiveTotals.items, warnings,
      });
      const nextItemRows = normalizedItems.map((it, i) => {
        const calc = effectiveTotals.items[i];
        return {
          id: itemIds[i]!,
          invoiceId: existing.id,
          position: i,
          description: it.description,
          quantityMilli: it.quantityMilli,
          unit: it.unit,
          unitPriceMinor: it.unitPriceMinor,
          priceType: it.priceType,
          catalogItemId: it.catalogItemId ?? null,
          vatRate: calc.effectiveVatRate,
          taxCategory: calc.taxCategory,
          pdpCode: it.pdpCode,
          vatClassification: itemClassifications[i]!,
          subtotalMinor: calc.subtotalMinor,
          vatMinor: calc.vatMinor,
          totalMinor: calc.totalMinor,
        };
      });
      // Nezměněné položky se nepřepisují.
      const itemsUnchanged =
        nextItemRows.length === storedItems.length &&
        nextItemRows.every((row, i) =>
          (Object.keys(row) as Array<keyof typeof row>).every(
            (key) => key === "position" || row[key] === storedItems[i]![key],
          ),
        );
      if (!itemsUnchanged) {
        await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, existing.id));
        await tx.insert(invoiceItems).values(nextItemRows);
      }

      if (
        nextStatus === "issued" &&
        (docType === "invoice" || docType === "sales_receipt" || docType === "credit_note")
      ) {
        const isReturn = docType === "credit_note";
        const trackedItems = normalizedItems
          .filter((it) => {
            const cat = it.catalogItemId ? catalogById.get(it.catalogItemId) : undefined;
            return Boolean(cat && cat.trackStock);
          })
          .sort((a, b) => (a.catalogItemId ?? "").localeCompare(b.catalogItemId ?? ""));
        for (const it of trackedItems) {
          const cat = catalogById.get(it.catalogItemId!)!;
          const qty = Math.abs(it.quantityMilli);
          await tx.insert(stockMovements).values({
            id: crypto.randomUUID(),
            companyId: company.id,
            catalogItemId: cat.id,
            direction: isReturn ? "in" : "out",
            quantityMilli: qty,
            unitPriceMinor: Math.abs(it.unitPriceMinor),
            sourceDocType: docType,
            sourceDocId: existing.id,
            note: isReturn
              ? `Vratka na sklad k dobropisu ${nextNumber}`
              : `Výdej k dokladu ${nextNumber}`,
            movedAt: nextIssueDate,
            createdAt: now,
          });
          await tx
            .update(catalogItems)
            .set({
              stockQuantityMilli: isReturn
                ? sql`${catalogItems.stockQuantityMilli} + ${qty}`
                : sql`${catalogItems.stockQuantityMilli} - ${qty}`,
              updatedAt: now,
            })
            .where(and(eq(catalogItems.id, cat.id), eq(catalogItems.companyId, company.id)));
        }
      }

      if (nextStatus === "draft") {
        const draftDiff = diffDraftForAudit(locked, storedItems, {
          number: nextNumber,
          sequenceId: nextSeqId,
          contactId: savedContactId,
          customerSnapshotJson: JSON.stringify(nextCustomer),
          issueDate: nextIssueDate,
          duzp: nextDuzp,
          dueDate: nextDueDate,
          paymentMethod: nextPaymentMethod,
          ...receiptEet,
          bank: nextBank,
          bankAccountSource: nextBankAccountSource,
          variableSymbol: nextVs,
          constantSymbol: nextKs,
          specificSymbol: nextSs,
          orderNumber: input.orderNumber ?? existing.orderNumber,
          discountPercent: nextDiscount,
          currency,
          exchangeRate: effectiveFx.rate,
          exchangeRateAmount: effectiveFx.amount,
          exchangeRateDate: effectiveFx.date || null,
          exchangeRateSource: effectiveFx.source,
          description: nextDescription,
          printLanguage: nextPrintLang,
          priceType: headerPriceType,
          vatMode: nextVatMode,
          vatRegime: nextVatRegime,
          pdpCode: nextPdpCode,
          roundToWhole: nextRoundToWhole,
          originalDocumentNumber,
          originalDuzp,
          correctionReason,
          correctionType,
          showQr: nextShowQr,
          noteBefore: nextNoteBefore,
          noteAfter: input.noteAfter ?? existing.noteAfter,
          internalNote: input.internalNote ?? existing.internalNote,
          vatTotalMinor: effectiveTotals.taxableVatTotalMinor,
          totalMinor: effectiveTotals.totalMinor,
          totalCzkMinor: effectiveTotals.totalCzkMinor,
          items: nextItemRows,
        });
        if (draftDiff.changedFields.length > 0) {
          await recordDocumentAudit(tx, {
            companyId: company.id,
            documentId: existing.id,
            action: "draft_updated",
            actorUserId: input.actorUserId,
            actorLabel: input.actorLabel ?? "web",
            detail: {
              ...draftDiff,
              ...(input.actorApiKeyId ? { apiKeyId: input.actorApiKeyId } : {}),
            },
            now,
          });
        }
      }

      if (nextStatus === "issued") {
        await recordDocumentAudit(tx, {
          companyId: company.id,
          documentId: existing.id,
          action: "issued",
          actorUserId: input.actorUserId,
          actorLabel: input.actorLabel ?? "web",
          detail: {
            number: nextNumber,
            docType,
            vatRegime,
            currency,
            totalMinor: effectiveTotals.totalMinor,
          },
          now,
        });
      }

      return nextNumber;
    });

    return { id: existing.id, number: finalNumber, status: nextStatus, warnings: [...fxWarnings, ...warnings] };
  } catch (err) {
    if (err instanceof DocumentDomainError) throw err;
    if (err instanceof NumberingError) {
      throw new DocumentDomainError(err.message, err.status);
    }
    if (isUniqueViolation(err)) {
      throw new DocumentDomainError(`Číslo dokladu už ve firmě existuje.`, 409);
    }
    throw err;
  }
}
