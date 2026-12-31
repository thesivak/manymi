import crypto from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  bankAccounts,
  bankAuditEvents,
  bankTransactions,
  bankImportReceipts,
  contacts,
  invoiceAdvanceDeductions,
  invoices,
  paymentAllocations,
  payments,
  purchases,
} from "@/db/schema";
import { auditBank } from "./bank-audit";
import { type LinkablePayment, normalizeBankAccount, normalizeVs, suggestBankMatch } from "./domain/bank-matching";
import type { ParsedBankRow } from "./domain/bank-and-inbox";
import {
  type DbTx,
  SettlementError,
  checkBankPairing,
  normalizeCurrency,
  lockInvoice,
  nextPaidState,
  recordInvoicePayment,
  reverseInvoicePayment,
} from "./domain/settlement";

/** Serializes ingestion and bank matching for one company, including empty candidate sets. */
export async function lockCompanyBank(tx: DbTx, companyId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`bank:${companyId}`}, 0))`);
}

export async function loadMatchDocuments(tx: DbTx | typeof db, companyId: string, lock = false) {
  const query = tx.select().from(invoices)
    .where(and(eq(invoices.companyId, companyId), eq(invoices.status, "issued")))
    .orderBy(asc(invoices.id));
  const docs = await (lock ? query.for("update") : query);
  // Vyúčtované zálohové faktury (ke kterým již byla VYSTAVENA konečná faktura — přes relatedDocumentId
  // i přes invoice_advance_deductions.sourceProformaId) se nesmí nabízet k bankovnímu párování.
  const settledProformaIds = new Set(
    docs
      .filter((d) => d.docType === "invoice" && d.relatedDocumentId)
      .map((d) => d.relatedDocumentId as string),
  );
  const deductionLinks = await tx
    .select({ sourceProformaId: invoiceAdvanceDeductions.sourceProformaId })
    .from(invoiceAdvanceDeductions)
    .innerJoin(invoices, eq(invoiceAdvanceDeductions.invoiceId, invoices.id))
    .where(
      and(
        eq(invoiceAdvanceDeductions.companyId, companyId),
        eq(invoices.companyId, companyId),
        eq(invoices.status, "issued"),
      ),
    );
  for (const row of deductionLinks) {
    if (row.sourceProformaId) settledProformaIds.add(row.sourceProformaId);
  }
  const people = await tx.select({ id: contacts.id, bankAccount: contacts.bankAccount })
    .from(contacts).where(eq(contacts.companyId, companyId));
  const accounts = new Map(people.map((p) => [p.id, p.bankAccount]));
  return docs
    .filter((doc) => !(doc.docType === "proforma" && (settledProformaIds.has(doc.id) || doc.quoteStatus === "converted")))
    .map((doc) => ({ ...doc, counterpartyAccount: accounts.get(doc.contactId ?? "") ?? "" }));
}

/** Volba uživatele při ručním spárování; bez ní jde o běžný převod s výchozím příznakem EET. */
export interface BankPaymentChoice {
  channel?: string | null;
  subjectToEet?: boolean | null;
}

/** Caller holds the company lock; selection, row locks and settlement share one transaction. */
export async function pairBankInvoice(tx: DbTx, companyId: string, transactionId: string, actor: string, requestedInvoiceId?: string, documents?: Awaited<ReturnType<typeof loadMatchDocuments>>, choice: BankPaymentChoice = {}) {
  const [movement] = await tx.select().from(bankTransactions)
    .where(and(eq(bankTransactions.id, transactionId), eq(bankTransactions.companyId, companyId))).for("update");
  if (!movement) throw new SettlementError("Bankovní pohyb nenalezen.", 404);
  if (movement.matchStatus !== "unmatched" || movement.paymentId) {
    if (!requestedInvoiceId) return null;
    throw new SettlementError("Bankovní pohyb je již spárovaný nebo ignorovaný.", 409);
  }
  if (!requestedInvoiceId && (movement.manualOnly || movement.possibleDuplicate || movement.direction !== "credit")) return null;
  let invoiceId = requestedInvoiceId;
  let reason = "Ruční výběr dokladu";
  if (!invoiceId) {
    const decision = suggestBankMatch(movement, documents ?? await loadMatchDocuments(tx, companyId, true));
    if (!decision.invoiceId) return null;
    invoiceId = decision.invoiceId;
    reason = decision.reason;
  }
  const invoice = await lockInvoice(tx, companyId, invoiceId);
  if (!invoice) throw new SettlementError("Faktura nenalezena.", 404);
  const check = checkBankPairing(movement, { kind: "invoice", ...invoice });
  if (!check.ok) {
    if (!requestedInvoiceId) return null;
    throw new SettlementError(check.error, 409);
  }
  let result: Awaited<ReturnType<typeof recordInvoicePayment>>;
  try {
    result = await recordInvoicePayment(tx, {
      companyId, invoice, allocMinor: check.allocMinor, paymentAmountMinor: movement.amountMinor,
      currency: movement.currency, paidAt: movement.bookedAt, method: "bank_transfer",
      channel: choice.channel, subjectToEet: choice.subjectToEet,
      variableSymbol: movement.variableSymbol || invoice.variableSymbol,
      note: `Bankovní pohyb ${movement.id}: ${reason}`, now: new Date().toISOString(),
    });
  } catch (err) {
    // Na automatické cestě (hromadný import výpisu / ČS notifikace) neshazujeme celý import kvůli jednomu nezpůsobilému dokladu.
    if (!requestedInvoiceId && err instanceof SettlementError) return null;
    throw err;
  }
  await tx.update(bankTransactions).set({ matchStatus: "matched", matchedInvoiceId: invoice.id, matchedPurchaseId: null, paymentId: result.paymentId })
    .where(and(eq(bankTransactions.id, movement.id), eq(bankTransactions.companyId, companyId)));
  await auditBank(tx, companyId, movement.id, requestedInvoiceId ? "matched_manual" : "matched_auto", actor, {
    invoiceId: invoice.id, invoiceNumber: invoice.number, paymentId: result.paymentId,
    amountMinor: movement.amountMinor, allocatedMinor: check.allocMinor,
    excessMinor: movement.amountMinor - check.allocMinor, currency: movement.currency, reason,
  });
  if (documents) {
    const cached = documents.find((doc) => doc.id === invoice.id);
    if (cached) cached.paidMinor = invoice.paidMinor + check.allocMinor;
  }
  return { paymentId: result.paymentId, allocMinor: check.allocMinor };
}

export async function autoMatchCompany(companyId: string, actor: string) {
  return db.transaction(async (tx) => {
    await lockCompanyBank(tx, companyId);
    const movements = await tx.select().from(bankTransactions).where(and(
      eq(bankTransactions.companyId, companyId), eq(bankTransactions.matchStatus, "unmatched"), eq(bankTransactions.direction, "credit"),
    )).orderBy(asc(bankTransactions.bookedAt), asc(bankTransactions.id));
    const documents = await loadMatchDocuments(tx, companyId, true);
    let matchedCount = 0;
    for (const movement of movements) {
      if (await pairBankInvoice(tx, companyId, movement.id, actor, undefined, documents)) matchedCount++;
    }
    return matchedCount;
  });
}

/**
 * Příchozí bankovní úhrady zapsané ručně (bez bankovního pohybu), na které lze napojit
 * později doručený pohyb — typicky doklad „označený jako zaplacený“ dřív, než přišlo oznámení z banky.
 */
export async function loadLinkablePayments(tx: DbTx | typeof db, companyId: string): Promise<LinkablePayment[]> {
  const rows = await tx
    .select({
      id: payments.id, amountMinor: payments.amountMinor, currency: payments.currency,
      paidAt: payments.paidAt, variableSymbol: payments.variableSymbol, invoiceNumber: invoices.number,
    })
    .from(payments)
    .leftJoin(bankTransactions, and(eq(bankTransactions.paymentId, payments.id), eq(bankTransactions.companyId, companyId)))
    .leftJoin(paymentAllocations, eq(paymentAllocations.paymentId, payments.id))
    .leftJoin(invoices, and(eq(invoices.id, paymentAllocations.invoiceId), eq(invoices.companyId, companyId)))
    .where(and(
      eq(payments.companyId, companyId), eq(payments.direction, "in"),
      eq(payments.method, "bank_transfer"), isNull(bankTransactions.id),
    ))
    .orderBy(asc(payments.id));
  const byId = new Map<string, LinkablePayment & { numbers: string[] }>();
  for (const row of rows) {
    const entry = byId.get(row.id) ?? { ...row, currency: normalizeCurrency(row.currency), label: "", numbers: [] };
    if (row.invoiceNumber && !entry.numbers.includes(row.invoiceNumber)) entry.numbers.push(row.invoiceNumber);
    byId.set(row.id, entry);
  }
  return [...byId.values()].map(({ numbers, ...p }) => ({
    id: p.id, amountMinor: p.amountMinor, currency: p.currency, paidAt: p.paidAt, variableSymbol: p.variableSymbol,
    label: numbers.join(", ") || "Úhrada bez dokladu",
  }));
}

/** Zamkne nespárovaný pohyb firmy (volající drží zámek banky firmy). */
async function lockOpenMovement(tx: DbTx, companyId: string, transactionId: string) {
  const [movement] = await tx.select().from(bankTransactions)
    .where(and(eq(bankTransactions.id, transactionId), eq(bankTransactions.companyId, companyId))).for("update");
  if (!movement) throw new SettlementError("Bankovní pohyb nenalezen.", 404);
  if (movement.matchStatus !== "unmatched" || movement.paymentId) {
    throw new SettlementError("Bankovní pohyb je již spárovaný nebo ignorovaný.", 409);
  }
  return movement;
}

/**
 * Napojí nespárovaný příchozí pohyb na už existující úhradu (stejná částka a měna).
 * Nevzniká nová úhrada, doklad se tedy nezaplatí dvakrát.
 */
export async function linkBankPayment(companyId: string, transactionId: string, paymentId: string, actor: string) {
  return db.transaction(async (tx) => {
    await lockCompanyBank(tx, companyId);
    const movement = await lockOpenMovement(tx, companyId, transactionId);
    if (movement.direction !== "credit") throw new SettlementError("Na úhradu lze napojit jen příchozí platbu.", 409);
    const [payment] = await tx.select().from(payments)
      .where(and(eq(payments.id, paymentId), eq(payments.companyId, companyId))).for("update");
    if (!payment || payment.direction !== "in") throw new SettlementError("Úhrada nenalezena.", 404);
    if (payment.method !== "bank_transfer") throw new SettlementError("Na bankovní pohyb lze napojit jen úhradu převodem.", 409);
    const [taken] = await tx.select({ id: bankTransactions.id }).from(bankTransactions)
      .where(and(eq(bankTransactions.paymentId, payment.id), eq(bankTransactions.companyId, companyId))).limit(1);
    if (taken) throw new SettlementError("Úhrada je už napojená na jiný bankovní pohyb.", 409);
    if (payment.amountMinor !== movement.amountMinor || normalizeCurrency(payment.currency) !== normalizeCurrency(movement.currency)) {
      throw new SettlementError("Částka nebo měna úhrady neodpovídá bankovnímu pohybu.", 409);
    }
    const allocs = await tx.select({ invoiceId: paymentAllocations.invoiceId }).from(paymentAllocations)
      .where(eq(paymentAllocations.paymentId, payment.id));
    const invoiceIds = [...new Set(allocs.map((a) => a.invoiceId))];
    const matchedInvoiceId = invoiceIds.length === 1 ? invoiceIds[0] : payment.originInvoiceId;
    await tx.update(bankTransactions)
      .set({ matchStatus: "matched", matchedInvoiceId, matchedPurchaseId: null, paymentId: payment.id })
      .where(and(eq(bankTransactions.id, movement.id), eq(bankTransactions.companyId, companyId)));
    await auditBank(tx, companyId, movement.id, "linked_payment", actor, {
      paymentId: payment.id, invoiceIds, amountMinor: movement.amountMinor, currency: movement.currency,
      paymentPaidAt: payment.paidAt, bookedAt: movement.bookedAt,
    });
    return { paymentId: payment.id };
  });
}

/** Označí pohyb jako ignorovaný (např. vlastní převod, vklad, platba bez dokladu). Vrací se přes „unpair“. */
export async function ignoreBankTransaction(companyId: string, transactionId: string, actor: string) {
  return db.transaction(async (tx) => {
    await lockCompanyBank(tx, companyId);
    const movement = await lockOpenMovement(tx, companyId, transactionId);
    await tx.update(bankTransactions).set({ matchStatus: "ignored" })
      .where(and(eq(bankTransactions.id, movement.id), eq(bankTransactions.companyId, companyId)));
    await auditBank(tx, companyId, movement.id, "ignored", actor, { amountMinor: movement.amountMinor, currency: movement.currency });
  });
}

/** Cross-source fingerprint excludes human names, notes and source-specific IDs. */
export function bankImportKey(account: string, row: ParsedBankRow) {
  return crypto.createHash("sha256").update(JSON.stringify([
    normalizeBankAccount(account), row.bookedAt, row.direction, row.amountMinor,
    row.currency.toUpperCase(), normalizeVs(row.variableSymbol),
    normalizeBankAccount(row.counterpartyAccount) || row.counterpartyAccount.trim(),
  ])).digest("hex");
}

export async function ingestBankRows(input: {
  companyId: string; bankAccountId?: string; creditedAccount?: string;
  rows: ParsedBankRow[]; source: "csv" | "csas_email"; sourceId?: string; actor: string;
}) {
  return db.transaction(async (tx) => {
    await lockCompanyBank(tx, input.companyId);
    const accounts = await tx.select().from(bankAccounts).where(eq(bankAccounts.companyId, input.companyId));
    const credited = input.creditedAccount ? normalizeBankAccount(input.creditedAccount) : "";
    const matches = accounts.filter((a) => input.bankAccountId ? a.id === input.bankAccountId :
      Boolean(credited && (normalizeBankAccount(a.accountNumber, a.bankCode) === credited || normalizeBankAccount(a.iban) === credited)));
    if (!matches.length) throw new SettlementError("Účet příjemce nepatří této firmě.", 404);
    if (matches.length !== 1) throw new SettlementError("Účet příjemce není jednoznačně nastaven u této firmy.", 422);
    const account = matches[0];
    const domesticIdentity = normalizeBankAccount(account.accountNumber, account.bankCode);
    const ibanIdentity = normalizeBankAccount(account.iban);
    if (domesticIdentity && ibanIdentity && domesticIdentity !== ibanIdentity) {
      throw new SettlementError("Číslo účtu a IBAN v nastavení firmy se neshodují.", 422);
    }
    const identity = domesticIdentity || ibanIdentity;
    if (!identity || (credited && credited !== identity)) throw new SettlementError("Účet příjemce neodpovídá účtu firmy.", 422);
    let imported = 0, duplicates = 0, matchedCount = 0;
    const documents = input.rows.some((row) => row.direction === "credit") ? await loadMatchDocuments(tx, input.companyId, true) : [];
    const batchKey = crypto.createHash("sha256").update(JSON.stringify(input.rows)).digest("hex");
    const seen = new Set<string>();
    for (const [ordinal, row] of input.rows.entries()) {
      const importKey = bankImportKey(identity, row);
      const coreKey = bankImportKey(identity, { ...row, counterpartyAccount: "" });
      const counterpartyAccount = normalizeBankAccount(row.counterpartyAccount) || row.counterpartyAccount.trim();
      const repeatedInBatch = seen.has(importKey);
      seen.add(importKey);
      const sourceKey = input.sourceId ? `${input.source}:${input.sourceId}` : input.source === "csv" ? `csv:${batchKey}:${ordinal}` : null;
      const identityKeys = [`fingerprint:${importKey}`, ...(sourceKey ? [`source:${sourceKey}`] : [])];
      const receipts = await tx.select().from(bankImportReceipts).where(and(
        eq(bankImportReceipts.companyId, input.companyId),
        or(
          ...identityKeys.map((key) => eq(bankImportReceipts.identityKey, key)),
          and(eq(bankImportReceipts.coreKey, coreKey), counterpartyAccount
            ? eq(bankImportReceipts.counterpartyAccount, "") : sql`true`),
        ),
      ));
      if (receipts.some((receipt) => receipt.identityKey === `source:${sourceKey}` && receipt.fingerprint !== importKey)) {
        throw new SettlementError("Stejné ID zprávy obsahuje jinou platbu.", 409);
      }
      // Also recognize pre-feature movements with a known credited account. Never guess a null account.
      const legacy = receipts.length ? [] : await tx.select().from(bankTransactions).where(and(
        eq(bankTransactions.companyId, input.companyId), eq(bankTransactions.bankAccountId, account.id),
        eq(bankTransactions.bookedAt, row.bookedAt), eq(bankTransactions.amountMinor, row.amountMinor),
      ));
      const existing = legacy.find((movement) => {
        const other = movement as ParsedBankRow;
        const otherAccount = normalizeBankAccount(other.counterpartyAccount) || other.counterpartyAccount.trim();
        return bankImportKey(identity, { ...other, counterpartyAccount: "" }) === coreKey &&
          (!counterpartyAccount || !otherAccount || counterpartyAccount === otherAccount);
      });
      const receiptFor = async (transactionId: string) => {
        await tx.insert(bankImportReceipts).values(identityKeys.map((identityKey) => ({
          id: crypto.randomUUID(), companyId: input.companyId, identityKey, fingerprint: importKey,
          transactionId, coreKey, counterpartyAccount, createdAt: new Date().toISOString(),
        }))).onConflictDoNothing();
      };
      if ((!repeatedInBatch && (receipts.length || existing)) || receipts.some((r) => r.identityKey === `source:${sourceKey}`)) {
        await receiptFor(receipts[0]?.transactionId ?? existing!.id);
        duplicates++;
        // A replay never recreates a payment, even after a deliberate unpair or deletion.
        continue;
      }
      const nearby = await tx.select().from(bankTransactions).where(and(
        eq(bankTransactions.companyId, input.companyId), eq(bankTransactions.bankAccountId, account.id),
        eq(bankTransactions.direction, row.direction), eq(bankTransactions.amountMinor, row.amountMinor),
        eq(bankTransactions.currency, row.currency),
        sql`abs(${bankTransactions.bookedAt}::date - ${row.bookedAt}::date) <= 3`,
      ));
      const possibleDuplicate = repeatedInBatch || nearby.some((other) => {
        const otherAccount = normalizeBankAccount(other.counterpartyAccount) || other.counterpartyAccount.trim();
        return normalizeVs(other.variableSymbol) === normalizeVs(row.variableSymbol) &&
          (!counterpartyAccount || !otherAccount || counterpartyAccount === otherAccount);
      });
      const id = crypto.randomUUID();
      await tx.insert(bankTransactions).values({
        id, companyId: input.companyId, bankAccountId: account.id, ...row,
        importKey: possibleDuplicate ? null : importKey, possibleDuplicate, manualOnly: possibleDuplicate, sourceKey, source: input.source, createdAt: new Date().toISOString(),
      });
      if (possibleDuplicate) {
        if (sourceKey) await tx.insert(bankImportReceipts).values({ id: crypto.randomUUID(), companyId: input.companyId,
          identityKey: `source:${sourceKey}`, fingerprint: importKey, transactionId: id, coreKey, counterpartyAccount, createdAt: new Date().toISOString() }).onConflictDoNothing();
      } else await receiptFor(id);
      await auditBank(tx, input.companyId, id, "imported", input.actor, { source: input.source, sourceKey, importKey, creditedAccount: identity, ...row });
      imported++;
      if (await pairBankInvoice(tx, input.companyId, id, input.actor, undefined, documents)) matchedCount++;
    }
    return { imported, duplicates, matchedCount };
  });
}

class RetryUnpairLockError extends Error {}

/**
 * Zruší spárování bankovního pohybu: odstraní úhradu (a alokace), přepočte dotčené doklady
 * a vrátí pohyb do stavu „nespárováno“ — vše v jedné transakci s jednotným pořadím zámků.
 */
export async function unpairBankTransaction(
  companyId: string,
  transactionId: string,
  actor: string,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        // Jednotné pořadí zámků s vystavením vyúčtovací faktury: u pohybu navázaného na fakturu
        // zamkneme dotčené faktury dříve než řádek `bank_transactions` (prevence deadlocku).
        const [preBtx] = await tx
          .select({
            paymentId: bankTransactions.paymentId,
            matchedInvoiceId: bankTransactions.matchedInvoiceId,
            matchedPurchaseId: bankTransactions.matchedPurchaseId,
          })
          .from(bankTransactions)
          .where(and(eq(bankTransactions.id, transactionId), eq(bankTransactions.companyId, companyId)))
          .limit(1);
        if (!preBtx) throw new SettlementError("Bankovní pohyb nenalezen.", 404);

        const lockedInvIds = new Set<string>();
        if (preBtx.paymentId && !preBtx.matchedPurchaseId) {
          const preAllocs = await tx
            .select({ invoiceId: paymentAllocations.invoiceId })
            .from(paymentAllocations)
            .where(eq(paymentAllocations.paymentId, preBtx.paymentId));
          const invIds = [
            ...new Set([
              ...preAllocs.map((a) => a.invoiceId),
              ...(preBtx.matchedInvoiceId ? [preBtx.matchedInvoiceId] : []),
            ]),
          ].sort();
          if (invIds.length > 0) {
            await tx
              .select({ id: invoices.id })
              .from(invoices)
              .where(and(inArray(invoices.id, invIds), eq(invoices.companyId, companyId)))
              .orderBy(asc(invoices.id))
              .for("update");
            for (const id of invIds) lockedInvIds.add(id);
          }
        }

        const [btx] = await tx
          .select()
          .from(bankTransactions)
          .where(and(eq(bankTransactions.id, transactionId), eq(bankTransactions.companyId, companyId)))
          .for("update");
        if (!btx) throw new SettlementError("Bankovní pohyb nenalezen.", 404);

        // Pokud se pohyb nebo jeho cílové faktury mezitím změnily (např. souběžné vyúčtování zálohy),
        // transakci odvoláme a zkusíme znovu se správnou sadou faktur zamčených před bankovním pohybem.
        if (
          btx.paymentId !== preBtx.paymentId ||
          btx.matchedPurchaseId !== preBtx.matchedPurchaseId ||
          (btx.paymentId &&
            btx.matchedInvoiceId &&
            !btx.matchedPurchaseId &&
            !lockedInvIds.has(btx.matchedInvoiceId))
        ) {
          throw new RetryUnpairLockError();
        }
        if (btx.paymentId && !btx.matchedPurchaseId) {
          const currentAllocs = await tx
            .select({ invoiceId: paymentAllocations.invoiceId })
            .from(paymentAllocations)
            .where(eq(paymentAllocations.paymentId, btx.paymentId));
          if (currentAllocs.some((a) => !lockedInvIds.has(a.invoiceId))) {
            throw new RetryUnpairLockError();
          }
        }

        if (!btx.paymentId) {
          if (btx.matchStatus === "unmatched") {
            throw new SettlementError("Bankovní pohyb není spárovaný.", 409);
          }
          await auditBank(tx, companyId, btx.id, "unpaired", actor, btx);
          await tx
            .update(bankTransactions)
            .set({
              matchStatus: "unmatched",
              manualOnly: true,
              matchedInvoiceId: null,
              matchedPurchaseId: null,
              paymentId: null,
            })
            .where(eq(bankTransactions.id, btx.id));
          return;
        }

        const reset = {
          matchStatus: "unmatched",
          manualOnly: true,
          matchedInvoiceId: null,
          matchedPurchaseId: null,
          paymentId: null,
        };

        // Pohyb napojený na už existující úhradu jen odpojíme — úhrada u dokladu zůstává.
        const [lastMatch] = await tx
          .select({ action: bankAuditEvents.action, detailJson: bankAuditEvents.detailJson })
          .from(bankAuditEvents)
          .where(and(
            eq(bankAuditEvents.companyId, companyId), eq(bankAuditEvents.transactionId, btx.id),
            inArray(bankAuditEvents.action, ["matched_auto", "matched_manual", "matched_purchase", "linked_payment"]),
          ))
          .orderBy(desc(bankAuditEvents.createdAt))
          .limit(1);
        if (lastMatch?.action === "linked_payment" &&
          (JSON.parse(lastMatch.detailJson) as { paymentId?: string }).paymentId === btx.paymentId) {
          await auditBank(tx, companyId, btx.id, "unlinked_payment", actor, btx);
          await tx.update(bankTransactions).set(reset).where(eq(bankTransactions.id, btx.id));
          return;
        }

        await auditBank(tx, companyId, btx.id, "unpaired", actor, btx);

        if (btx.matchedPurchaseId) {
          const [p] = await tx
            .select()
            .from(purchases)
            .where(and(eq(purchases.id, btx.matchedPurchaseId), eq(purchases.companyId, companyId)))
            .for("update");
          const [payment] = await tx
            .select()
            .from(payments)
            .where(and(eq(payments.id, btx.paymentId), eq(payments.companyId, companyId)))
            .for("update");
          if (p && payment) {
            const next = nextPaidState(
              { paidMinor: p.paidMinor, paidAt: p.paidAt },
              -payment.amountMinor,
              [],
            );
            await tx
              .update(purchases)
              .set({ paidMinor: next.paidMinor, paidAt: next.paidAt, updatedAt: new Date().toISOString() })
              .where(eq(purchases.id, p.id));
          }
          await tx.update(bankTransactions).set(reset).where(eq(bankTransactions.id, btx.id));
          if (payment) await tx.delete(payments).where(eq(payments.id, payment.id));
          return;
        }

        // Úhrada vydaných dokladů: smaže úhradu, přepočte všechny doklady a resetuje pohyb.
        await reverseInvoicePayment(tx, companyId, btx.paymentId);
      });
    } catch (err) {
      if (err instanceof RetryUnpairLockError && attempt < 2) continue;
      if (err instanceof RetryUnpairLockError) {
        throw new SettlementError("Bankovní pohyb se mezitím změnil — opakujte prosím akci.", 409);
      }
      throw err;
    }
  }
}
