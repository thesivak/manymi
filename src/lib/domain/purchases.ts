/**
 * Přijaté doklady (nákup): založení dokladu a zápis úhrady. Stejnou cestou jdou
 * webové REST API (`/api/purchases`) i MCP nástroje pro přijaté faktury.
 */
import crypto from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { companies, payments, purchases, type Purchase } from "@/db/schema";
import { insertDocumentAttachment, type AttachmentFile } from "./attachments";
import { checkDailyCashLimit, normalizePartyIco, normalizePartyKey } from "./cash-limit";
import { findOrCreateContact } from "./contacts";
import { normalizeDic } from "./czech";
import {
  DocumentDomainError,
  getClosedThroughDuzp,
  recordDocumentAudit,
  resolveDocumentFx,
} from "./documents";
import { calculateInvoiceTotals, type PriceType, type VatMode } from "./money";
import {
  allocateDocumentNumber,
  isUniqueViolation,
  NumberingError,
  type DbTransaction,
} from "./numbering";
import {
  materializeLegacyPurchasePaymentIfNeeded,
  nextPaidState,
  purchasePaymentEligibility,
  SettlementError,
  validatePaymentAmount,
} from "./settlement";
import { normalizeCompanyVatStatus, type CompanyVatStatus, type VatRegime } from "./tax";
import {
  defaultPurchaseVatClassification,
  usesVatClassification,
  validateVatClassification,
} from "./vat-classification";

export const PURCHASE_PAYMENT_METHODS = ["bank_transfer", "cash", "card"] as const;
export type PurchasePaymentMethod = (typeof PURCHASE_PAYMENT_METHODS)[number];

export interface PurchaseSupplier {
  name: string;
  ico: string;
  dic: string;
  street: string;
  city: string;
  zip: string;
  country?: string;
}

export interface PurchaseItem {
  description: string;
  quantityMilli: number;
  unit: string;
  unitPriceMinor: number;
  vatRate: number;
  priceType?: PriceType;
  /** Členění DPH; bez uvedení se doplní podle režimu. Neplátce ho nemá. */
  vatClassification?: string | null;
}

/** Nákup nemá koncepty, členění se proto doplní hned při zápisu. Neplátci se klíč do položek nepíše. */
export function withPurchaseClassification<T extends { description: string; vatRate: number; vatClassification?: string | null }>(
  items: T[],
  ctx: { vatStatus: CompanyVatStatus; vatRegime: VatRegime; supplier: { country?: string; dic?: string } },
): T[] {
  return items.map((it) => {
    const { vatClassification, ...rest } = it;
    if (!usesVatClassification(ctx.vatStatus)) return rest as T;
    const explicit = vatClassification?.trim() || null;
    const error = validateVatClassification("purchase", explicit);
    if (error) throw new DocumentDomainError(`Položka „${it.description}“: ${error}`, 400);
    const code =
      explicit ??
      defaultPurchaseVatClassification({
        vatStatus: ctx.vatStatus,
        vatRegime: ctx.vatRegime,
        vatRate: it.vatRate,
        supplierCountry: ctx.supplier.country,
        supplierDic: ctx.supplier.dic,
      });
    return { ...rest, vatClassification: code } as T;
  });
}

export interface CreatePurchaseInput {
  companyId: string;
  actorUserId?: string | null;
  actorLabel: string;
  docType: "received_invoice" | "receipt";
  /** Vlastní číslo dokladu; prázdné = další z číselné řady. */
  requestedNumber?: string;
  /** Číslo dokladu dodavatele. */
  externalNumber: string;
  supplierId: string | null;
  supplier: PurchaseSupplier;
  /** Bez `supplierId` najde dodavatele v adresáři, nebo ho tam založí. */
  saveContact?: boolean;
  description: string;
  receivedDate: string;
  issueDate: string;
  duzp: string;
  dueDate: string;
  variableSymbol: string;
  paymentMethod: string;
  currency: string;
  exchangeRate?: string | number | null;
  exchangeRateAmount?: number | null;
  exchangeRateDate?: string | null;
  exchangeRateSource?: string | null;
  vatMode: VatMode;
  vatRegime: VatRegime;
  items: PurchaseItem[];
  paid: boolean;
  /** Datum úhrady u `paid`; výchozí datum vystavení. */
  paidAt?: string;
  note: string;
  attachment?: AttachmentFile;
  /** Odmítne doklad, pokud už firma eviduje stejné číslo od stejného dodavatele. */
  rejectDuplicate?: boolean;
}

