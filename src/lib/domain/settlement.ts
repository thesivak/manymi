/**
 * Úhrady dokladů: čistá pravidla (způsobilost dokladu, strop alokace, párování bankovních
 * pohybů) a sdílené transakční operace pro zápis / zrušení úhrady.
 *
 * Databázové funkce přijímají vždy transakci (`tx`) — volající je musí spustit uvnitř
 * `db.transaction(...)`, aby úhrada, alokace a přepočet dokladu proběhly atomicky.
 */

import crypto from "node:crypto";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { db } from "@/db";
import {
  bankTransactions,
  documentAuditEvents,
  invoiceAdvanceDeductions,
  invoiceItems,
  invoices,
  paymentAllocations,
  payments,
} from "@/db/schema";
import { auditBank } from "@/lib/bank-audit";
import { reconcileProformaTaxDocsToSlots, resolveTaxDocumentGrossMinor } from "./advance-slots";
import { isRealIsoDate } from "./czech";
import { defaultSubjectToEet, resolveSubjectToEet, validatePaymentChannel } from "./eet";
import { formatCzk, parseVatBreakdownSnapshot } from "./money";

export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type InvoiceRow = typeof invoices.$inferSelect;

/** Chyba, kterou API vrací uživateli s daným HTTP statusem (a celá transakce se odvolá). */
export class SettlementError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = "SettlementError";
  }
}

// ---------------------------------------------------------------------------
// Čistá pravidla
// ---------------------------------------------------------------------------

/** Skutečné kalendářní datum ve tvaru YYYY-MM-DD (odmítá např. 2026-02-30). */
export const isValidIsoDate = isRealIsoDate;

export function normalizeCurrency(currency: string | null | undefined): string {
  return (currency ?? "").trim().toUpperCase() || "CZK";
}

export function currenciesMatch(a: string | null | undefined, b: string | null | undefined) {
  return normalizeCurrency(a) === normalizeCurrency(b);
}

/**
 * Zbývající částka k úhradě. Shodné s `deriveInvoiceStatus` — u dobropisů (záporný
 * součet) se porovnávají absolutní hodnoty.
 */
export function documentRemainingMinor(doc: { totalMinor: number; paidMinor: number }): number {
  if (doc.totalMinor < 0) {
    return Math.max(0, Math.abs(doc.totalMinor) - Math.abs(doc.paidMinor));
  }
  return Math.max(0, doc.totalMinor - doc.paidMinor);
}

export type EligibilityResult =
  | { ok: true; remainingMinor: number }
  | { ok: false; error: string };

/** Lze k vydanému dokladu zapsat (další) úhradu? */
export function invoicePaymentEligibility(inv: {
  status: string;
  docType: string;
  quoteStatus?: string | null;
  totalMinor: number;
  paidMinor: number;
}): EligibilityResult {
  if (inv.status === "cancelled") {
    return { ok: false, error: "Stornovaný doklad nelze uhradit." };
  }
  if (inv.status !== "issued") {
    return { ok: false, error: "Úhradu lze zapsat pouze k vystavené faktuře." };
  }
  if (inv.docType === "quote") {
    return { ok: false, error: "Cenovou nabídku nelze uhradit." };
  }
  if (inv.docType === "tax_document") {
    return { ok: false, error: "Daňový doklad k přijaté platbě již úhradu eviduje." };
  }
  if (inv.docType === "proforma" && inv.quoteStatus === "converted") {
    return {
      ok: false,
      error: "Zálohová faktura již byla vyúčtována konečnou fakturou — další úhradu zapište ke konečné faktuře.",
    };
  }
  const remainingMinor = documentRemainingMinor(inv);
  if (remainingMinor <= 0) {
    return { ok: false, error: "Doklad je již plně uhrazen." };
  }
  return { ok: true, remainingMinor };
}

