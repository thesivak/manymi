import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  numberSequences,
  recurringInvoices,
  type Company,
} from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { todayIso } from "@/lib/domain/czech";
import { DocumentDomainError } from "@/lib/domain/documents";
import { type VatMode } from "@/lib/domain/money";
import { deriveVatModeFromRegime, type VatRegime } from "@/lib/domain/tax";
import { isScheduleFinished, normalizeStartDate } from "@/lib/domain/recurring";
import {
  generateInvoiceFromRecurring,
  RecurringRunError,
} from "@/lib/domain/recurring-runner";
import { isUniqueViolation, NumberingError } from "@/lib/domain/numbering";
import {
  assertCompanyRefs,
  normalizeRefId,
  requireWriteAccess,
} from "@/lib/permissions";

function errorResponseFor(err: unknown): NextResponse | null {
  if (
    err instanceof NumberingError ||
    err instanceof RecurringRunError ||
    err instanceof DocumentDomainError
  ) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  if (isUniqueViolation(err)) {
    return NextResponse.json(
      { error: "Doklad s tímto číslem už existuje. Zkontrolujte číselnou řadu v nastavení." },
      { status: 409 },
    );
  }
  return null;
}

function parseSchedulePayload(body: Record<string, unknown>, company: Company, today: string) {
  const startDateRaw =
    typeof body.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.startDate)
      ? body.startDate
      : today;
  const issueLastDayOfMonth = Boolean(body.issueLastDayOfMonth);
  const startDate = normalizeStartDate(startDateRaw, issueLastDayOfMonth);
  const docType = body.docType === "proforma" ? "proforma" : "invoice";
  const endMode =
    body.endMode === "after_date" || body.endMode === "after_count" ? body.endMode : "never";
  const endDate =
    endMode === "after_date" &&
    typeof body.endDate === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(body.endDate)
      ? body.endDate
      : null;
  const maxOccurrences =
    endMode === "after_count" ? Math.max(1, Number(body.maxOccurrences) || 1) : null;

  const validVatModes: VatMode[] = ["standard", "non_vat", "reverse_charge"];
  const validVatRegimes: VatRegime[] = [
    "domestic",
    "domestic_rc_92a",
    "eu_service_rc",
    "eu_goods_exempt",
    "export_goods_exempt",
    "third_country_service",
    "exempt_without_credit",
    "non_vat",
  ];
  const explicitRegime = validVatRegimes.includes(body.vatRegime as VatRegime)
    ? (body.vatRegime as VatRegime)
    : undefined;
  const vatMode = explicitRegime
    ? deriveVatModeFromRegime(explicitRegime)
    : validVatModes.includes(body.vatMode as VatMode)
      ? (body.vatMode as VatMode)
      : company.vatPayer
        ? "standard"
        : "non_vat";
  const vatRegime = explicitRegime ?? (vatMode === "non_vat" ? "non_vat" : "");
  const pdpCode = typeof body.pdpCode === "string" ? body.pdpCode.trim() : "";

  const tags = Array.isArray(body.tags)
    ? body.tags.map((t) => String(t).trim()).filter(Boolean)
    : [];

  return {
    name: typeof body.name === "string" ? body.name.trim() : "",
    docType,
    sequenceId: normalizeRefId(body.sequenceId),
    contactId: normalizeRefId(body.contactId),
    customerSnapshotJson: JSON.stringify(body.customer ?? {}),
    orderNumber: typeof body.orderNumber === "string" ? body.orderNumber.trim() : "",
    description: typeof body.description === "string" ? body.description.trim() : "",
    frequency:
      typeof body.frequency === "string" &&
      ["daily", "weekly", "monthly", "quarterly", "yearly"].includes(body.frequency)
        ? body.frequency
        : "monthly",
    intervalCount: Math.max(1, Math.floor(Number(body.intervalCount) || 1)),
    startDate,
    nextRunDate: startDate,
    issueLastDayOfMonth,
    endMode,
    endDate,
    maxOccurrences,
    duzpMode: body.duzpMode === "last_day_of_month" ? "last_day_of_month" : "issue_date",
    dueDays: Math.max(
      0,
      Math.min(365, Number.isFinite(Number(body.dueDays)) ? Number(body.dueDays) : company.defaultDueDays),
    ),
    paymentMethod:
      typeof body.paymentMethod === "string" && body.paymentMethod
        ? body.paymentMethod
        : "bank_transfer",
    bankAccountId: normalizeRefId(body.bankAccountId),
    constantSymbol:
      typeof body.constantSymbol === "string" ? body.constantSymbol.trim() : "0308",
    currency: typeof body.currency === "string" && body.currency ? body.currency : "CZK",
    vatMode,
    vatRegime,
    pdpCode,
    priceType: body.priceType === "with_vat" ? "with_vat" : "without_vat",
    printLanguage: body.printLanguage === "en" ? "en" : "cs",
    discountPercent: Math.max(0, Math.min(100, Number(body.discountPercent) || 0)),
    itemsJson: JSON.stringify(Array.isArray(body.items) ? body.items : []),
    noteBefore: typeof body.noteBefore === "string" ? body.noteBefore : "",
    noteAfter: typeof body.noteAfter === "string" ? body.noteAfter : "",
    internalNote: typeof body.internalNote === "string" ? body.internalNote : "",
    tagsJson: JSON.stringify(tags),
    sendEmail: Boolean(body.sendEmail),
    sendCopyToSelf: Boolean(body.sendCopyToSelf),
    sendToAccountant: Boolean(body.sendToAccountant),
    sendToOtherEmails:
      typeof body.sendToOtherEmails === "string" ? body.sendToOtherEmails.trim() : "",
  };
}

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const list = await db
    .select()
    .from(recurringInvoices)
    .where(eq(recurringInvoices.companyId, ctx.activeCompany.id))
    .orderBy(desc(recurringInvoices.createdAt));

  return NextResponse.json({ data: list });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Neplatný požadavek." }, { status: 400 });

  const now = new Date().toISOString();
  const today = todayIso();

  // 1. Run single recurring schedule now
  if (body.action === "run_now" && typeof body.id === "string") {
    const [rec] = await db
      .select()
      .from(recurringInvoices)
      .where(
        and(
          eq(recurringInvoices.id, body.id),
          eq(recurringInvoices.companyId, ctx.activeCompany.id),
        ),
      );
    if (!rec) {
      return NextResponse.json({ error: "Pravidelná faktura nenalezena." }, { status: 404 });
    }
    try {
      const created = await generateInvoiceFromRecurring(rec, ctx.activeCompany, today);
      return NextResponse.json({ ok: true, ...created }, { status: 201 });
    } catch (err) {
      const res = errorResponseFor(err);
      if (res) return res;
      throw err;
    }
  }

  // 2. Duplicate recurring template (iDoklad "Kopírovat vzor")
  if (body.action === "duplicate" && typeof body.id === "string") {
    const [rec] = await db
      .select()
      .from(recurringInvoices)
      .where(
        and(
          eq(recurringInvoices.id, body.id),
          eq(recurringInvoices.companyId, ctx.activeCompany.id),
        ),
      );
    if (!rec) {
      return NextResponse.json({ error: "Pravidelná faktura nenalezena." }, { status: 404 });
    }
    const copyId = crypto.randomUUID();
    await db.insert(recurringInvoices).values({
      ...rec,
      id: copyId,
      name: `${rec.name} (kopie)`,
      issuedCount: 0,
      lastRunAt: null,
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    return NextResponse.json({ ok: true, id: copyId }, { status: 201 });
  }

  // 3. Run all due active recurring schedules (nextRunDate <= today)
  if (body.action === "run_due") {
    const all = await db
      .select()
      .from(recurringInvoices)
      .where(
        and(
          eq(recurringInvoices.companyId, ctx.activeCompany.id),
          eq(recurringInvoices.active, true),
        ),
      );
    const due = all.filter((r) => r.nextRunDate <= today && !isScheduleFinished(r));
    const generated: Array<{ invoiceId: string; number: string; emailError?: string }> = [];
    const failed: Array<{ recurringId: string; name: string; error: string }> = [];
    for (const rec of due) {
      try {
        const created = await generateInvoiceFromRecurring(rec, ctx.activeCompany, today, {
          onlyIfDue: true,
        });
        if (created) generated.push(created);
      } catch (err) {
        if (!errorResponseFor(err)) throw err;
        failed.push({
          recurringId: rec.id,
          name: rec.name,
          error: isUniqueViolation(err)
            ? "Doklad s tímto číslem už existuje."
            : (err as Error).message,
        });
      }
    }
    return NextResponse.json(
      { ok: failed.length === 0, count: generated.length, generated, failed },
      { status: 201 },
    );
  }

  // 4. Create new recurring invoice schedule
  const payload = parseSchedulePayload(body, ctx.activeCompany, today);
  if (!payload.name) {
    return NextResponse.json({ error: "Zadejte název vzoru pravidelné faktury." }, { status: 400 });
  }
  const invalidRef = await assertCompanyRefs(ctx.activeCompany.id, {
    contact: payload.contactId,
    bankAccount: payload.bankAccountId,
    sequence: payload.sequenceId,
  });
  if (invalidRef) return invalidRef;

  if (payload.sequenceId) {
    const [seq] = await db
      .select({ docType: numberSequences.docType, name: numberSequences.name })
      .from(numberSequences)
      .where(
        and(
          eq(numberSequences.id, payload.sequenceId),
          eq(numberSequences.companyId, ctx.activeCompany.id),
        ),
      )
      .limit(1);
    if (seq && seq.docType !== payload.docType) {
      return NextResponse.json(
        {
          error: `Číselná řada „${seq.name}“ nepatří k typu dokladu „${payload.docType === "proforma" ? "Zálohová faktura" : "Faktura vydaná"}“. Vyberte odpovídající řadu.`,
        },
        { status: 400 },
      );
    }
  }

  const id = crypto.randomUUID();
  await db.insert(recurringInvoices).values({
    id,
    companyId: ctx.activeCompany.id,
    ...payload,
    description: payload.description || payload.name,
    issuedCount: 0,
    active: true,
    createdAt: now,
    updatedAt: now,
  });

  return NextResponse.json({ id }, { status: 201 });
}

export async function PATCH(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.id !== "string") {
    return NextResponse.json({ error: "Chybí id." }, { status: 400 });
  }

  const now = new Date().toISOString();

  // Quick toggle active/paused
  if (typeof body.active === "boolean" && Object.keys(body).length <= 2) {
    await db
      .update(recurringInvoices)
      .set({ active: body.active, updatedAt: now })
      .where(
        and(
          eq(recurringInvoices.id, body.id),
          eq(recurringInvoices.companyId, ctx.activeCompany.id),
        ),
      );
    return NextResponse.json({ ok: true });
  }

  // Full edit of recurring schedule
  const today = todayIso();
  const payload = parseSchedulePayload(body, ctx.activeCompany, today);
  if (!payload.name) {
    return NextResponse.json({ error: "Zadejte název vzoru pravidelné faktury." }, { status: 400 });
  }
  const invalidRef = await assertCompanyRefs(ctx.activeCompany.id, {
    contact: payload.contactId,
    bankAccount: payload.bankAccountId,
    sequence: payload.sequenceId,
  });
  if (invalidRef) return invalidRef;

  if (payload.sequenceId) {
    const [seq] = await db
      .select({ docType: numberSequences.docType, name: numberSequences.name })
      .from(numberSequences)
      .where(
        and(
          eq(numberSequences.id, payload.sequenceId),
          eq(numberSequences.companyId, ctx.activeCompany.id),
        ),
      )
      .limit(1);
    if (seq && seq.docType !== payload.docType) {
      return NextResponse.json(
        {
          error: `Číselná řada „${seq.name}“ nepatří k typu dokladu „${payload.docType === "proforma" ? "Zálohová faktura" : "Faktura vydaná"}“. Vyberte odpovídající řadu.`,
        },
        { status: 400 },
      );
    }
  }

  await db
    .update(recurringInvoices)
    .set({
      ...payload,
      description: payload.description || payload.name,
      active: typeof body.active === "boolean" ? body.active : true,
      updatedAt: now,
    })
    .where(
      and(
        eq(recurringInvoices.id, body.id),
        eq(recurringInvoices.companyId, ctx.activeCompany.id),
      ),
    );

  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chybí id." }, { status: 400 });

  await db
    .delete(recurringInvoices)
    .where(and(eq(recurringInvoices.id, id), eq(recurringInvoices.companyId, ctx.activeCompany.id)));
  return NextResponse.json({ ok: true });
}