/** Nad touto hranicí už číslo v JS nedrží celé haléře. Sloupce částek jsou BIGINT, ty pojmou víc. */
const fitsExactly = (...values: number[]) => values.every((v) => Math.abs(v) <= Number.MAX_SAFE_INTEGER);

const AMOUNT_RANGE_ERROR = "Částky dokladu jsou příliš velké na přesný výpočet. Zkontrolujte cenu, množství a kurz.";

/** Odmítne položky, u kterých by mezivýpočet (množství × cena, pak × procenta DPH) ztratil přesnost. */
export function assertExactPurchaseItems(items: PurchaseItem[]): void {
  let gross = 0;
  for (const it of items) {
    const product = it.quantityMilli * it.unitPriceMinor;
    gross += (Math.abs(product) / 1000) * (100 + it.vatRate);
    if (!fitsExactly(product, gross)) throw new DocumentDomainError(AMOUNT_RANGE_ERROR);
  }
}

/**
 * Zaeviduje přijatý doklad (vždy rovnou aktivní, nákup nemá koncepty): kurz, součty, číslo z řady,
 * případná úhrada, příloha a auditní záznam v jedné transakci.
 * Chyby: `DocumentDomainError` / `NumberingError` s HTTP stavem a českou hláškou.
 */
export async function createPurchase(input: CreatePurchaseInput): Promise<{ id: string; number: string }> {
  const { companyId, docType, supplier, currency, issueDate, duzp, paymentMethod, paid } = input;
  const now = new Date().toISOString();

  assertExactPurchaseItems(input.items);
  const [company] = await db
    .select({ vatStatus: companies.vatStatus, vatPayer: companies.vatPayer })
    .from(companies)
    .where(eq(companies.id, companyId));
  const items = withPurchaseClassification(input.items, {
    vatStatus: normalizeCompanyVatStatus(company?.vatStatus, company?.vatPayer),
    vatRegime: input.vatRegime,
    supplier,
  });
  const fx = await resolveDocumentFx({
    currency,
    duzp,
    exchangeRate: input.exchangeRate ?? null,
    exchangeRateAmount: input.exchangeRateAmount ?? null,
    exchangeRateDate: input.exchangeRateDate ?? null,
    exchangeRateSource: input.exchangeRateSource ?? "cnb",
    strict: currency !== "CZK",
  });
  const totals = calculateInvoiceTotals({
    items: input.items,
    vatMode: input.vatMode,
    vatRegime: input.vatRegime,
    roundToWhole: false,
    currency,
    exchangeRate: fx.rateNumeric,
    exchangeRateAmount: fx.amount,
  });
  // Součty v měně dokladu i v Kč, včetně mezivýsledku částka × kurz před dělením množstvím.
  const amounts = [
    totals.subtotalMinor, totals.vatTotalMinor, totals.totalMinor,
    totals.subtotalCzkMinor, totals.vatTotalCzkMinor, totals.totalCzkMinor,
  ];
  if (!amounts.every(Number.isSafeInteger) || !fitsExactly(totals.totalMinor * fx.rateNumeric)) {
    throw new DocumentDomainError(AMOUNT_RANGE_ERROR);
  }
  const paidAt = input.paidAt ?? issueDate;
  const id = crypto.randomUUID();

  try {
    return await db.transaction(async (tx) => {
      const closedThrough = await getClosedThroughDuzp(tx, companyId);
      if (closedThrough && duzp <= closedThrough) {
        throw new NumberingError(
          `Období do ${closedThrough} je účetně uzavřeno (uzávěrka). Přijatý doklad k DUZP ${duzp} nelze zaevidovat.`,
          409,
        );
      }

      if (input.rejectDuplicate) {
        // Zámek na firmu: souběžné opakování téhož požadavku nesmí založit doklad dvakrát.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`purchase:${companyId}`}, 0))`,
        );
        const duplicate = await findDuplicatePurchase(tx, input);
        if (duplicate) {
          throw new DocumentDomainError(
            `Doklad ${input.externalNumber} od dodavatele ${supplier.name} už je zaevidovaný jako ${duplicate.number} (id ${duplicate.id}). Nový doklad nevznikl.`,
            409,
          );
        }
      }

      if (paid && paymentMethod === "cash") {
        const cashCheck = await checkDailyCashLimit(tx, {
          companyId,
          date: paidAt,
          amountMinor: totals.totalMinor,
          currency,
          direction: "out",
          counterpartyName: supplier.name,
          counterpartyIco: supplier.ico,
        });
        if (!cashCheck.ok) {
          throw new NumberingError(cashCheck.error, 400);
        }
      }

      const supplierId =
        input.supplierId ??
        (input.saveContact
          ? await findOrCreateContact(tx, {
              companyId,
              party: {
                ...supplier,
                country: supplier.country || "Česká republika",
                vatPayer: Boolean(supplier.dic),
                email: "",
              },
              now,
              matchDicOrName: true,
            })
          : null);

      const { number } = await allocateDocumentNumber(tx, {
        companyId,
        docType,
        issueDate,
        requestedNumber: input.requestedNumber,
      });

      await tx.insert(purchases).values({
        id,
        companyId,
        docType,
        number,
        externalNumber: input.externalNumber,
        supplierId,
        supplierSnapshotJson: JSON.stringify(supplier),
        description: input.description,
        receivedDate: input.receivedDate,
        issueDate,
        duzp,
        dueDate: input.dueDate,
        variableSymbol: input.variableSymbol,
        paymentMethod,
        currency,
        exchangeRate: fx.rate,
        exchangeRateAmount: fx.amount,
        exchangeRateDate: fx.date || null,
        exchangeRateSource: fx.source,
        vatMode: input.vatMode,
        vatRegime: input.vatRegime,
        status: "active",
        subtotalMinor: totals.subtotalMinor,
        vatTotalMinor: totals.vatTotalMinor,
        totalMinor: totals.totalMinor,
        subtotalCzkMinor: totals.subtotalCzkMinor,
        vatTotalCzkMinor: totals.vatTotalCzkMinor,
        totalCzkMinor: totals.totalCzkMinor,
        paidMinor: paid ? totals.totalMinor : 0,
        paidAt: paid ? paidAt : null,
        itemsJson: JSON.stringify(items),
        note: input.note,
        createdAt: now,
        updatedAt: now,
      });

      if (paid && totals.totalMinor > 0) {
        await tx.insert(payments).values({
          id: crypto.randomUUID(),
          companyId,
          direction: "out",
          amountMinor: totals.totalMinor,
          currency,
          paidAt,
          method: paymentMethod,
          variableSymbol: input.variableSymbol,
          purchaseId: id,
          note: `Úhrada nákupu ${number} (${supplier.name})`,
          createdAt: now,
        });
      }

      if (input.attachment) {
        await insertDocumentAttachment(tx, {
          companyId,
          ownerType: "purchase",
          ownerId: id,
          file: input.attachment,
          now,
        });
      }

      await recordDocumentAudit(tx, {
        companyId,
        docKind: "purchase",
        documentId: id,
        action: "issued",
        actorUserId: input.actorUserId,
        actorLabel: input.actorLabel,
        detail: { number, docType, currency, totalMinor: totals.totalMinor },
        now,
      });

      return { id, number };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new NumberingError("Přijatý doklad s tímto číslem už existuje.", 409);
    }
    throw err;
  }
}