/** Lze k přijatému dokladu (nákupu) zapsat (další) úhradu? */
export function purchasePaymentEligibility(p: {
  status?: string | null;
  totalMinor: number;
  paidMinor: number;
}): EligibilityResult {
  if (p.status === "cancelled") {
    return { ok: false, error: "Stornovaný přijatý doklad nelze uhradit." };
  }
  const remainingMinor = documentRemainingMinor(p);
  if (remainingMinor <= 0) {
    return { ok: false, error: "Doklad je již plně uhrazen." };
  }
  return { ok: true, remainingMinor };
}

/** Validace ručně zadané částky úhrady vůči zbývající částce. Vrací chybu, nebo null. */
export function validatePaymentAmount(
  amountMinor: number,
  remainingMinor: number,
  currency = "CZK",
): string | null {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return "Částka úhrady musí být kladná.";
  }
  if (amountMinor > remainingMinor) {
    return `Částka úhrady převyšuje zbývající částku k úhradě (${formatCzk(remainingMinor, { currency })}).`;
  }
  return null;
}

export type SettlementDocKind = "invoice" | "purchase";

/**
 * Očekávaný směr bankovního pohybu: vydaná faktura = příchozí (credit), přijatý doklad
 * = odchozí (debit). Záporné doklady (dobropisy) směr obracejí.
 */
export function expectedBankDirection(
  kind: SettlementDocKind,
  totalMinor: number,
): "credit" | "debit" {
  const base = kind === "invoice" ? "credit" : "debit";
  if (totalMinor >= 0) return base;
  return base === "credit" ? "debit" : "credit";
}

export interface BankPairingTx {
  direction: string;
  currency: string;
  amountMinor: number;
  matchStatus: string;
  paymentId: string | null;
}

export interface BankPairingDoc {
  kind: SettlementDocKind;
  currency: string;
  totalMinor: number;
  paidMinor: number;
  /** Pouze vydané doklady. */
  status?: string;
  docType?: string;
  quoteStatus?: string | null;
}

export type BankPairingResult =
  | { ok: true; allocMinor: number; remainingMinor: number }
  | { ok: false; error: string };

/**
 * Kontroly před spárováním bankovního pohybu s dokladem. Alokuje se
 * min(zbývající částka, částka pohybu); nulový strop párování odmítne.
 */
export function checkBankPairing(tx: BankPairingTx, doc: BankPairingDoc): BankPairingResult {
  if (tx.matchStatus !== "unmatched" || tx.paymentId) {
    return { ok: false, error: "Bankovní pohyb je již spárovaný nebo ignorovaný." };
  }
  if (!Number.isSafeInteger(tx.amountMinor) || tx.amountMinor <= 0) {
    return { ok: false, error: "Bankovní pohyb nemá kladnou částku." };
  }
  const expected = expectedBankDirection(doc.kind, doc.totalMinor);
  if (tx.direction !== expected) {
    return {
      ok: false,
      error:
        expected === "credit"
          ? "S tímto dokladem lze spárovat pouze příchozí platbu."
          : "S tímto dokladem lze spárovat pouze odchozí platbu.",
    };
  }
  if (!currenciesMatch(tx.currency, doc.currency)) {
    return {
      ok: false,
      error: `Měna pohybu (${normalizeCurrency(tx.currency)}) neodpovídá měně dokladu (${normalizeCurrency(doc.currency)}).`,
    };
  }
  const eligibility =
    doc.kind === "invoice"
      ? invoicePaymentEligibility({
          status: doc.status ?? "",
          docType: doc.docType ?? "invoice",
          quoteStatus: doc.quoteStatus,
          totalMinor: doc.totalMinor,
          paidMinor: doc.paidMinor,
        })
      : purchasePaymentEligibility(doc);
  if (!eligibility.ok) return eligibility;
  const allocMinor = Math.min(eligibility.remainingMinor, tx.amountMinor);
  if (allocMinor <= 0) {
    return { ok: false, error: "Doklad nemá žádnou zbývající částku k úhradě." };
  }
  return { ok: true, allocMinor, remainingMinor: eligibility.remainingMinor };
}

/**
 * Nový stav úhrady dokladu po změně o `deltaMinor` (kladná = úhrada, záporná = zrušení).
 * Zachovává znaménkovou konvenci uloženého `paidMinor` (importované dobropisy mohou mít
 * zápornou hodnotu) i případnou neevidovanou (importovanou) část úhrady bez alokací.
 * `paidAt` = nejnovější datum zbývajících alokací, jinak dosavadní hodnota.
 */
