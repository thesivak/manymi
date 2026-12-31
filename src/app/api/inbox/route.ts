import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { inboxItems, purchases } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { lookupAresByIco } from "@/lib/domain/ares";
import { extractDocumentMetadata, type InboxExtractedData } from "@/lib/domain/bank-and-inbox";
import { todayIso } from "@/lib/domain/czech";
import {
  DocumentDomainError,
  getClosedThroughDuzp,
  recordDocumentAudit,
  resolveDocumentFx,
} from "@/lib/domain/documents";
import { convertMinorToCzk } from "@/lib/domain/money";
import { allocateDocumentNumber, NumberingError } from "@/lib/domain/numbering";
import { withPurchaseClassification } from "@/lib/domain/purchases";
import { normalizeCompanyVatStatus } from "@/lib/domain/tax";
import { requireWriteAccess } from "@/lib/permissions";

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const list = await db
    .select({
      id: inboxItems.id,
      filename: inboxItems.filename,
      mimeType: inboxItems.mimeType,
      sizeBytes: inboxItems.sizeBytes,
      status: inboxItems.status,
      extractedJson: inboxItems.extractedJson,
      convertedPurchaseId: inboxItems.convertedPurchaseId,
      createdAt: inboxItems.createdAt,
    })
    .from(inboxItems)
    .where(eq(inboxItems.companyId, ctx.activeCompany.id))
    .orderBy(desc(inboxItems.createdAt));

  return NextResponse.json({
    data: list.map((item) => ({
      ...item,
      extracted: JSON.parse(item.extractedJson) as InboxExtractedData,
    })),
  });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const formData = await req.formData().catch(() => null);
  const file = formData?.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json(
      { error: "Nahrajte soubor (PDF, ISDOC XML, obrázek nebo text)." },
      { status: 400 },
    );
  }
  if (file.size > 5 * 1024 * 1024) {
    return NextResponse.json({ error: "Maximální velikost souboru pro Inbox je 5 MB." }, { status: 400 });
  }

  const buf = Buffer.from(await file.arrayBuffer());
  const textSample = buf.toString("utf8");
  const extracted = extractDocumentMetadata(file.name, textSample);

  if (extracted.supplierIco && !extracted.supplierName) {
    try {
      const ares = await lookupAresByIco(extracted.supplierIco);
      extracted.supplierName = ares.name;
      if (!extracted.supplierDic && ares.dic) extracted.supplierDic = ares.dic;
    } catch {
      // ignore ARES lookup failure during extraction
    }
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.insert(inboxItems).values({
    id,
    companyId: ctx.activeCompany.id,
    filename: file.name,
    mimeType: file.type || "application/octet-stream",
    sizeBytes: file.size,
    contentBase64: buf.toString("base64"),
    status: "pending",
    extractedJson: JSON.stringify(extracted),
    createdAt: now,
  });

  return NextResponse.json({ id, extracted }, { status: 201 });
}

