import { daysBetweenIso, todayIso } from "@/lib/domain/czech";
import { advanceRecurringDate, daysInMonth } from "@/lib/domain/recurring";
import type { ImportInvoice, ImportRecurringInvoice } from "./bundle";

function normalizeKeyText(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    // Strip month/year tokens like "10/2026", "2026", "Q1" so recurring series group together
    .replace(/\b\d{1,2}\/\d{4}\b/g, "")
    .replace(/\b20\d{2}\b/g, "")
    .replace(/\bq[1-4]\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isLastDayOfMonth(isoDate: string): boolean {
  const [y, m, d] = isoDate.split("-").map(Number);
  if (!y || !m || !d) return false;
  return d === daysInMonth(y, m);
}

interface DetectedCadence {
  frequency: "weekly" | "monthly" | "quarterly" | "yearly";
  intervalCount: number;
  confidence: "high" | "medium";
}

function classifyCadence(gapsDays: number[]): DetectedCadence | null {
  if (gapsDays.length === 0) return null;
  const sorted = [...gapsDays].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];

  const candidates: Array<{
    target: number;
    tol: number;
    frequency: DetectedCadence["frequency"];
    intervalCount: number;
  }> = [
    { target: 7, tol: 2, frequency: "weekly", intervalCount: 1 },
    { target: 14, tol: 3, frequency: "weekly", intervalCount: 2 },
    { target: 30.4, tol: 6, frequency: "monthly", intervalCount: 1 },
    { target: 61, tol: 9, frequency: "monthly", intervalCount: 2 },
    { target: 91.3, tol: 12, frequency: "quarterly", intervalCount: 1 },
    { target: 182.5, tol: 16, frequency: "monthly", intervalCount: 6 },
    { target: 365.25, tol: 22, frequency: "yearly", intervalCount: 1 },
  ];

  const matched = candidates.find((c) => Math.abs(median - c.target) <= c.tol);
  if (!matched) return null;

  const consistentCount = gapsDays.filter(
    (g) => Math.abs(g - matched.target) <= matched.tol * 1.4,
  ).length;
  const ratio = consistentCount / gapsDays.length;
  if (ratio < 0.6) return null;

  return {
    frequency: matched.frequency,
    intervalCount: matched.intervalCount,
    confidence: gapsDays.length >= 2 && ratio >= 0.8 ? "high" : "medium",
  };
}

function computeFutureNextRunDate(
  latestIssueDate: string,
  frequency: string,
  intervalCount: number,
  issueLastDayOfMonth: boolean,
  referenceToday: string,
): string {
  let next = advanceRecurringDate(latestIssueDate, frequency, intervalCount, issueLastDayOfMonth);
  let guard = 0;
  while (next <= referenceToday && guard < 120) {
    next = advanceRecurringDate(next, frequency, intervalCount, issueLastDayOfMonth);
    guard += 1;
  }
  return next;
}

/**
 * Analyzes imported historical invoices (for non-API plans like Zdarma / Základní)
 * and proposes recurring_invoices templates whenever a customer is billed on a regular cadence.
 */
export function detectRecurringFromInvoices(
  invoices: ImportInvoice[],
  existingRecurring: ImportRecurringInvoice[] = [],
  referenceToday = todayIso(),
): ImportRecurringInvoice[] {
  const eligible = invoices.filter(
    (inv) => (inv.docType === "invoice" || inv.docType === "proforma") && inv.status !== "cancelled",
  );
  if (eligible.length < 2) return [];

  // Existing keys to avoid proposing duplicates of templates already imported from XLSX/API
  const existingKeys = new Set(
    existingRecurring.map(
      (r) =>
        `${normalizeKeyText(r.customer.ico || r.customer.name)}::${normalizeKeyText(r.description || r.name)}`,
    ),
  );

  // Group by customer + normalized description/item signature + currency
  const groups = new Map<string, ImportInvoice[]>();
  for (const inv of eligible) {
    const custKey = normalizeKeyText(inv.customer.ico || inv.customer.name);
    if (!custKey) continue;
    const descSource = inv.description || inv.items[0]?.description || "";
    const descKey = normalizeKeyText(descSource);
    if (!descKey) continue;

    const key = `${custKey}::${descKey}::${inv.currency.toUpperCase()}::${inv.docType}`;
    const arr = groups.get(key) ?? [];
    arr.push(inv);
    groups.set(key, arr);
  }

  const detected: ImportRecurringInvoice[] = [];

  for (const [, group] of groups.entries()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => a.issueDate.localeCompare(b.issueDate));

    // Deduplicate same-date invoices inside a series
    const uniqueByDate: ImportInvoice[] = [];
    for (const inv of sorted) {
      const prev = uniqueByDate[uniqueByDate.length - 1];
      if (!prev || prev.issueDate !== inv.issueDate) uniqueByDate.push(inv);
    }
    if (uniqueByDate.length < 2) continue;

    const gaps: number[] = [];
    for (let i = 1; i < uniqueByDate.length; i++) {
      const diff = daysBetweenIso(uniqueByDate[i - 1].issueDate, uniqueByDate[i].issueDate);
      if (diff > 0) gaps.push(diff);
    }

    const cadence = classifyCadence(gaps);
    if (!cadence) continue;

    const first = uniqueByDate[0];
    const latest = uniqueByDate[uniqueByDate.length - 1];

    // Check if the series looks reasonably recent (within 2.5x expected cadence of today)
    const daysSinceLatest = daysBetweenIso(latest.issueDate, referenceToday);
    const maxStaleDays =
      cadence.frequency === "yearly"
        ? 550
        : cadence.frequency === "quarterly"
          ? 240
          : cadence.frequency === "monthly"
            ? Math.max(120, cadence.intervalCount * 75)
            : 45;
    const looksActive = daysSinceLatest <= maxStaleDays;

    const dedupeKey = `${normalizeKeyText(latest.customer.ico || latest.customer.name)}::${normalizeKeyText(latest.description || latest.items[0]?.description || "")}`;
    if (existingKeys.has(dedupeKey)) continue;

    const allLastDay =
      uniqueByDate.length >= 2 && uniqueByDate.every((inv) => isLastDayOfMonth(inv.issueDate));
    const duzpLastDay =
      uniqueByDate.length >= 2 &&
      uniqueByDate.every((inv) => inv.duzp !== inv.issueDate && isLastDayOfMonth(inv.duzp));

    const dueDays = Math.max(0, Math.min(365, daysBetweenIso(latest.issueDate, latest.dueDate)));
    const nextRunDate = computeFutureNextRunDate(
      latest.issueDate,
      cadence.frequency,
      cadence.intervalCount,
      allLastDay,
      referenceToday,
    );

    // Check price consistency to refine confidence
    const prevTotal = uniqueByDate[uniqueByDate.length - 2].totalMinor;
    const priceStable =
      prevTotal > 0 && Math.abs(latest.totalMinor - prevTotal) / prevTotal <= 0.15;
    const confidence: "high" | "medium" =
      cadence.confidence === "high" || (uniqueByDate.length >= 2 && priceStable)
        ? "high"
        : "medium";

    const nameBase = latest.description || latest.items[0]?.description || "Pravidelná faktura";
    const templateName = `${latest.customer.name} — ${nameBase}`.slice(0, 120);

    detected.push({
      externalId: `detected-rec:${dedupeKey}`,
      name: templateName,
      docType: latest.docType === "proforma" ? "proforma" : "invoice",
      sequenceExternalId: latest.sequenceExternalId,
      contactExternalId: latest.contactExternalId,
      customer: latest.customer,
      orderNumber: latest.orderNumber,
      description: latest.description || nameBase,
      frequency: cadence.frequency,
      intervalCount: cadence.intervalCount,
      startDate: first.issueDate,
      nextRunDate,
      issueLastDayOfMonth: allLastDay,
      endMode: "never",
      endDate: null,
      maxOccurrences: null,
      issuedCount: uniqueByDate.length,
      duzpMode: duzpLastDay ? "last_day_of_month" : "issue_date",
      dueDays: dueDays || 14,
      paymentMethod: latest.paymentMethod || "bank_transfer",
      bankAccountExternalId: null,
      constantSymbol: latest.constantSymbol || "0308",
      currency: latest.currency || "CZK",
      vatMode: latest.vatMode,
      priceType: latest.priceType,
      printLanguage: latest.printLanguage,
      discountPercent: latest.discountPercent,
      items:
        latest.items.length > 0
          ? latest.items
          : [
              {
                description: latest.description || nameBase,
                quantityMilli: 1000,
                unit: "ks",
                unitPriceMinor: latest.subtotalMinor || latest.totalMinor,
                priceType: latest.priceType,
                catalogExternalId: null,
                vatRate: latest.vatMode === "standard" ? 21 : 0,
                subtotalMinor: latest.subtotalMinor,
                vatMinor: latest.vatTotalMinor,
                totalMinor: latest.totalMinor,
              },
            ],
      noteBefore: latest.noteBefore,
      noteAfter: latest.noteAfter,
      internalNote: `Automaticky detekováno z ${uniqueByDate.length} historických dokladů.`,
      tags: latest.tags,
      sendEmail: false,
      sendCopyToSelf: false,
      sendToAccountant: false,
      sendToOtherEmails: "",
      active: looksActive,
      lastRunAt: `${latest.issueDate}T00:00:00.000Z`,
      detectedFromHistory: true,
      detectionConfidence: confidence,
      matchedInvoiceExternalIds: uniqueByDate.map((inv) => inv.externalId),
    });
  }

  return detected.sort((a, b) => Number(b.active) - Number(a.active) || b.issuedCount - a.issuedCount);
}