type SupplierIdentity = Partial<Pick<PurchaseSupplier, "name" | "ico" | "dic">>;

/** Stejný dodavatel podle IČO, jinak DIČ, jinak názvu (rozhoduje první údaj vyplněný na obou stranách). */
export function isSameSupplier(a: SupplierIdentity, b: SupplierIdentity): boolean {
  const icoA = normalizePartyIco(a.ico);
  const icoB = normalizePartyIco(b.ico);
  if (icoA && icoB) return icoA === icoB;
  const dicA = normalizeDic(a.dic ?? "");
  const dicB = normalizeDic(b.dic ?? "");
  if (dicA && dicB) return dicA === dicB;
  return normalizePartyKey(a.name ?? "") === normalizePartyKey(b.name ?? "");
}

const externalNumberKey = (raw: string) => raw.replace(/\s+/g, "").toLowerCase();

async function findDuplicatePurchase(
  tx: DbTransaction,
  input: Pick<CreatePurchaseInput, "companyId" | "externalNumber" | "supplierId" | "supplier">,
): Promise<Pick<Purchase, "id" | "number"> | null> {
  const key = externalNumberKey(input.externalNumber);
  if (!key) return null;
  const rows = await tx
    .select({
      id: purchases.id,
      number: purchases.number,
      supplierId: purchases.supplierId,
      supplierSnapshotJson: purchases.supplierSnapshotJson,
    })
    .from(purchases)
    .where(
      and(
        eq(purchases.companyId, input.companyId),
        ne(purchases.status, "cancelled"),
        sql`lower(regexp_replace(${purchases.externalNumber}, '\\s+', '', 'g')) = ${key}`,
      ),
    );
  return (
    rows.find(
      (r) =>
        (input.supplierId !== null && r.supplierId === input.supplierId) ||
        isSameSupplier(input.supplier, JSON.parse(r.supplierSnapshotJson) as SupplierIdentity),
    ) ?? null
  );
}

