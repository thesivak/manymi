import crypto from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { contacts, bankAccounts, bankAuditEvents, bankImportReceipts, bankTransactions, companies, invoices, paymentAllocations, payments } from "@/db/schema";
import { autoMatchCompany, ignoreBankTransaction, ingestBankRows, linkBankPayment, loadLinkablePayments, lockCompanyBank, pairBankInvoice, unpairBankTransaction } from "../bank-service";
import { recordInvoicePayment, reverseInvoicePayment } from "../domain/settlement";
import { deriveInvoiceStatus } from "../domain/invoice-status";
import type { ParsedBankRow } from "../domain/bank-and-inbox";
import { apiKeys } from "@/db/schema";
import { generateApiKey } from "../mcp/server";
import { POST as inbound } from "@/app/api/bank/inbound/[companyId]/route";
import middleware from "@/middleware";
import { NextRequest } from "next/server";

// Opt-in local integration tests. A regular DATABASE_URL can NEVER enable this suite.
const testUrl = process.env.BANK_TEST_DATABASE_URL;
if (testUrl) {
  const parsed = new URL(testUrl);
  if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || parsed.pathname !== "/manymi_bank_test" || process.env.DATABASE_URL !== testUrl) {
    throw new Error("Bank tests require an explicit matching localhost /manymi_bank_test DATABASE_URL.");
  }
}