export function nextPaidState(
  current: { paidMinor: number; paidAt: string | null },
  deltaMinor: number,
  allocationPaidDates: string[],
): { paidMinor: number; paidAt: string | null } {
  const sign = current.paidMinor < 0 ? -1 : 1;
  const magnitude = Math.max(0, Math.abs(current.paidMinor) + deltaMinor);
  if (magnitude === 0) return { paidMinor: 0, paidAt: null };
  const latest = allocationPaidDates.filter(Boolean).sort().at(-1);
  return { paidMinor: sign * magnitude, paidAt: latest ?? current.paidAt ?? null };
}

// ---------------------------------------------------------------------------
// Transakční operace (volat uvnitř db.transaction)
// ---------------------------------------------------------------------------

/** Načte a zamkne (FOR UPDATE) doklad aktivní firmy. */
export async function lockInvoice(
  tx: DbTx,
  companyId: string,
  invoiceId: string,
): Promise<InvoiceRow | undefined> {
  const [inv] = await tx
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.companyId, companyId)))
    .for("update");
  return inv;
}

/** Spočítá čistý součet alokací zamčeného dokladu podle jeho primárního směru (in/out) a nejnovější datum primární úhrady. */
export async function computeInvoiceAllocationSummary(
  tx: DbTx,
  companyId: string,
  invoiceId: string,
  primaryDir: "in" | "out",
): Promise<{ netAllocMinor: number; latestPrimaryPaidAt: string | null }> {
  const [agg] = await tx
    .select({
      netAllocMinor: sql<number>`COALESCE(SUM(CASE WHEN ${payments.direction} = ${primaryDir} THEN ABS(${paymentAllocations.amountMinor}) ELSE -ABS(${paymentAllocations.amountMinor}) END), 0)`.as(
        "net_alloc_minor",
      ),
      latestPrimaryPaidAt: sql<string | null>`MAX(CASE WHEN ${payments.direction} = ${primaryDir} AND ${paymentAllocations.amountMinor} <> 0 THEN ${payments.paidAt} ELSE NULL END)`.as(
        "latest_primary_paid_at",
      ),
    })
    .from(paymentAllocations)
    .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
    .where(and(eq(paymentAllocations.invoiceId, invoiceId), eq(payments.companyId, companyId)));
  return {
    netAllocMinor: Number(agg?.netAllocMinor) || 0,
    latestPrimaryPaidAt: agg?.latestPrimaryPaidAt ?? null,
  };
}

/**
 * Odvodí nealokovaný historický zůstatek (`legacyMinor`) z uloženého `paidMinor` a aktuálního
 * čistého součtu alokací PŘED mutací. Při `paidMinor === 0` vrací 0, aby nikdy nevznikla fantomová úhrada.
 */
export function deriveLegacyUnallocatedMinor(paidMinor: number, netAllocMinorBefore: number): number {
  const absPaid = Math.abs(paidMinor);
  if (absPaid === 0) return 0;
  return Math.max(0, absPaid - netAllocMinorBefore);
}

/**
 * Načte nebo poprvé inicializuje nezávislý nealokovaný historický zůstatek dokladu a jeho datum.
 * Jakmile je uložen v `invoices.legacy_paid_minor`, přežije i přechodné clamped `paidMinor === 0`
 * (např. při stornu příjmu před vratkou) a nikdy nezdědí datum smazané alokace.
 */
export function resolveLegacyPaidSnapshot(
  inv: Pick<InvoiceRow, "paidMinor" | "paidAt" | "legacyPaidMinor" | "legacyPaidAt">,
  netAllocMinorBefore: number,
): { legacyMinor: number; legacyPaidAt: string | null } {
  if (typeof inv.legacyPaidMinor === "number") {
    const legacyMinor = Math.max(0, inv.legacyPaidMinor);
    return {
      legacyMinor,
      legacyPaidAt: legacyMinor > 0 ? (inv.legacyPaidAt ?? null) : null,
    };
  }
  const legacyMinor = deriveLegacyUnallocatedMinor(inv.paidMinor, netAllocMinorBefore);
  return {
    legacyMinor,
    legacyPaidAt: legacyMinor > 0 ? (inv.paidAt ?? null) : null,
  };
}

