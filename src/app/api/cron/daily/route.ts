import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, inArray, lte, ne } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { companies, emailLogs, invoices, recurringInvoices } from "@/db/schema";
import { daysBetweenIso, isRealIsoDate, todayIso } from "@/lib/domain/czech";
import { formatCzk, formatDateCz } from "@/lib/domain/money";
import { sendTransactionalEmail } from "@/lib/mailer";
import { generateInvoiceFromRecurring } from "@/lib/domain/recurring-runner";

export const dynamic = "force-dynamic";

function isCronAuthorized(req: NextRequest): { ok: boolean; status?: number; error?: string } {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return { ok: false, status: 503, error: "CRON_SECRET není nakonfigurován." };
  }
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
  if (!token) return { ok: false, status: 401, error: "Chybí Bearer token." };
  const a = Buffer.from(token);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, error: "Neplatný CRON token." };
  }
  return { ok: true };
}

/**
 * Denní automatický cron (spouštěný přes Vercel Cron po 14:30 SEČ / po kurzech ČNB):
 * 1. Vystaví splatné pravidelné faktury (`recurring_invoices` s `active = true` a `next_run_date <= dnes`).
 * 2. Odešle upomínky k neuhrazeným fakturám po splatnosti pro firmy se zapnutým `reminderEnabled`.
 */