export async function PATCH(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const body = (await req.json().catch(() => null)) as {
    id?: string;
    docType?: "received_invoice" | "receipt";
  } | null;
  if (!body?.id) return NextResponse.json({ error: "Chybí id položky Inboxu." }, { status: 400 });

  const [item] = await db
    .select()
    .from(inboxItems)
    .where(and(eq(inboxItems.id, body.id), eq(inboxItems.companyId, ctx.activeCompany.id)));
  if (!item) return NextResponse.json({ error: "Položka Inboxu nenalezena." }, { status: 404 });
  if (item.status === "processed" && item.convertedPurchaseId) {
    return NextResponse.json(
      { ok: true, purchaseId: item.convertedPurchaseId, alreadyProcessed: true },
      { status: 200 },
    );
  }

  const ext = JSON.parse(item.extractedJson) as InboxExtractedData;
  const today = todayIso();
  const now = new Date().toISOString();
  const docType = body.docType === "receipt" ? "receipt" : "received_invoice";
  const issueDate = ext.issueDate || today;
  const duzp = ext.duzp || issueDate;
  const currency = (ext.currency || "CZK").toUpperCase();

  // Pro cizí měnu použijeme vytěžený kurz nebo autoritativní ČNB kurz k DUZP (nikdy tiché 1:1)
  let fx;
  try {
    const parsedExtRate = ext.exchangeRate ? Number(String(ext.exchangeRate).replace(",", ".")) : NaN;
    fx = await resolveDocumentFx({
      currency,
      duzp,
      exchangeRate: Number.isFinite(parsedExtRate) && parsedExtRate > 0 ? ext.exchangeRate : null,
      exchangeRateAmount: ext.exchangeRateAmount ?? 1,
      exchangeRateSource: Number.isFinite(parsedExtRate) && parsedExtRate > 0 ? "import" : "cnb",
      allowTrustedImport: true,
      strict: currency !== "CZK",
    });
  } catch (err) {
    if (err instanceof DocumentDomainError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  // Zachovat skutečné znaménkové částky a sazby z ISDOC (vč. záporných dobropisů!)
  const totalMinor = Number.isFinite(ext.totalMinor) ? Math.round(ext.totalMinor) : 0;
  const hasExplicitBreakdown =
    typeof ext.subtotalMinor === "number" && typeof ext.vatTotalMinor === "number";
  const isVat =
    ext.vatApplicable !== undefined
      ? ext.vatApplicable
      : ctx.activeCompany.vatPayer && (ext.vatTotalMinor ?? 0) !== 0;
  const subtotalMinor = hasExplicitBreakdown
    ? ext.subtotalMinor!
    : isVat
      ? Math.round((totalMinor * 100) / 121)
      : totalMinor;
  const vatTotalMinor = hasExplicitBreakdown ? ext.vatTotalMinor! : totalMinor - subtotalMinor;

  const subtotalCzkMinor = convertMinorToCzk(subtotalMinor, currency, fx.rateNumeric, fx.amount);
  const vatTotalCzkMinor = convertMinorToCzk(vatTotalMinor, currency, fx.rateNumeric, fx.amount);
  const totalCzkMinor = convertMinorToCzk(totalMinor, currency, fx.rateNumeric, fx.amount);

  const purchaseId = crypto.randomUUID();

  try {
    const outcome = await db.transaction(async (tx) => {
      // Atomické zamknutí a převzetí položky Inboxu — zabrání duplicitní konverzi při double-clicku
      const [lockedItem] = await tx
        .select()
        .from(inboxItems)
        .where(and(eq(inboxItems.id, item.id), eq(inboxItems.companyId, ctx.activeCompany.id)))
        .for("update");
      if (!lockedItem) throw new NumberingError("Položka Inboxu nenalezena.", 404);
      if (lockedItem.status === "processed" && lockedItem.convertedPurchaseId) {
        return { purchaseId: lockedItem.convertedPurchaseId, number: "", alreadyProcessed: true };
      }

      const closedThrough = await getClosedThroughDuzp(tx, ctx.activeCompany.id);
      if (closedThrough && duzp <= closedThrough) {
        throw new NumberingError(
          `Období do ${closedThrough} je účetně uzavřeno (uzávěrka). Doklad k DUZP ${duzp} nelze zaúčtovat.`,
          409,
        );
      }

      const allocated = await allocateDocumentNumber(tx, {
        companyId: ctx.activeCompany.id,
        docType,
        issueDate,
      });

      await tx.insert(purchases).values({
        id: purchaseId,
        companyId: ctx.activeCompany.id,
        docType,
        number: allocated.number,
        externalNumber: ext.externalNumber || item.filename,
        supplierId: null,
        supplierSnapshotJson: JSON.stringify({
          name: ext.supplierName || "Dodavatel z Inboxu",
          ico: ext.supplierIco || "",
          dic: ext.supplierDic || "",
        }),
        description: ext.description || item.filename,
        receivedDate: today,
        issueDate,
        duzp,
        dueDate: ext.dueDate || issueDate,
        variableSymbol: ext.variableSymbol || "",
        paymentMethod: docType === "receipt" ? "card" : "bank_transfer",
        currency,
        exchangeRate: fx.rate,
        exchangeRateAmount: fx.amount,
        exchangeRateDate: fx.date || duzp,
        exchangeRateSource: fx.source,
        vatMode: isVat ? "standard" : "non_vat",
        vatRegime: isVat ? "domestic" : "non_vat",
        status: "active",
        subtotalMinor,
        vatTotalMinor,
        totalMinor,
        subtotalCzkMinor,
        vatTotalCzkMinor,
        totalCzkMinor,
        paidMinor: docType === "receipt" || ext.isPaidAdvanceTaxDoc ? totalMinor : 0,
        paidAt: docType === "receipt" ? today : ext.isPaidAdvanceTaxDoc ? duzp : null,
        itemsJson: JSON.stringify(
          withPurchaseClassification(
            ext.items && ext.items.length > 0
              ? ext.items
              : [
                  {
                    description: ext.description || item.filename,
                    quantityMilli: 1000,
                    unit: "ks",
                    unitPriceMinor: subtotalMinor,
                    vatRate: isVat ? 21 : 0,
                  },
                ],
            {
              vatStatus: normalizeCompanyVatStatus(ctx.activeCompany.vatStatus, ctx.activeCompany.vatPayer),
              vatRegime: isVat ? "domestic" : "non_vat",
              supplier: { dic: ext.supplierDic },
            },
          ),
        ),
        note: `Vytěženo z Inboxu (${item.filename})`,
        createdAt: now,
        updatedAt: now,
      });

      await tx
        .update(inboxItems)
        .set({ status: "processed", convertedPurchaseId: purchaseId })
        .where(and(eq(inboxItems.id, item.id), eq(inboxItems.companyId, ctx.activeCompany.id)));

      await recordDocumentAudit(tx, {
        companyId: ctx.activeCompany.id,
        docKind: "purchase",
        documentId: purchaseId,
        action: "issued",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "inbox",
        detail: { number: allocated.number, inboxItemId: item.id, currency, exchangeRate: fx.rate },
        now,
      });

      return { purchaseId, number: allocated.number, alreadyProcessed: false };
    });

    return NextResponse.json({ ok: true, ...outcome });
  } catch (err) {
    if (err instanceof NumberingError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}

export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chybí id." }, { status: 400 });

  await db
    .delete(inboxItems)
    .where(and(eq(inboxItems.id, id), eq(inboxItems.companyId, ctx.activeCompany.id)));
  return NextResponse.json({ ok: true });
}