/**
 * Spočítá přesný stav `paidMinor` / `paidAt` PO mutaci alokací tak, aby zachoval nealokovaný
 * historický zůstatek i jeho původní datum a nikdy nezávisel na pořadí storna či zápisu plateb.
 */
export function computeReconciledPaidState(params: {
  inv: Pick<InvoiceRow, "paidMinor" | "paidAt" | "totalMinor">;
  legacyMinor: number;
  legacyPaidAt?: string | null;
  after: { netAllocMinor: number; latestPrimaryPaidAt: string | null };
}): { paidMinor: number; paidAt: string | null } {
  const nextMagnitude = Math.max(0, params.legacyMinor + params.after.netAllocMinor);
  if (nextMagnitude === 0) {
    return { paidMinor: 0, paidAt: null };
  }
  const sign =
    params.inv.totalMinor < 0 || (params.inv.totalMinor === 0 && params.inv.paidMinor < 0)
      ? -1
      : 1;
  const latest = params.after.latestPrimaryPaidAt;
  const effectiveLegacyDate =
    params.legacyPaidAt !== undefined ? params.legacyPaidAt : params.inv.paidAt;
  let nextPaidAt: string | null;
  if (params.legacyMinor === 0) {
    nextPaidAt = latest ?? null;
  } else if (latest && effectiveLegacyDate) {
    nextPaidAt =
      latest.slice(0, 10) >= effectiveLegacyDate.slice(0, 10) ? latest : effectiveLegacyDate;
  } else {
    nextPaidAt = latest ?? effectiveLegacyDate ?? null;
  }
  return { paidMinor: sign * nextMagnitude, paidAt: nextPaidAt };
}

/** Přepočte uhrazenou částku a datum úhrady zamčeného dokladu po změně alokací. */
export async function applyInvoicePaidDelta(
  tx: DbTx,
  inv: Pick<InvoiceRow, "id" | "paidMinor" | "paidAt" | "totalMinor">,
  deltaMinor: number,
  now = new Date().toISOString(),
) {
  const primaryDir = inv.totalMinor < 0 ? "out" : "in";
  const allocs = await tx
    .select({ paidAt: payments.paidAt })
    .from(paymentAllocations)
    .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
    .where(
      and(
        eq(paymentAllocations.invoiceId, inv.id),
        eq(payments.direction, primaryDir),
        sql`${paymentAllocations.amountMinor} <> 0`,
      ),
    );
  const next = nextPaidState(
    { paidMinor: inv.paidMinor, paidAt: inv.paidAt },
    deltaMinor,
    allocs.map((a) => a.paidAt),
  );
  await tx
    .update(invoices)
    .set({ paidMinor: next.paidMinor, paidAt: next.paidAt, updatedAt: now })
    .where(eq(invoices.id, inv.id));
  return next;
}

/**
 * Vyhledá první VYSTAVENOU (`status === "issued"`) vyúčtovací fakturu k dané zálohové faktuře
 * (jak přes `relatedDocumentId`, tak přes řádky `invoice_advance_deductions.sourceProformaId`).
 * Koncepty (`draft`) ani storna (`cancelled`) zálohu neuzavírají.
 */
export async function findIssuedSettlementForProforma(
  runner: DbTx | typeof db,
  companyId: string,
  proformaId: string,
): Promise<{ id: string; number: string; duzp: string } | null> {
  const [byRelated] = await runner
    .select({ id: invoices.id, number: invoices.number, duzp: invoices.duzp })
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, companyId),
        eq(invoices.docType, "invoice"),
        eq(invoices.status, "issued"),
        eq(invoices.relatedDocumentId, proformaId),
      ),
    )
    .limit(1);
  if (byRelated) return byRelated;

  const [byDeduction] = await runner
    .select({ id: invoices.id, number: invoices.number, duzp: invoices.duzp })
    .from(invoiceAdvanceDeductions)
    .innerJoin(invoices, eq(invoiceAdvanceDeductions.invoiceId, invoices.id))
    .where(
      and(
        eq(invoiceAdvanceDeductions.companyId, companyId),
        eq(invoices.companyId, companyId),
        eq(invoiceAdvanceDeductions.sourceProformaId, proformaId),
        eq(invoices.status, "issued"),
      ),
    )
    .limit(1);
  return byDeduction ?? null;
}