export async function GET(req: NextRequest) {
  const auth = isCronAuthorized(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  await ensureDatabaseReady();
  const today = todayIso();
  const now = new Date().toISOString();

  const summary = {
    date: today,
    recurringDue: 0,
    recurringIssued: 0,
    recurringErrors: [] as Array<{ recurringId: string; error: string }>,
    remindersSent: 0,
    remindersSkipped: 0,
    reminderErrors: [] as Array<{ invoiceId: string; error: string }>,
  };

  // 1. Splatné pravidelné faktury (cross-tenant systémový běh — vždy párujeme companyId)
  // tenant-scope: systémový denní cron iteruje přes firmy s aktivní pravidelnou fakturou
  const dueSchedules = await db
    .select()
    .from(recurringInvoices)
    .where(and(eq(recurringInvoices.active, true), lte(recurringInvoices.nextRunDate, today)));

  summary.recurringDue = dueSchedules.length;

  const companyCache = new Map<string, typeof companies.$inferSelect>();
  const loadCompany = async (companyId: string) => {
    const cached = companyCache.get(companyId);
    if (cached) return cached;
    const [c] = await db.select().from(companies).where(eq(companies.id, companyId));
    if (c) companyCache.set(companyId, c);
    return c ?? null;
  };

  for (const sched of dueSchedules) {
    try {
      const company = await loadCompany(sched.companyId);
      if (!company) continue;
      const result = await generateInvoiceFromRecurring(sched, company, today, {
        onlyIfDue: true,
        actorLabel: "cron",
      });
      if (result) {
        summary.recurringIssued += 1;
      }
    } catch (err) {
      summary.recurringErrors.push({
        recurringId: sched.id,
        error: err instanceof Error ? err.message : "Neznámá chyba při vystavení",
      });
    }
  }

  // 2. Automatické upomínky po splatnosti pro firmy se zapnutými upomínkami
  // tenant-scope: systémový denní cron zpracovává firmy se zapnutým reminderEnabled
  const reminderCompanies = await db
    .select()
    .from(companies)
    .where(eq(companies.reminderEnabled, true));

  for (const company of reminderCompanies) {
    companyCache.set(company.id, company);
    const minDays = Math.max(1, company.reminderDaysAfter || 7);

    const openInvoices = await db
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, company.id),
          eq(invoices.status, "issued"),
          inArray(invoices.docType, ["invoice", "debit_note"]),
          ne(invoices.totalMinor, invoices.paidMinor),
        ),
      );

    for (const inv of openInvoices) {
      if (!isRealIsoDate(inv.dueDate)) continue;
      // Odečíst případné vystavené dobropisy k této faktuře, ať neupomínáme dobropisovanou částku
      const linkedCredits = await db
        .select({ totalMinor: invoices.totalMinor })
        .from(invoices)
        .where(
          and(
            eq(invoices.companyId, company.id),
            eq(invoices.relatedDocumentId, inv.id),
            eq(invoices.docType, "credit_note"),
            eq(invoices.status, "issued"),
          ),
        );
      const creditedMinor = linkedCredits.reduce((a, r) => a + Math.abs(r.totalMinor), 0);
      const remaining = inv.totalMinor - inv.paidMinor - creditedMinor;
      if (remaining <= 0) continue;
      const overdueDays = daysBetweenIso(inv.dueDate, today);
      if (!Number.isFinite(overdueDays) || overdueDays < minDays) continue;

      const customer = JSON.parse(inv.customerSnapshotJson || "{}") as {
        name?: string;
        email?: string;
      };
      const recipient = customer.email?.trim();
      if (!recipient) {
        summary.remindersSkipped += 1;
        continue;
      }

      const subject = `Upomínka k úhradě faktury ${inv.number} — ${company.name}`;
      const bodyText = `Dobrý den,\n\ndovolujeme si Vám připomenout neuhrazenou fakturu č. ${inv.number} ze dne ${formatDateCz(inv.issueDate)} se splatností ${formatDateCz(inv.dueDate)} (${overdueDays} dní po splatnosti).\n\nZbývající částka k úhradě: ${formatCzk(remaining, { currency: inv.currency })}\nVariabilní symbol: ${inv.variableSymbol || inv.number}\n\nPokud jste platbu již odeslali, považujte prosím tuto zprávu za bezpředmětnou.\n\nS pozdravem,\n${company.name}`;

      // Atomicky zarezervovat odeslání upomínky pod zámkem faktury (prevence duplicit při souběhu cronů)
      const claimedLogId = await db.transaction(async (tx) => {
        const [lockedInv] = await tx
          .select({ totalMinor: invoices.totalMinor, paidMinor: invoices.paidMinor, status: invoices.status })
          .from(invoices)
          .where(and(eq(invoices.id, inv.id), eq(invoices.companyId, company.id)))
          .for("update");
        if (!lockedInv || lockedInv.status !== "issued") return null;
        if (lockedInv.totalMinor - lockedInv.paidMinor - creditedMinor <= 0) return null;

        const [lastReminder] = await tx
          .select({ sentAt: emailLogs.sentAt })
          .from(emailLogs)
          .where(
            and(
              eq(emailLogs.companyId, company.id),
              eq(emailLogs.documentId, inv.id),
              eq(emailLogs.kind, "reminder"),
              inArray(emailLogs.status, ["sent", "sending"]),
            ),
          )
          .orderBy(desc(emailLogs.sentAt))
          .limit(1);

        if (lastReminder?.sentAt) {
          const daysSinceLast = daysBetweenIso(lastReminder.sentAt.slice(0, 10), today);
          if (daysSinceLast < Math.max(7, minDays)) {
            return null;
          }
        }

        const logId = crypto.randomUUID();
        await tx.insert(emailLogs).values({
          id: logId,
          companyId: company.id,
          documentId: inv.id,
          documentNumber: inv.number,
          kind: "reminder",
          recipientEmail: recipient,
          subject,
          body: bodyText,
          status: "sending",
          sentAt: now,
        });
        return logId;
      });

      if (!claimedLogId) {
        summary.remindersSkipped += 1;
        continue;
      }

      try {
        const mailRes = await sendTransactionalEmail({
          to: recipient,
          subject,
          text: bodyText,
          fromName: company.name,
          replyTo: company.email || undefined,
          replyToName: company.name,
        });
        await db
          .update(emailLogs)
          .set({ status: mailRes.status })
          .where(and(eq(emailLogs.id, claimedLogId), eq(emailLogs.companyId, company.id)));
        if (mailRes.status === "sent") {
          summary.remindersSent += 1;
        } else {
          summary.reminderErrors.push({
            invoiceId: inv.id,
            error: mailRes.detail || "Odeslání se nezdařilo.",
          });
        }
      } catch (err) {
        await db
          .update(emailLogs)
          .set({ status: "failed" })
          .where(and(eq(emailLogs.id, claimedLogId), eq(emailLogs.companyId, company.id)));
        summary.reminderErrors.push({
          invoiceId: inv.id,
          error: err instanceof Error ? err.message : "Chyba při odeslání upomínky.",
        });
      }
    }
  }

  return NextResponse.json({ ok: true, ...summary });
}
