import crypto from "node:crypto";
import { asc, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  bankTransactions,
  cashRegisters,
  cashVouchers,
  bankAccounts,
  bankAuditEvents,
  payments,
} from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { loadEetRecords } from "@/lib/eet-records";
import { loadLinkablePayments, loadMatchDocuments } from "@/lib/bank-service";
import { linkablePaymentsFor, suggestBankMatch } from "@/lib/domain/bank-matching";
import { invoicePaymentEligibility } from "@/lib/domain/settlement";
import { isOwnerRole } from "@/lib/permissions";
import { APP_URL } from "@/lib/site-urls";
import { FinanceClient } from "@/components/FinanceClient";

export const dynamic = "force-dynamic";

const TABS = ["bank", "cash", "payments", "eet"] as const;

export default async function FinancePage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const { tab } = await searchParams;
  const ctx = await getAuthContext();
  if (!ctx) return null;

  const [initialRegisters, txs, openInvoices, vouchers, allPayments, accounts, audit, linkablePayments, eetRecords] = await Promise.all([
    db
      .select()
      .from(cashRegisters)
      .where(eq(cashRegisters.companyId, ctx.activeCompany.id))
      .orderBy(asc(cashRegisters.createdAt)),
    db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.companyId, ctx.activeCompany.id))
      .orderBy(desc(bankTransactions.bookedAt), desc(bankTransactions.createdAt)),
    loadMatchDocuments(db, ctx.activeCompany.id),
    db
      .select()
      .from(cashVouchers)
      .where(eq(cashVouchers.companyId, ctx.activeCompany.id))
      .orderBy(desc(cashVouchers.issuedAt), desc(cashVouchers.createdAt)),
    db
      .select()
      .from(payments)
      .where(eq(payments.companyId, ctx.activeCompany.id))
      .orderBy(desc(payments.paidAt), desc(payments.createdAt)),
    db.select().from(bankAccounts).where(eq(bankAccounts.companyId, ctx.activeCompany.id)).orderBy(desc(bankAccounts.isDefault), asc(bankAccounts.id)),
    db.select().from(bankAuditEvents).where(eq(bankAuditEvents.companyId, ctx.activeCompany.id)).orderBy(desc(bankAuditEvents.createdAt)).limit(100),
    loadLinkablePayments(db, ctx.activeCompany.id),
    loadEetRecords(ctx.activeCompany.id),
  ]);

  let registers = initialRegisters;
  if (registers.length === 0) {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const newReg = {
      id,
      companyId: ctx.activeCompany.id,
      name: "Hlavní pokladna CZK",
      currency: "CZK",
      initialBalanceMinor: 0,
      isDefault: true,
      createdAt,
    };
    // Během impersonace nebo u ne-vlastnické role (účetní/člen jen pro čtení) pokladnu do DB nezapíšeme.
    if (!ctx.impersonating && isOwnerRole(ctx.role)) await db.insert(cashRegisters).values(newReg);
    registers = [newReg];
  }

  const balMap = new Map<string, number>();
  for (const r of registers) balMap.set(r.id, r.initialBalanceMinor);
  for (const v of vouchers) {
    if (v.status === "cancelled") continue;
    const cur = balMap.get(v.cashRegisterId) ?? 0;
    balMap.set(v.cashRegisterId, v.direction === "in" ? cur + v.amountMinor : cur - v.amountMinor);
  }

  return (
    <FinanceClient
      key={ctx.activeCompany.id}
      transactions={txs}
      accounts={accounts}
      inboundUrl={`${APP_URL}/api/bank/inbound/${encodeURIComponent(ctx.activeCompany.id)}`}
      suggestions={Object.fromEntries(txs.filter((t) => t.matchStatus === "unmatched").map((t) => [t.id, suggestBankMatch(t, openInvoices)]))}
      audit={audit}
      linkable={Object.fromEntries(txs.filter((t) => t.matchStatus === "unmatched" && !t.paymentId).map((t) => [t.id, linkablePaymentsFor(t, linkablePayments)]))}
      unpaidInvoices={openInvoices
        .filter((i) => invoicePaymentEligibility(i).ok && i.totalMinor > 0)
        .map((i) => ({
          id: i.id,
          number: i.number,
          variableSymbol: i.variableSymbol,
          currency: i.currency,
          remainingMinor: i.totalMinor - i.paidMinor,
          customerName: (JSON.parse(i.customerSnapshotJson) as { name?: string }).name ?? "",
        }))}
      registers={registers.map((r) => ({
        id: r.id,
        name: r.name,
        currency: r.currency,
        currentBalanceMinor: balMap.get(r.id) ?? r.initialBalanceMinor,
      }))}
      vouchers={vouchers}
      payments={allPayments}
      eetRecords={eetRecords}
      initialTab={TABS.find((t) => t === tab)}
      canRecordInternalTransfer={!ctx.impersonating && isOwnerRole(ctx.role)}
    />
  );
}
