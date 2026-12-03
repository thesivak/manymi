import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth";
import { generateInvoicePdfBuffer } from "@/lib/pdf/invoice-pdf";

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
  street: str(),
  city: str(),
  zip: str(32),
  country: z.string().max(200).optional(),
  email: z.string().max(320).optional(),
  phone: z.string().max(64).optional(),
  registryNote: z.string().max(1000).optional(),
});

const previewSchema = z.object({
  number: str(64),
  docType: z
    .enum(["invoice", "proforma", "tax_document", "credit_note", "quote", "sales_receipt"])
    .optional(),
  printLanguage: z.enum(["cs", "en"]).optional(),
  priceType: z.enum(["without_vat", "with_vat"]).optional(),
  proformaDeductionMinor: z.number().int().optional(),
  issueDate: str(32),
  duzp: str(32),
  dueDate: str(32),
  paymentMethod: str(32),
  variableSymbol: str(32),
  constantSymbol: str(32),
  orderNumber: z.string().max(200).optional(),
  discountPercent: z.number().min(0).max(100).optional(),
  currency: z.string().max(8).optional().default("CZK"),
  vatMode: z.enum(["standard", "reverse_charge", "non_vat"]),
  roundToWhole: z.boolean().optional().default(false),
  showQr: z.boolean().optional().default(false),
  spaydString: str(2000),
  paidMinor: z.number().int().optional(),
  paidAt: z.string().max(32).nullable().optional(),
  noteBefore: str(5000),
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
        vatRate: z.number().int().min(0).max(100),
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

  const pdfBuffer = await generateInvoicePdfBuffer(parsed.data);

  return new NextResponse(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": "inline",
      "Cache-Control": "no-store",
    },
  });
}
