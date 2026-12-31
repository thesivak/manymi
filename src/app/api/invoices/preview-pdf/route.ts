import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth";
import { generateInvoicePdfBuffer } from "@/lib/pdf/invoice-pdf";
import { loadCompanyLogo } from "@/lib/company-logo-db";

/**
 * Renders an invoice PDF from unsaved editor state, so the live preview is
 * produced by exactly the same code as the downloaded / printed / e-mailed PDF.
 */

const str = (max = 500) => z.string().max(max).optional().default("");

const partySchema = z.object({
  name: str(),
  ico: str(32),
  dic: str(32),
  vatPayer: z.boolean().optional().default(false),
  vatStatus: z.enum(["vat_payer", "identified_person", "non_vat_payer"]).optional(),
  street: str(),
  city: str(),
  zip: str(32),
  country: z.string().max(200).optional(),
  email: z.string().max(320).optional(),
  phone: z.string().max(64).optional(),
  registryNote: z.string().max(1000).optional(),
  registryNoteEn: z.string().max(1000).optional(),
});

const previewSchema = z.object({
  number: str(64),
  status: z.enum(["draft", "issued", "cancelled"]).optional(),
  docType: z
    .enum([
      "invoice",
      "proforma",
      "tax_document",
      "credit_note",
      "debit_note",
      "quote",
      "sales_receipt",
    ])
    .optional(),
  printLanguage: z.enum(["cs", "en"]).optional(),
  priceType: z.enum(["without_vat", "with_vat"]).optional(),
  proformaDeductionMinor: z.number().int().optional(),
  advanceDeductions: z
    .array(
      z.object({
        sourceNumber: str(64),
        sourceDate: z.string().max(32).optional(),
        taxRate: z.number().int().min(0).max(100),
        targetTaxRate: z.number().int().min(0).max(100).nullable().optional(),
        baseMinor: z.number().int(),
        vatMinor: z.number().int(),
        totalMinor: z.number().int(),
        baseCzkMinor: z.number().int().optional(),
        vatCzkMinor: z.number().int().optional(),
        hasHistoricalCzk: z.boolean().optional(),
        historicalRate: z.number().positive().optional(),
        historicalRateAmount: z.number().int().positive().optional(),
        wasTaxed: z.boolean(),
      }),
    )
    .max(50)
    .optional(),
  storedAmounts: z
    .object({
      subtotalMinor: z.number().int(),
      vatTotalMinor: z.number().int(),
      roundingMinor: z.number().int(),
      totalMinor: z.number().int(),
    })
    .nullable()
    .optional(),
  issueDate: str(32),
  duzp: str(32),
  dueDate: str(32),
  paymentMethod: str(32),
  variableSymbol: str(32),
  constantSymbol: str(32),
  specificSymbol: str(32),
  orderNumber: z.string().max(200).optional(),
  discountPercent: z.number().min(0).max(100).optional(),
  currency: z.string().max(8).optional().default("CZK"),
  exchangeRate: z.union([z.string(), z.number()]).optional(),
  exchangeRateAmount: z.number().int().positive().optional(),
  exchangeRateDate: z.string().nullable().optional(),
  exchangeRateSource: z.string().max(32).optional(),
  exchangeRateMilli: z.number().int().positive().optional(),
  vatMode: z.enum(["standard", "reverse_charge", "non_vat"]),
  vatRegime: z
    .enum([
      "domestic",
      "domestic_rc_92a",
      "eu_service_rc",
      "eu_goods_exempt",
      "export_goods_exempt",
      "third_country_service",
      "exempt_without_credit",
      "non_vat",
    ])
    .optional(),
  pdpCode: str(16),
  vatClause: str(1000),
  originalDocumentNumber: str(64),
  originalDuzp: z.string().nullable().optional(),
  correctionReason: str(500),
  roundToWhole: z.boolean().optional().default(false),
  showQr: z.boolean().optional().default(false),
  spaydString: str(2000),
  noteBefore: str(5000),
  settlementNote: str(2000),
  noteAfter: str(5000),
  supplier: partySchema,
  customer: partySchema,
  bank: z.object({
    label: z.string().max(200).optional(),
    accountNumber: str(64),
    iban: str(64),
    swift: str(32),
  }),
  items: z
    .array(
      z.object({
        description: str(5000),
        quantityMilli: z.number().int(),
        unit: str(32),
        unitPriceMinor: z.number().int(),
        priceType: z.enum(["without_vat", "with_vat"]).optional(),
        vatRate: z.number().int().min(0).max(100),
        subtotalMinor: z.number().int().optional(),
        vatMinor: z.number().int().optional(),
        totalMinor: z.number().int().optional(),
        taxCategory: z
          .enum([
            "standard",
            "exempt_books_71i",
            "exempt_without_credit",
            "domestic_rc_92a",
            "eu_service_rc",
            "eu_goods_exempt",
            "export_goods_exempt",
            "third_country_service",
            "out_of_scope",
            "non_vat",
          ])
          .optional(),
      }),
    )
    .max(500),
});

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  const parsed = previewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Neplatná data náhledu." }, { status: 400 });
  }

  const pdfBuffer = await generateInvoicePdfBuffer({
    ...parsed.data,
    logo: await loadCompanyLogo(ctx.activeCompany.id),
  });

  return new NextResponse(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": "inline",
      "Cache-Control": "no-store",
    },
  });
}