/**
 * Zapíše úhradu přijatého dokladu a přepočte jeho stav. `purchase` musí být řádek zamčený
 * (`FOR UPDATE`) ve stejné transakci. Bez `amountMinor` uhradí celý zbytek.
 * Chyby: `SettlementError` (stornovaný nebo uhrazený doklad, přeplatek, limit hotovosti).
 */
export async function recordPurchasePayment(
  tx: DbTransaction,
  params: {
    companyId: string;
    purchase: Purchase;
    amountMinor?: number | null;
    paidAt: string;
    method?: string;
    note?: string;
  },
): Promise<{ paymentId: string; paidMinor: number; paidAt: string | null }> {
  const { companyId, purchase: p, paidAt } = params;
  const method = params.method ?? p.paymentMethod;
  const eligibility = purchasePaymentEligibility(p);
  if (!eligibility.ok) throw new SettlementError(eligibility.error);
  const amount = params.amountMinor ?? eligibility.remainingMinor;
  const amountError = validatePaymentAmount(amount, eligibility.remainingMinor, p.currency);
  if (amountError) throw new SettlementError(amountError);

  const now = new Date().toISOString();
  // Případný historický zůstatek zhmotníme k původnímu datu (paidAt || issueDate) ještě PŘED
  // kontrolou hotovostního limitu, aby oba kroky pracovaly se stejným datem a při zamítnutí se vše odvolalo.
  await materializeLegacyPurchasePaymentIfNeeded(tx, companyId, p, now);

  if (method === "cash") {
    let suppName = "";
    let suppIco = "";
    try {
      const parsedSupp = JSON.parse(p.supplierSnapshotJson) as { name?: string; ico?: string };
      suppName = parsedSupp.name ?? "";
      suppIco = parsedSupp.ico ?? "";
    } catch {
      suppName = "";
    }
    const cashCheck = await checkDailyCashLimit(tx, {
      companyId,
      date: paidAt,
      amountMinor: amount,
      currency: p.currency,
      direction: "out",
      counterpartyName: suppName,
      counterpartyIco: suppIco,
    });
    if (!cashCheck.ok) {
      throw new SettlementError(cashCheck.error, 400);
    }
  }

  const paymentId = crypto.randomUUID();
  await tx.insert(payments).values({
    id: paymentId,
    companyId,
    direction: "out",
    amountMinor: amount,
    currency: p.currency,
    paidAt,
    method,
    variableSymbol: p.variableSymbol,
    purchaseId: p.id,
    note: params.note ?? `Úhrada přijatého dokladu ${p.number}`,
    createdAt: now,
  });
  const next = nextPaidState({ paidMinor: p.paidMinor, paidAt: p.paidAt }, amount, [
    p.paidAt ?? "",
    paidAt,
  ]);
  await tx
    .update(purchases)
    .set({ paidMinor: next.paidMinor, paidAt: next.paidAt, updatedAt: now })
    .where(and(eq(purchases.id, p.id), eq(purchases.companyId, companyId)));
  return { paymentId, ...next };
}