/**
 * Ověří pod zámkem zálohové faktury, že k ní neexistuje žádná vystavená (`status === "issued"`)
 * vyúčtovací faktura — chrání i před staršími/importovanými zálohami s quoteStatus="open",
 * aniž by blokovala zálohu kvůli pouhému konceptu vyúčtování.
 */
export async function assertProformaNotSettled(
  tx: DbTx,
  companyId: string,
  invoice: Pick<InvoiceRow, "id" | "docType" | "quoteStatus">,
) {
  if (invoice.docType !== "proforma") return;
  const activeSettlement = await findIssuedSettlementForProforma(tx, companyId, invoice.id);
  if (activeSettlement) {
    throw new SettlementError(
      `Zálohová faktura již byla vyúčtována fakturou č. ${activeSettlement.number} — další úhradu zapište ke konečné faktuře.`,
      409,
    );
  }
}

/**
 * Zapíše úhradu + alokaci k zamčenému dokladu a přepočte jej. Volající musí předem
 * ověřit způsobilost a strop (`invoicePaymentEligibility` / `checkBankPairing`).
 * `paymentAmountMinor` může být vyšší než alokace (přeplatek z banky zůstává na úhradě).
 */
export async function recordInvoicePayment(
  tx: DbTx,
  params: {
    companyId: string;
    invoice: InvoiceRow;
    allocMinor: number;
    paymentAmountMinor?: number;
    currency: string;
    paidAt: string;
    method: string;
    /** Okolnost platby (terminal | online | on_site). */
    channel?: string | null;
    /** Výslovná volba „podléhá EET“; bez ní výchozí hodnota podle způsobu úhrady. */
    subjectToEet?: boolean | null;
    variableSymbol: string;
    note: string;
    now?: string;
  },
) {
  const channel = params.channel || null;
  const channelError = validatePaymentChannel(params.method, channel);
  if (channelError) throw new SettlementError(channelError);
  const eet = resolveSubjectToEet(
    params.subjectToEet,
    defaultSubjectToEet({ method: params.method, channel, date: params.paidAt }),
    params.paidAt,
  );
  if (!eet.ok) throw new SettlementError(eet.error);
  await assertProformaNotSettled(tx, params.companyId, params.invoice);
  const now = params.now ?? new Date().toISOString();
  const primaryDir = params.invoice.totalMinor < 0 ? "out" : "in";
  const before = await computeInvoiceAllocationSummary(
    tx,
    params.companyId,
    params.invoice.id,
    primaryDir,
  );
  const legacy = resolveLegacyPaidSnapshot(params.invoice, before.netAllocMinor);

  const paymentId = crypto.randomUUID();
  await tx.insert(payments).values({
    id: paymentId,
    companyId: params.companyId,
    // Úhrada dobropisu (záporný doklad) je odchozí platba.
    direction: primaryDir,
    amountMinor: params.paymentAmountMinor ?? params.allocMinor,
    currency: normalizeCurrency(params.currency),
    paidAt: params.paidAt,
    method: params.method,
    channel,
    subjectToEet: eet.value,
    variableSymbol: params.variableSymbol,
    originInvoiceId: params.invoice.id,
    counterpartySnapshotJson: params.invoice.customerSnapshotJson ?? "",
    note: params.note,
    createdAt: now,
  });
  await tx.insert(paymentAllocations).values({
    id: crypto.randomUUID(),
    paymentId,
    invoiceId: params.invoice.id,
    amountMinor: params.allocMinor,
    createdAt: now,
  });
  const after = await computeInvoiceAllocationSummary(
    tx,
    params.companyId,
    params.invoice.id,
    primaryDir,
  );
  const summary = computeReconciledPaidState({
    inv: params.invoice,
    legacyMinor: legacy.legacyMinor,
    legacyPaidAt: legacy.legacyPaidAt,
    after,
  });
  await tx
    .update(invoices)
    .set({
      paidMinor: summary.paidMinor,
      paidAt: summary.paidAt,
      legacyPaidMinor: legacy.legacyMinor,
      legacyPaidAt: legacy.legacyPaidAt,
      updatedAt: now,
    })
    .where(and(eq(invoices.id, params.invoice.id), eq(invoices.companyId, params.companyId)));
  return { paymentId, channel, subjectToEet: eet.value, ...summary };
}

