import { asc, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { bankAccounts, contacts, emailLogs, invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { formattedAccountNumber, sortBankAccounts } from "@/lib/domain/bank-account-choice";
import { isReceivableDocType, isRevenueDocType, resolveStoredCzkMinor } from "@/lib/domain/money";
import { ContactsClient, type ContactListItem } from "@/components/ContactsClient";

export const dynamic = "force-dynamic";

export default async function ContactsPage() {
  const ctx = await getAuthContext();
  if (!ctx) return null;

  const [list, companyInvoices, emails, bankRows] = await Promise.all([
    db
      .select()
      .from(contacts)
      .where(eq(contacts.companyId, ctx.activeCompany.id))
      .orderBy(asc(contacts.name)),
    db
      .select({
        contactId: invoices.contactId,
        docType: invoices.docType,
        status: invoices.status,
        currency: invoices.currency,
        exchangeRateMilli: invoices.exchangeRateMilli,
        exchangeRate: invoices.exchangeRate,
        exchangeRateAmount: invoices.exchangeRateAmount,
        exchangeRateSource: invoices.exchangeRateSource,
        totalMinor: invoices.totalMinor,
        totalCzkMinor: invoices.totalCzkMinor,
        paidMinor: invoices.paidMinor,
      })
      .from(invoices)
      .where(eq(invoices.companyId, ctx.activeCompany.id)),
    db
      .select()
      .from(emailLogs)
      .where(eq(emailLogs.companyId, ctx.activeCompany.id))
      .orderBy(desc(emailLogs.sentAt)),
    db.select().from(bankAccounts).where(eq(bankAccounts.companyId, ctx.activeCompany.id)),
  ]);

  const statsMap = new Map<
    string,
    { invoiceCount: number; turnoverMinor: number; unpaidMinor: number }
  >();
  for (const inv of companyInvoices) {
    if (!inv.contactId || inv.status !== "issued") continue;
    const prev = statsMap.get(inv.contactId) ?? {
      invoiceCount: 0,
      turnoverMinor: 0,
      unpaidMinor: 0,
    };
    if (isRevenueDocType(inv.docType)) {
      prev.invoiceCount += 1;
      prev.turnoverMinor += resolveStoredCzkMinor({
        minor: inv.totalMinor,
        storedCzkMinor: inv.totalCzkMinor,
        currency: inv.currency,
        exchangeRate: inv.exchangeRate,
        exchangeRateAmount: inv.exchangeRateAmount,
        exchangeRateMilli: inv.exchangeRateMilli,
        exchangeRateSource: inv.exchangeRateSource,
      });
    }
    if (isReceivableDocType(inv.docType)) {
      const rem = Math.max(0, inv.totalMinor - inv.paidMinor);
      prev.unpaidMinor += resolveStoredCzkMinor({
        minor: rem,
        storedCzkMinor: null,
        currency: inv.currency,
        exchangeRate: inv.exchangeRate,
        exchangeRateAmount: inv.exchangeRateAmount,
        exchangeRateMilli: inv.exchangeRateMilli,
        exchangeRateSource: inv.exchangeRateSource,
      });
    }
    statsMap.set(inv.contactId, prev);
  }

  const enriched: ContactListItem[] = list.map((c) => ({
    ...c,
    stats: statsMap.get(c.id) ?? {
      invoiceCount: 0,
      turnoverMinor: 0,
      unpaidMinor: 0,
    },
  }));

  return (
    <ContactsClient
      initialContacts={enriched}
      emailLogs={emails}
      bankAccounts={sortBankAccounts(bankRows).map((b) => ({
        id: b.id,
        label: b.label,
        accountNumber: formattedAccountNumber(b),
        currency: (b.currency || "CZK").toUpperCase(),
      }))}
    />
  );
}
