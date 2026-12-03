/**
 * Úhrady dokladů: čistá pravidla (způsobilost dokladu, strop alokace, párování bankovních
 * pohybů) a sdílené transakční operace pro zápis / zrušení úhrady.
 *
 * Databázové funkce přijímají vždy transakci (`tx`) — volající je musí spustit uvnitř
 * `db.transaction(...)`, aby úhrada, alokace a přepočet dokladu proběhly atomicky.
 */

import crypto from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { db } from "@/db";
import { bankTransactions, invoices, paymentAllocations, payments } from "@/db/schema";
import { auditBank } from "@/lib/bank-audit";
import { isRealIsoDate } from "./czech";
import { formatCzk } from "./money";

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
  const remainingMinor = documentRemainingMinor(inv);
  if (remainingMinor <= 0) {
    return { ok: false, error: "Doklad je již plně uhrazen." };
  }
  return { ok: true, remainingMinor };
}

/** Lze k přijatému dokladu (nákupu) zapsat (další) úhradu? */
export function purchasePaymentEligibility(p: {
  totalMinor: number;
  paidMinor: number;
}): EligibilityResult {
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

/** Přepočte uhrazenou částku a datum úhrady zamčeného dokladu po změně alokací. */
export async function applyInvoicePaidDelta(
  tx: DbTx,
  inv: Pick<InvoiceRow, "id" | "paidMinor" | "paidAt">,
  deltaMinor: number,
  now = new Date().toISOString(),
) {
  const allocs = await tx
    .select({ paidAt: payments.paidAt })
    .from(paymentAllocations)
    .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
    .where(eq(paymentAllocations.invoiceId, inv.id));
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
    variableSymbol: string;
    note: string;
    now?: string;
  },
) {
  const now = params.now ?? new Date().toISOString();
  const paymentId = crypto.randomUUID();
  await tx.insert(payments).values({
    id: paymentId,
    companyId: params.companyId,
    // Úhrada dobropisu (záporný doklad) je odchozí platba.
    direction: params.invoice.totalMinor < 0 ? "out" : "in",
    amountMinor: params.paymentAmountMinor ?? params.allocMinor,
    currency: normalizeCurrency(params.currency),
    paidAt: params.paidAt,
    method: params.method,
    variableSymbol: params.variableSymbol,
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
  const summary = await applyInvoicePaidDelta(tx, params.invoice, params.allocMinor, now);
  return { paymentId, ...summary };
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
) {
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

  // Zamknout dotčené doklady ve stálém pořadí (prevence deadlocku).
  const locked =
    invoiceIds.length > 0
      ? await tx
          .select()
          .from(invoices)
          .where(and(inArray(invoices.id, invoiceIds), eq(invoices.companyId, companyId)))
          .orderBy(asc(invoices.id))
          .for("update")
      : [];
  if (locked.some((inv) => inv.companyId !== companyId)) {
    throw new SettlementError("Úhrada je alokována k dokladu jiné firmy.", 409);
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

  // Alokace se smažou kaskádou (payment_allocations.payment_id ON DELETE CASCADE).
  await tx.delete(payments).where(and(eq(payments.id, paymentId), eq(payments.companyId, companyId)));

  const summaries = new Map<string, { paidMinor: number; paidAt: string | null }>();
  for (const inv of locked) {
    summaries.set(inv.id, await applyInvoicePaidDelta(tx, inv, -(deltaByInvoice.get(inv.id) ?? 0), now));
  }
  return { payment, summaries };
}
