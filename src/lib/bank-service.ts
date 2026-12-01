import crypto from "node:crypto";
import { and, asc, eq, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { bankAccounts, bankTransactions, bankImportReceipts, contacts, invoices } from "@/db/schema";
import { auditBank } from "./bank-audit";
import { normalizeBankAccount, normalizeVs, suggestBankMatch } from "./domain/bank-matching";
import type { ParsedBankRow } from "./domain/bank-and-inbox";
import {
  type DbTx, SettlementError, checkBankPairing, lockInvoice, recordInvoicePayment,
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
  const people = await tx.select({ id: contacts.id, bankAccount: contacts.bankAccount })
    .from(contacts).where(eq(contacts.companyId, companyId));
  const accounts = new Map(people.map((p) => [p.id, p.bankAccount]));
  return docs.map((doc) => ({ ...doc, counterpartyAccount: accounts.get(doc.contactId ?? "") ?? "" }));
}

/** Caller holds the company lock; selection, row locks and settlement share one transaction. */
export async function pairBankInvoice(tx: DbTx, companyId: string, transactionId: string, actor: string, requestedInvoiceId?: string, documents?: Awaited<ReturnType<typeof loadMatchDocuments>>) {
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
  if (!check.ok) throw new SettlementError(check.error, 409);
  const result = await recordInvoicePayment(tx, {
    companyId, invoice, allocMinor: check.allocMinor, paymentAmountMinor: movement.amountMinor,
    currency: movement.currency, paidAt: movement.bookedAt, method: "bank_transfer",
    variableSymbol: movement.variableSymbol || invoice.variableSymbol,
    note: `Bankovní pohyb ${movement.id}: ${reason}`, now: new Date().toISOString(),
  });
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
