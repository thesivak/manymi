import { and, eq, inArray, ne } from "drizzle-orm";
import { strToU8, zipSync } from "fflate";
import { db, ensureDatabaseReady } from "@/db";
import {
  apiKeys,
  authUsers,
  bankAccounts,
  bankTransactions,
  cashRegisters,
  cashVouchers,
  catalogItems,
  closedPeriods,
  companies,
  companyInvitations,
  companyLogos,
  companyMemberships,
  contacts,
  documentAttachments,
  documentAuditEvents,
  emailLogs,
  inboxItems,
  invoiceAdvanceDeductions,
  invoiceItems,
  invoiceTemplates,
  invoices,
  numberSequences,
  paymentAllocations,
  payments,
  purchases,
  recurringInvoices,
  stockMovements,
  userPreferences,
} from "@/db/schema";
import { OPERATOR } from "./legal/config";

/**
 * Kompletní export dat jedné firmy (čl. 20 GDPR, čl. 9 DPA) jako ZIP s JSON soubory.
 * Hash API klíčů se neexportuje.
 */
export async function buildCompanyExportZip(companyId: string): Promise<Uint8Array> {
  await ensureDatabaseReady();
  const byCompany = <T extends { companyId: unknown }>(table: T) =>
    eq((table as unknown as { companyId: Parameters<typeof eq>[0] }).companyId, companyId);

  const [
    company,
    memberships,
    invitations,
    accounts,
    sequences,
    contactRows,
    invoiceRows,
    attachments,
    templates,
    recurring,
    emails,
    purchaseRows,
    inbox,
    catalog,
    stock,
    paymentRows,
    bankRows,
    registers,
    vouchers,
    keys,
    logoRows,
  ] = await Promise.all([
    db.select().from(companies).where(eq(companies.id, companyId)),
    db.select().from(companyMemberships).where(byCompany(companyMemberships)),
    db.select().from(companyInvitations).where(byCompany(companyInvitations)),
    db.select().from(bankAccounts).where(byCompany(bankAccounts)),
    db.select().from(numberSequences).where(byCompany(numberSequences)),
    db.select().from(contacts).where(byCompany(contacts)),
    db.select().from(invoices).where(byCompany(invoices)),
    db.select().from(documentAttachments).where(byCompany(documentAttachments)),
    db.select().from(invoiceTemplates).where(byCompany(invoiceTemplates)),
    db.select().from(recurringInvoices).where(byCompany(recurringInvoices)),
    db.select().from(emailLogs).where(byCompany(emailLogs)),
    db.select().from(purchases).where(byCompany(purchases)),
    db.select().from(inboxItems).where(byCompany(inboxItems)),
    db.select().from(catalogItems).where(byCompany(catalogItems)),
    db.select().from(stockMovements).where(byCompany(stockMovements)),
    db.select().from(payments).where(byCompany(payments)),
    db.select().from(bankTransactions).where(byCompany(bankTransactions)),
    db.select().from(cashRegisters).where(byCompany(cashRegisters)),
    db.select().from(cashVouchers).where(byCompany(cashVouchers)),
    db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        keyPrefix: apiKeys.keyPrefix,
        lastUsedAt: apiKeys.lastUsedAt,
        revokedAt: apiKeys.revokedAt,
        createdAt: apiKeys.createdAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.companyId, companyId)),
    db.select().from(companyLogos).where(eq(companyLogos.companyId, companyId)),
  ]);

  const invoiceIds = invoiceRows.map((i) => i.id);
  const paymentIds = paymentRows.map((p) => p.id);
  const [items, allocations, auditEvents, advanceDeductions, closedPeriodRows] = await Promise.all([
    invoiceIds.length
      ? db.select().from(invoiceItems).where(inArray(invoiceItems.invoiceId, invoiceIds))
      : Promise.resolve([]),
    paymentIds.length
      ? db.select().from(paymentAllocations).where(inArray(paymentAllocations.paymentId, paymentIds))
      : Promise.resolve([]),
    db.select().from(documentAuditEvents).where(eq(documentAuditEvents.companyId, companyId)),
    db.select().from(invoiceAdvanceDeductions).where(eq(invoiceAdvanceDeductions.companyId, companyId)),
    db.select().from(closedPeriods).where(eq(closedPeriods.companyId, companyId)),
  ]);

  const files: Record<string, unknown> = {
    "firma.json": company[0] ?? null,
    "clenstvi.json": memberships,
    "pozvanky.json": invitations,
    "bankovni-ucty.json": accounts,
    "ciselne-rady.json": sequences,
    "kontakty.json": contactRows,
    "doklady.json": invoiceRows,
    "polozky-dokladu.json": items,
    "odpocty-zaloh.json": advanceDeductions,
    "prilohy.json": attachments,
    "sablony.json": templates,
    "pravidelne-faktury.json": recurring,
    "historie-emailu.json": emails,
    "prijate-doklady.json": purchaseRows,
    "inbox.json": inbox,
    "cenik.json": catalog,
    "skladove-pohyby.json": stock,
    "platby.json": paymentRows,
    "alokace-plateb.json": allocations,
    "bankovni-pohyby.json": bankRows,
    "pokladny.json": registers,
    "pokladni-doklady.json": vouchers,
    "uzaverky-obdobi.json": closedPeriodRows,
    "auditni-zaznamy.json": auditEvents,
    "api-klice.json": keys,
    "logo.json": logoRows[0] ?? null,
  };

  const zipInput: Record<string, Uint8Array> = {
    "README.txt": strToU8(
      [
        `Export dat z ${OPERATOR.serviceName} (${OPERATOR.name})`,
        `Vytvořeno: ${new Date().toISOString()}`,
        "",
        "Každý soubor JSON obsahuje jednu tabulku dat firmy.",
        "Částky jsou v haléřích (*Minor), množství v tisícinách (quantityMilli).",
        "Přílohy jsou v prilohy.json zakódované v Base64.",
        "Doklady si archivujte po dobu stanovenou zákonem (např. 10 let podle § 35 zákona o DPH).",
      ].join("\n"),
    ),
  };
  for (const [name, data] of Object.entries(files)) {
    zipInput[name] = strToU8(JSON.stringify(data, null, 2));
  }
  return zipSync(zipInput, { level: 6 });
}

