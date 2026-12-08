import { describe, expect, it } from "vitest";
import QRCode from "qrcode";
import {
  COMPANY_LOGO_MAX_BYTES,
  companyLogoUrl,
  detectLogoMime,
  validateLogoBytes,
} from "../company-logo";
import { generateInvoicePdfBuffer, type InvoicePdfData } from "../pdf/invoice-pdf";

const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);

const baseInvoice: InvoicePdfData = {
  number: "2026-0001",
  issueDate: "2026-12-08",
  duzp: "2026-12-08",
  dueDate: "2026-12-22",
  paymentMethod: "bank_transfer",
  variableSymbol: "20260001",
  constantSymbol: "0308",
  currency: "CZK",
  vatMode: "standard",
  roundToWhole: false,
  showQr: false,
  spaydString: "",
  noteBefore: "",
  noteAfter: "",
  supplier: {
    name: "Studio Lípa s.r.o.",
    ico: "08765430",
    dic: "CZ08765430",
    vatPayer: true,
    street: "Vodičkova 710/31",
    city: "Praha 1",
    zip: "110 00",
  },
  customer: {
    name: "Kovárna Hrubý s.r.o.",
    ico: "27082440",
    dic: "",
    vatPayer: false,
    street: "Jankovcova 1522/53",
    city: "Praha 7",
    zip: "170 00",
  },
  bank: { accountNumber: "19-2000145399/0800", iban: "", swift: "" },
  items: [
    { description: "Grafické práce", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100000, vatRate: 21 },
  ],
};

describe("logo firmy", () => {
  it("pozná PNG a JPEG podle magických bajtů a jiné formáty odmítne", async () => {
    const png = await QRCode.toBuffer("logo", { width: 40 });
    expect(detectLogoMime(png)).toBe("image/png");
    expect(detectLogoMime(JPEG_HEADER)).toBe("image/jpeg");
    expect(detectLogoMime(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(validateLogoBytes(new Uint8Array())).toMatchObject({ ok: false });
    const tooBig = new Uint8Array(COMPANY_LOGO_MAX_BYTES + 1);
    tooBig.set(JPEG_HEADER);
    expect(validateLogoBytes(tooBig)).toMatchObject({ ok: false });
    expect(validateLogoBytes(png)).toEqual({ ok: true, mimeType: "image/png" });
  });

  it("URL loga nese verzi a bez loga je null", () => {
    expect(companyLogoUrl({ id: "c1", logoUpdatedAt: null })).toBeNull();
    expect(companyLogoUrl({ id: "c1", logoUpdatedAt: "2026-12-08T10:00:00.000Z" })).toBe(
      "/api/settings/logo?company=c1&v=2026-12-08T10%3A00%3A00.000Z",
    );
  });

  it("vloží logo do hlavičky PDF a poškozené logo PDF neshodí", async () => {
    const png = await QRCode.toBuffer("logo", { width: 120 });
    const withLogo = await generateInvoicePdfBuffer({ ...baseInvoice, logo: { data: png } });
    const without = await generateInvoicePdfBuffer(baseInvoice);
    expect(withLogo.subarray(0, 5).toString()).toBe("%PDF-");
    expect(withLogo.toString("latin1")).toContain("/Subtype /Image");
    expect(without.toString("latin1")).not.toContain("/Subtype /Image");

    const broken = await generateInvoicePdfBuffer({
      ...baseInvoice,
      logo: { data: Buffer.from(JPEG_HEADER) },
    });
    expect(broken.subarray(0, 5).toString()).toBe("%PDF-");
  });
});