/**
 * When a user exports iDoklad's `/RecurringInvoice` list as XLSX/CSV (which only contains
 * summary columns, not line-item details), enrich each row with the line items, due days,
 * and full customer details from the latest matching historical invoice!
 */
export function enrichRecurringFromHistory(
  recurringList: ImportRecurringInvoice[],
  invoices: ImportInvoice[],
): ImportRecurringInvoice[] {
  if (recurringList.length === 0 || invoices.length === 0) return recurringList;

  const sortedInvoices = [...invoices].sort((a, b) => b.issueDate.localeCompare(a.issueDate));

  return recurringList.map((rec) => {
    const recIco = rec.customer.ico.replace(/\D/g, "");
    const recNameKey = normalizeKeyText(rec.customer.name);
    const descKey = normalizeKeyText(rec.description || rec.name);

    const matching = sortedInvoices.filter((inv) => {
      const invIco = inv.customer.ico.replace(/\D/g, "");
      const invNameKey = normalizeKeyText(inv.customer.name);
      const customerMatches =
        (recIco && invIco && recIco === invIco) ||
        (recNameKey && invNameKey && recNameKey === invNameKey);
      if (!customerMatches) return false;
      const idKey = normalizeKeyText(inv.description || inv.items[0]?.description || "");
      return !descKey || idKey.includes(descKey) || descKey.includes(idKey);
    });

    const latest = matching[0];
    if (!latest) return rec;

    const dueDays = Math.max(0, Math.min(365, daysBetweenIso(latest.issueDate, latest.dueDate)));

    return {
      ...rec,
      contactExternalId: rec.contactExternalId ?? latest.contactExternalId,
      customer: {
        ...latest.customer,
        name: rec.customer.name || latest.customer.name,
      },
      dueDays: dueDays > 0 ? dueDays : rec.dueDays || 14,
      vatMode: latest.vatMode,
      priceType: latest.priceType,
      printLanguage: latest.printLanguage,
      constantSymbol: rec.constantSymbol || latest.constantSymbol || "0308",
      paymentMethod: rec.paymentMethod || latest.paymentMethod,
      items:
        latest.items.length > 0 && (rec.items.length <= 1 || rec.items[0]?.unitPriceMinor === 0)
          ? latest.items
          : rec.items,
      issuedCount: rec.issuedCount || matching.length,
      matchedInvoiceExternalIds: matching.map((m) => m.externalId),
    };
  });
}