export interface AccountDeletionPlan {
  companiesToDelete: { id: string; name: string }[];
  companiesToLeave: { id: string; name: string }[];
}

/** Firmy, kde je uživatel jediným vlastníkem, se smažou; z ostatních uživatel jen odejde. */
export async function planAccountDeletion(userId: string): Promise<AccountDeletionPlan> {
  await ensureDatabaseReady();
  // tenant-scope: firmy přihlášeného uživatele (podle userId)
  const mine = await db
    .select({ companyId: companyMemberships.companyId, role: companyMemberships.role, name: companies.name })
    .from(companyMemberships)
    .innerJoin(companies, eq(companies.id, companyMemberships.companyId))
    .where(eq(companyMemberships.userId, userId));

  const ownedIds = mine.filter((m) => m.role === "owner").map((m) => m.companyId);
  const otherOwners = ownedIds.length
    ? await db
        .select({ companyId: companyMemberships.companyId })
        .from(companyMemberships)
        .where(
          and(
            inArray(companyMemberships.companyId, ownedIds),
            eq(companyMemberships.role, "owner"),
            ne(companyMemberships.userId, userId),
          ),
        )
    : [];
  const sharedOwnership = new Set(otherOwners.map((r) => r.companyId));

  const plan: AccountDeletionPlan = { companiesToDelete: [], companiesToLeave: [] };
  for (const m of mine) {
    const entry = { id: m.companyId, name: m.name };
    if (m.role === "owner" && !sharedOwnership.has(m.companyId)) plan.companiesToDelete.push(entry);
    else plan.companiesToLeave.push(entry);
  }
  return plan;
}

/**
 * Nevratně zruší účet: smaže firmy, kde je uživatel jediným vlastníkem (kaskádou všechna
 * jejich data), odebere členství v ostatních, preference a uživatele (kaskádou sessions
 * a propojené účty). Záznamy o souhlasu s podmínkami zůstávají (viz Zásady, čl. 3).
 */
export async function deleteAccount(userId: string): Promise<AccountDeletionPlan> {
  const plan = await planAccountDeletion(userId);
  await db.transaction(async (tx) => {
    const deleteIds = plan.companiesToDelete.map((c) => c.id);
    if (deleteIds.length) {
      await tx.delete(companies).where(inArray(companies.id, deleteIds));
    }
    // tenant-scope: členství mazaného uživatele (podle userId)
    await tx.delete(companyMemberships).where(eq(companyMemberships.userId, userId));
    await tx.delete(userPreferences).where(eq(userPreferences.userId, userId));
    await tx.delete(authUsers).where(eq(authUsers.id, userId));
  });
  return plan;
}