/**
 * Zruší úhradu firmy: smaže ji i se všemi alokacemi, přepočte KAŽDÝ doklad, ke kterému
 * byla alokována, a vrátí navázané bankovní pohyby do stavu „nespárováno“.
 * Vrací nový stav přepočtených dokladů (podle id).
 */
export async function reverseInvoicePayment(
  tx: DbTx,
  companyId: string,
  paymentId: string,
  now = new Date().toISOString(),
  actor: { userId?: string | null; label?: string } = {},
) {
  // Jednotné pořadí zámků (sdílené s vystavením daňového dokladu k záloze):
  // nejprve zamkneme dotčené faktury (vzestupně podle ID), pak teprve řádek platby.
  // Tím zamezíme deadlockům i souběhu mezi smazáním platby a vystavením DD k téže platbě.
  const preAllocs = await tx
    .select({ invoiceId: paymentAllocations.invoiceId })
    .from(paymentAllocations)
    .where(eq(paymentAllocations.paymentId, paymentId));
  const preInvoiceIds = [...new Set(preAllocs.map((a) => a.invoiceId))].sort();

  const locked =
    preInvoiceIds.length > 0
      ? await tx
          .select()
          .from(invoices)
          .where(and(inArray(invoices.id, preInvoiceIds), eq(invoices.companyId, companyId)))
          .orderBy(asc(invoices.id))
          .for("update")
      : [];

  const [payment] = await tx
    .select()
    .from(payments)
    .where(and(eq(payments.id, paymentId), eq(payments.companyId, companyId)))
    .for("update");
  if (!payment) throw new SettlementError("Úhrada nenalezena.", 404);

  const allocs = await tx
    .select({ invoiceId: paymentAllocations.invoiceId, amountMinor: paymentAllocations.amountMinor })
    .from(paymentAllocations)
    .where(eq(paymentAllocations.paymentId, paymentId));

  const deltaByInvoice = new Map<string, number>();
  for (const a of allocs) {
    deltaByInvoice.set(a.invoiceId, (deltaByInvoice.get(a.invoiceId) ?? 0) + a.amountMinor);
  }
  const invoiceIds = [...deltaByInvoice.keys()].sort();
  const lockedIds = new Set(locked.map((inv) => inv.id));
  if (
    lockedIds.size !== invoiceIds.length ||
    invoiceIds.some((id) => !lockedIds.has(id)) ||
    locked.some((inv) => inv.companyId !== companyId)
  ) {
    throw new SettlementError("Úhrada je alokována k dokladu jiné firmy nebo se doklad mezitím změnil.", 409);
  }

  // Kontrola závislých dokladů až PO získání zámků nad fakturou i platbou!
  // Nelze smazat / odpárovat úhradu, ke které byl vystaven platný daňový doklad k přijaté platbě (§ 20a ZDPH)
  const [dependentTaxDoc] = await tx
    .select({ id: invoices.id, number: invoices.number })
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, companyId),
        eq(invoices.sourcePaymentId, paymentId),
        sql`${invoices.status} <> 'cancelled'`,
      ),
    )
    .limit(1);
  if (dependentTaxDoc) {
    throw new SettlementError(
      `K této úhradě existuje daňový doklad k přijaté platbě č. ${dependentTaxDoc.number}. Nejprve jej stornujte nebo vystavte dobropis.`,
      409,
    );
  }

  // Nelze smazat / odpárovat úhradu zálohové faktury, ke které už existuje VYSTAVENÁ
  // vyúčtovací faktura NEBO by po smazání zůstaly nepokryté daňové doklady k přijaté platbě
  // (včetně historických nenavázaných DD bez `sourcePaymentId`, § 20a ZDPH).
  const lockedProformas = locked.filter((inv) => inv.docType === "proforma");
  for (const pf of lockedProformas) {
    const pfId = pf.id;
    const issuedSettlement = await findIssuedSettlementForProforma(tx, companyId, pfId);
    if (issuedSettlement) {
      throw new SettlementError(
        `Zálohová faktura již byla vyúčtována fakturou č. ${issuedSettlement.number}. Úhradu zálohy nelze odebrat — nejprve stornujte vyúčtovací fakturu nebo vystavte dobropis.`,
        409,
      );
    }
    const activeTaxDocs = await tx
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
          eq(invoices.companyId, companyId),
          eq(invoices.relatedDocumentId, pfId),
          eq(invoices.docType, "tax_document"),
          eq(invoices.status, "issued"),
        ),
      )
      .orderBy(asc(invoices.duzp), asc(invoices.createdAt));
    if (activeTaxDocs.length > 0 && payment.direction === "in") {
      const remainingInAllocs = await tx
        .select({
          paymentId: paymentAllocations.paymentId,
          amountMinor: paymentAllocations.amountMinor,
          paidAt: payments.paidAt,
        })
        .from(paymentAllocations)
        .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
        .where(
          and(
            eq(paymentAllocations.invoiceId, pfId),
            eq(payments.companyId, companyId),
            eq(payments.direction, "in"),
            ne(paymentAllocations.paymentId, paymentId),
          ),
        )
        .orderBy(asc(payments.paidAt), asc(paymentAllocations.createdAt));

      const beforePf = await computeInvoiceAllocationSummary(tx, companyId, pfId, "in");
      const pfLegacy = resolveLegacyPaidSnapshot(pf, beforePf.netAllocMinor);
      const slotsForCheck =
        pfLegacy.legacyMinor > 0 && pfLegacy.legacyPaidAt
          ? [
              ...remainingInAllocs,
              {
                paymentId: `legacy:${pfId}`,
                amountMinor: pfLegacy.legacyMinor,
                paidAt: pfLegacy.legacyPaidAt,
              },
            ]
          : remainingInAllocs;

      const tdIdsMissingSnap = activeTaxDocs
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
      const projected = reconcileProformaTaxDocsToSlots(
        slotsForCheck,
        activeTaxDocs.map((td) => ({
          sourcePaymentId: td.sourcePaymentId,
          duzp: td.duzp,
          totalMinor: resolveTaxDocumentGrossMinor(td, tdItemsByInv.get(td.id)),
          number: td.number,
        })),
      );
      if (!projected.ok) {
        throw new SettlementError(
          `Úhradu zálohové faktury nelze odebrat: po jejím zrušení by zůstal nepokrytý daňový doklad k přijaté platbě (${projected.error})`,
          409,
        );
      }
    }
  }

  const bankMovements = await tx.select().from(bankTransactions).where(and(
    eq(bankTransactions.paymentId, paymentId), eq(bankTransactions.companyId, companyId),
  ));
  for (const movement of bankMovements) {
    await auditBank(tx, companyId, movement.id, "payment_reversed", "settlement", { payment, allocations: allocs });
  }

  await tx
    .update(bankTransactions)
    .set({
      matchStatus: "unmatched",
      manualOnly: true,
      matchedInvoiceId: null,
      matchedPurchaseId: null,
      paymentId: null,
    })
    .where(
      and(eq(bankTransactions.paymentId, paymentId), eq(bankTransactions.companyId, companyId)),
    );

  // Snímek nezávislého historického zůstatku PŘED smazáním platby: zachová jej i přes
  // přechodné clamped paidMinor=0 a uchová jeho vlastní datum (nikdy nezdědí datum smazané alokace).
  const legacyByInvoice = new Map<string, { legacyMinor: number; legacyPaidAt: string | null }>();
  for (const inv of locked) {
    const primaryDir = inv.totalMinor < 0 ? "out" : "in";
    const before = await computeInvoiceAllocationSummary(tx, companyId, inv.id, primaryDir);
    legacyByInvoice.set(inv.id, resolveLegacyPaidSnapshot(inv, before.netAllocMinor));
  }

  // Úhrada podléhající EET mohla být zaevidovaná mimo Manymi: po smazání zůstane aspoň v auditní stopě.
  if (payment.subjectToEet) {
    await tx.insert(documentAuditEvents).values({
      id: crypto.randomUUID(),
      companyId,
      docKind: "invoice",
      documentId: payment.originInvoiceId ?? invoiceIds[0] ?? paymentId,
      action: "eet_payment_removed",
      actorUserId: actor.userId ?? null,
      actorLabel: actor.label ?? "settlement",
      detailJson: JSON.stringify({
        paymentId,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        paidAt: payment.paidAt,
        method: payment.method,
        channel: payment.channel,
      }),
      createdAt: now,
    });
  }

  // Alokace se smažou kaskádou (payment_allocations.payment_id ON DELETE CASCADE).
  await tx.delete(payments).where(and(eq(payments.id, paymentId), eq(payments.companyId, companyId)));

  const summaries = new Map<string, { paidMinor: number; paidAt: string | null }>();
  for (const inv of locked) {
    const primaryDir = inv.totalMinor < 0 ? "out" : "in";
    const after = await computeInvoiceAllocationSummary(tx, companyId, inv.id, primaryDir);
    const legacy = legacyByInvoice.get(inv.id) ?? { legacyMinor: 0, legacyPaidAt: null };
    const next = computeReconciledPaidState({
      inv,
      legacyMinor: legacy.legacyMinor,
      legacyPaidAt: legacy.legacyPaidAt,
      after,
    });
    await tx
      .update(invoices)
      .set({
        paidMinor: next.paidMinor,
        paidAt: next.paidAt,
        legacyPaidMinor: legacy.legacyMinor,
        legacyPaidAt: legacy.legacyPaidAt,
        updatedAt: now,
      })
      .where(and(eq(invoices.id, inv.id), eq(invoices.companyId, companyId)));
    summaries.set(inv.id, next);
  }
  return { payment, summaries };
}