describe.skipIf(!testUrl)("bank ingestion and settlement against isolated PostgreSQL", () => {
  const companyIds: string[] = [];
  beforeAll(async () => { await ensureDatabaseReady(); });
  afterEach(async () => {
    for (const id of companyIds.splice(0)) await db.delete(companies).where(eq(companies.id, id));
  });

  async function fixture(currency = "CZK", domestic = "6755832339/0800") {
    const companyId = `bank-test-${crypto.randomUUID()}`, accountId = crypto.randomUUID();
    companyIds.push(companyId);
    const now = new Date().toISOString();
    await db.insert(companies).values({ id: companyId, name: "Bank test", createdAt: now, updatedAt: now });
    await db.insert(bankAccounts).values({ id: accountId, companyId, label: "ČS", accountNumber: domestic, currency, createdAt: now });
    return { companyId, accountId };
  }
  async function invoice(companyId: string, extra: Partial<typeof invoices.$inferInsert> = {}) {
    const now = new Date().toISOString(), id = crypto.randomUUID();
    const contactId = crypto.randomUUID();
    await db.insert(contacts).values({ id: contactId, companyId, name: "Synthetic payer", bankAccount: "123456789/0800", createdAt: now, updatedAt: now });
    await db.insert(invoices).values({
      id, companyId, contactId, number: "Z920260001", docType: "proforma", status: "issued",
      totalMinor: 35_000_000, paidMinor: 0, variableSymbol: "920260001", currency: "CZK",
      issueDate: "2026-11-25", duzp: "2026-11-25", dueDate: "2026-12-15",
      supplierSnapshotJson: "{}", customerSnapshotJson: '{"name":"Lubomír Halamík","ico":"26905701"}',
      bankSnapshotJson: "{}", createdAt: now, updatedAt: now, ...extra,
    });
    return id;
  }
  const row: ParsedBankRow = {
    direction: "credit", bookedAt: "2026-12-01", amountMinor: 35_000_000, currency: "CZK",
    variableSymbol: "920260001", counterpartyAccount: "123456789/0800", counterpartyName: "Lubomír Halamík", note: "Z920260001",
  };
  const ingest = (companyId: string, extra: Partial<Parameters<typeof ingestBankRows>[0]> = {}) => ingestBankRows({
    companyId, creditedAccount: "CZ6608000000006755832339", rows: [row], source: "csas_email", sourceId: "message-1", actor: "test", ...extra,
  });

  it("books Z920260001, changes displayed status and records an audit event atomically", async () => {
    const { companyId } = await fixture();
    const id = await invoice(companyId);
    expect(await ingest(companyId)).toEqual({ imported: 1, duplicates: 0, matchedCount: 1 });
    const [doc] = await db.select().from(invoices).where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
    expect(doc.paidMinor).toBe(35_000_000);
    expect(deriveInvoiceStatus(doc, "2026-12-01").derived).toBe("paid");
    const audit = await db.select().from(bankAuditEvents).where(eq(bankAuditEvents.companyId, companyId));
    expect(audit.map((event) => event.action).sort()).toEqual(["imported", "matched_auto"]);
  });
  it("links a movement that arrived after a manual payment without paying twice, and unlinking keeps the payment", async () => {
    const { companyId } = await fixture();
    const id = await invoice(companyId);
    const manualPaymentId = await db.transaction(async (tx) => {
      const [inv] = await tx.select().from(invoices).where(eq(invoices.id, id)).for("update");
      const r = await recordInvoicePayment(tx, {
        companyId, invoice: inv, allocMinor: 35_000_000, currency: "CZK", paidAt: "2026-12-02",
        method: "bank_transfer", variableSymbol: "920260001", note: "Ručně označeno jako zaplacené",
      });
      return r.paymentId;
    });
    expect(await ingest(companyId)).toEqual({ imported: 1, duplicates: 0, matchedCount: 0 });
    const [movement] = await db.select().from(bankTransactions).where(eq(bankTransactions.companyId, companyId));
    expect((await loadLinkablePayments(db, companyId)).map((p) => [p.id, p.label])).toEqual([[manualPaymentId, "Z920260001"]]);

    await linkBankPayment(companyId, movement.id, manualPaymentId, "test");
    const [linked] = await db.select().from(bankTransactions).where(eq(bankTransactions.id, movement.id));
    expect(linked).toMatchObject({ matchStatus: "matched", paymentId: manualPaymentId, matchedInvoiceId: id });
    expect(await db.select().from(payments).where(eq(payments.companyId, companyId))).toHaveLength(1);
    expect(await loadLinkablePayments(db, companyId)).toEqual([]);
    await expect(linkBankPayment(companyId, movement.id, manualPaymentId, "test")).rejects.toThrow(/již spárovaný/);

    await unpairBankTransaction(companyId, movement.id, "test");
    const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
    expect(doc.paidMinor).toBe(35_000_000);
    expect(await db.select().from(payments).where(eq(payments.id, manualPaymentId))).toHaveLength(1);
    const [detached] = await db.select().from(bankTransactions).where(eq(bankTransactions.id, movement.id));
    expect(detached).toMatchObject({ matchStatus: "unmatched", paymentId: null, matchedInvoiceId: null });
    const audit = await db.select().from(bankAuditEvents).where(eq(bankAuditEvents.companyId, companyId));
    expect(audit.map((e) => e.action).sort()).toEqual(["imported", "linked_payment", "unlinked_payment"]);
  });
  it("refuses to link a payment of a different amount and supports ignore/restore", async () => {
    const { companyId } = await fixture();
    const id = await invoice(companyId, { totalMinor: 100_000, variableSymbol: "1" });
    const paymentId = await db.transaction(async (tx) => {
      const [inv] = await tx.select().from(invoices).where(eq(invoices.id, id)).for("update");
      return (await recordInvoicePayment(tx, {
        companyId, invoice: inv, allocMinor: 100_000, currency: "CZK", paidAt: "2026-12-02",
        method: "bank_transfer", variableSymbol: "1", note: "",
      })).paymentId;
    });
    await ingest(companyId);
    const [movement] = await db.select().from(bankTransactions).where(eq(bankTransactions.companyId, companyId));
    await expect(linkBankPayment(companyId, movement.id, paymentId, "test")).rejects.toThrow(/neodpovídá/);
    await ignoreBankTransaction(companyId, movement.id, "test");
    expect((await db.select().from(bankTransactions).where(eq(bankTransactions.id, movement.id)))[0].matchStatus).toBe("ignored");
    await expect(ignoreBankTransaction(companyId, movement.id, "test")).rejects.toThrow(/ignorovaný/);
    await unpairBankTransaction(companyId, movement.id, "test");
    expect((await db.select().from(bankTransactions).where(eq(bankTransactions.id, movement.id)))[0].matchStatus).toBe("unmatched");
  });
  it("serializes concurrent email and CSV imports and repeated automatic matching", async () => {
    const { companyId, accountId } = await fixture();
    await invoice(companyId);
    const results = await Promise.all([
      ingest(companyId), ingest(companyId),
      ingest(companyId, { source: "csv", sourceId: undefined, bankAccountId: accountId, creditedAccount: undefined }),
    ]);
    expect(results.reduce((sum, r) => sum + r.imported, 0)).toBe(1);
    expect(results.reduce((sum, r) => sum + r.duplicates, 0)).toBe(2);
    expect(await Promise.all([autoMatchCompany(companyId, "test"), autoMatchCompany(companyId, "test")])).toEqual([0, 0]);
    expect(await db.select().from(payments).where(eq(payments.companyId, companyId))).toHaveLength(1);
  });
  it("allocates multiple partial payments to one invoice, preserves the overpayment", async () => {
    const { companyId } = await fixture();
    const id = await invoice(companyId);
    await ingest(companyId, { rows: [{ ...row, amountMinor: 10_000_000 }] });
    const [partial] = await db.select().from(invoices).where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
    expect(deriveInvoiceStatus(partial, "2026-12-01").derived).toBe("partial");
    await ingest(companyId, { sourceId: "message-2", rows: [{ ...row, amountMinor: 30_000_000 }] });
    const [doc] = await db.select().from(invoices).where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
    expect(doc.paidMinor).toBe(35_000_000);
    const money = await db.select().from(payments).where(eq(payments.companyId, companyId));
    expect(money.reduce((sum, payment) => sum + payment.amountMinor, 0)).toBe(40_000_000);
    const allocations = await db.select().from(paymentAllocations).where(eq(paymentAllocations.invoiceId, id));
    expect(allocations.reduce((sum, allocation) => sum + allocation.amountMinor, 0)).toBe(35_000_000);
  });
  it("keeps ambiguous movements in the manual queue and prevents cross-company manual pairing", async () => {
    const first = await fixture(), second = await fixture();
    await invoice(first.companyId);
    await invoice(first.companyId, { number: "Z-other" });
    const foreignId = await invoice(second.companyId);
    expect((await ingest(first.companyId)).matchedCount).toBe(0);
    const [movement] = await db.select().from(bankTransactions).where(eq(bankTransactions.companyId, first.companyId));
    await expect(db.transaction(async (tx) => {
      await lockCompanyBank(tx, first.companyId);
      return pairBankInvoice(tx, first.companyId, movement.id, "test", foreignId);
    })).rejects.toThrow("Faktura nenalezena");
    expect(await db.select().from(payments).where(eq(payments.companyId, first.companyId))).toHaveLength(0);
  });
  it("routes multiple accounts in one company and handles EUR without cross-currency allocation", async () => {
    const { companyId } = await fixture();
    const eurAccount = crypto.randomUUID();
    await db.insert(bankAccounts).values({ id: eurAccount, companyId, label: "EUR", accountNumber: "2217426263", bankCode: "0800", currency: "EUR", createdAt: new Date().toISOString() });
    const czkInvoice = await invoice(companyId);
    const eurInvoice = await invoice(companyId, { number: "Z-EUR", currency: "EUR", totalMinor: 123456 });
    expect(await ingest(companyId, { creditedAccount: "CZ31 0800 0000 0022 1742 6263", rows: [{ ...row, currency: "EUR", amountMinor: 123456 }] })).toEqual({ imported: 1, duplicates: 0, matchedCount: 1 });
    const docs = await db.select().from(invoices).where(eq(invoices.companyId, companyId));
    expect(docs.find((doc) => doc.id === eurInvoice)?.paidMinor).toBe(123456);
    expect(docs.find((doc) => doc.id === czkInvoice)?.paidMinor).toBe(0);
    await expect(ingest(companyId, { creditedAccount: "999999/0800" })).rejects.toThrow("Účet příjemce");
  });
  it("rejects an account belonging only to another company", async () => {
    const first = await fixture(), second = await fixture("EUR", "2217426263/0800");
    await invoice(second.companyId);
    await expect(ingest(first.companyId, { creditedAccount: "2217426263/0800" })).rejects.toThrow("Účet příjemce");
    expect(await db.select().from(bankTransactions).where(eq(bankTransactions.companyId, first.companyId))).toHaveLength(0);
  });
  it("retains replay protection after reversing and deleting a transaction; checks all source aliases", async () => {
    const { companyId } = await fixture();
    const id = await invoice(companyId);
    await ingest(companyId);
    await ingest(companyId, { sourceId: "forwarded-message" });
    const [movement] = await db.select().from(bankTransactions).where(eq(bankTransactions.companyId, companyId));
    await db.transaction(async (tx) => { await reverseInvoicePayment(tx, companyId, movement.paymentId!); });
    expect(await autoMatchCompany(companyId, "test")).toBe(0);
    expect((await ingest(companyId)).duplicates).toBe(1);
    expect(await db.select().from(payments).where(eq(payments.companyId, companyId))).toHaveLength(0);
    await db.delete(bankTransactions).where(and(eq(bankTransactions.id, movement.id), eq(bankTransactions.companyId, companyId)));
    expect((await ingest(companyId)).duplicates).toBe(1);
    await expect(ingest(companyId, { sourceId: "forwarded-message", rows: [{ ...row, amountMinor: 100 }] })).rejects.toThrow("Stejné ID");
    const [doc] = await db.select().from(invoices).where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
    expect(doc.paidMinor).toBe(0);
    expect(await db.select().from(bankImportReceipts).where(eq(bankImportReceipts.companyId, companyId))).toHaveLength(3);
  });
  it("rolls back the whole import on a later source identity conflict", async () => {
    const { companyId } = await fixture();
    await invoice(companyId);
    // Two different rows cannot share the same email Message-ID.
    await expect(ingest(companyId, { rows: [row, { ...row, amountMinor: 100 }] })).rejects.toThrow("Stejné ID");
    expect(await db.select().from(bankTransactions).where(eq(bankTransactions.companyId, companyId))).toHaveLength(0);
    expect(await db.select().from(payments).where(eq(payments.companyId, companyId))).toHaveLength(0);
    expect(await db.select().from(bankAuditEvents).where(eq(bankAuditEvents.companyId, companyId))).toHaveLength(0);
    expect(await db.select().from(bankImportReceipts).where(eq(bankImportReceipts.companyId, companyId))).toHaveLength(0);
  });
  it("accepts authenticated notifications through middleware and the company endpoint; denies missing, revoked and foreign keys", async () => {
    const first = await fixture(), second = await fixture();
    await invoice(first.companyId);
    const key = generateApiKey(), keyId = crypto.randomUUID();
    await db.insert(apiKeys).values({ id: keyId, companyId: first.companyId, name: "bank-test", keyPrefix: key.keyPrefix, keyHash: key.keyHash, createdAt: new Date().toISOString() });
    const url = `https://app.manymi.cz/api/bank/inbound/${first.companyId}`;
    const body = JSON.stringify({
      from: "ceskasporitelna@csas.cz", subject: "Přišla platba", messageId: "http-test",
      text: "Částka: 350 000,00 CZK\nNa účet: 6755832339/0800\nDatum: 1.12.2026\nVS: 920260001\nZ účtu: 123456789/0800",
    });
    const request = (token = key.rawKey) => new Request(url, { method: "POST", headers: { authorization: `Bearer ${token}` }, body });
    expect(middleware(new NextRequest(url, { method: "POST", headers: { authorization: `Bearer ${key.rawKey}` } })).headers.get("x-middleware-next")).toBe("1");
    expect((await inbound(request(""), { params: Promise.resolve({ companyId: first.companyId }) })).status).toBe(401);
    expect((await inbound(request(), { params: Promise.resolve({ companyId: second.companyId }) })).status).toBe(403);
    const accepted = await inbound(request(), { params: Promise.resolve({ companyId: first.companyId }) });
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toMatchObject({ imported: 1, matchedCount: 1 });
    expect((await inbound(request(), { params: Promise.resolve({ companyId: first.companyId }) })).status).toBe(200);
    await db.update(apiKeys).set({ revokedAt: new Date().toISOString() }).where(and(eq(apiKeys.id, keyId), eq(apiKeys.companyId, first.companyId)));
    expect((await inbound(request(), { params: Promise.resolve({ companyId: first.companyId }) })).status).toBe(401);
  });
  it("allows manual resolution once, even when two users choose the same queued movement concurrently", async () => {
    const { companyId } = await fixture();
    const id = await invoice(companyId);
    await invoice(companyId, { number: "ambiguous-other" });
    await ingest(companyId);
    const [movement] = await db.select().from(bankTransactions).where(eq(bankTransactions.companyId, companyId));
    const resolve = () => db.transaction(async (tx) => {
      await lockCompanyBank(tx, companyId);
      return pairBankInvoice(tx, companyId, movement.id, "user:test", id);
    });
    const result = await Promise.allSettled([resolve(), resolve()]);
    expect(result.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await db.select().from(payments).where(eq(payments.companyId, companyId))).toHaveLength(1);
    const audit = await db.select().from(bankAuditEvents).where(eq(bankAuditEvents.companyId, companyId));
    expect(audit.filter((event) => event.action === "matched_manual")).toHaveLength(1);
  });
  it("does not book a partial payment twice when email/CSV omit different optional account details", async () => {
    const { companyId, accountId } = await fixture();
    const id = await invoice(companyId);
    await ingest(companyId, { rows: [{ ...row, amountMinor: 100_000 }] });
    expect(await ingest(companyId, { rows: [{ ...row, amountMinor: 100_000, counterpartyAccount: "" }], source: "csv", sourceId: undefined, bankAccountId: accountId })).toEqual({ imported: 0, duplicates: 1, matchedCount: 0 });
    const [doc] = await db.select().from(invoices).where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
    expect(doc.paidMinor).toBe(100_000);
  });
  it("quarantines email/CSV duplicates whose booking dates differ", async () => {
    const { companyId, accountId } = await fixture();
    const id = await invoice(companyId);
    await ingest(companyId, { rows: [{ ...row, amountMinor: 100_000 }] });
    await ingest(companyId, { rows: [{ ...row, amountMinor: 100_000, bookedAt: "2026-12-03" }], source: "csv", sourceId: undefined, bankAccountId: accountId });
    expect(await autoMatchCompany(companyId, "test")).toBe(0);
    const movements = await db.select().from(bankTransactions).where(eq(bankTransactions.companyId, companyId));
    expect(movements.filter((m) => m.possibleDuplicate && m.manualOnly && !m.paymentId)).toHaveLength(1);
    const [doc] = await db.select().from(invoices).where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
    expect(doc.paidMinor).toBe(100_000);
  });
  it("keeps identical CSV rows visible and protects their replay", async () => {
    const { companyId, accountId } = await fixture();
    const input = { source: "csv" as const, sourceId: undefined, bankAccountId: accountId, rows: [row, row] };
    await ingest(companyId, input);
    await ingest(companyId, input);
    const movements = await db.select().from(bankTransactions).where(eq(bankTransactions.companyId, companyId));
    expect(movements).toHaveLength(2);
    expect(movements.filter((m) => m.possibleDuplicate)).toHaveLength(1);
  });

});