/**
 * Pokud má přijatý doklad (nákup) neevidovaný historický zůstatek v `paidMinor` (např. z importu
 * bez řádků v `payments`), zhmotní jej jako datovanou platbu k původnímu `paidAt` ještě PŘED
 * zapsáním nové platby, aby posun `purchases.paidAt` na novější den nikdy nepřesunul historickou
 * hotovostní úhradu na jiný kalendářní den (§ 4 zákona č. 254/2004 Sb.).
 */
export async function materializeLegacyPurchasePaymentIfNeeded(
  tx: DbTx,
  companyId: string,
  p: {
    id: string;
    number: string;
    paidMinor: number;
    paidAt: string | null;
    issueDate: string;
    currency: string;
    paymentMethod: string;
    variableSymbol: string;
  },
  now: string,
) {
  if (p.paidMinor <= 0) return;
  const [sumRow] = await tx
    .select({
      total: sql<number>`COALESCE(SUM(${payments.amountMinor}), 0)`.as("total"),
    })
    .from(payments)
    .where(and(eq(payments.companyId, companyId), eq(payments.purchaseId, p.id)));
  const recorded = Number(sumRow?.total) || 0;
  const legacyRemainder = p.paidMinor - recorded;
  if (legacyRemainder > 0) {
    await tx.insert(payments).values({
      id: crypto.randomUUID(),
      companyId,
      direction: "out",
      amountMinor: legacyRemainder,
      currency: normalizeCurrency(p.currency),
      paidAt: (p.paidAt || p.issueDate).slice(0, 10),
      method: p.paymentMethod || "bank_transfer",
      variableSymbol: p.variableSymbol,
      purchaseId: p.id,
      note: `Historická úhrada přijatého dokladu ${p.number}`,
      createdAt: now,
    });
  }
}
