import { describe, expect, it } from "vitest";
import {
  documentHasPaymentQr,
  derivedNoteBefore,
  paymentHistorySourceId,
  planTaxDocument,
  taxDocumentNoteBefore,
  taxDocumentReceiptProblem,
} from "../derived-document";
import { pdfMetaCells, pdfTotalLabel } from "@/lib/pdf/invoice-pdf";
import { formatDateCz } from "../money";

const PROFORMA_NOTE = "Zasíláme Vám zálohovou fakturu (výzvu k platbě):";
const proforma = { number: "Z920260001", noteBefore: PROFORMA_NOTE, currency: "CZK" };

describe("text dokladu: daňový doklad k přijaté platbě vs. zálohová faktura", () => {
  it("daňový doklad nepřebírá výzvu k platbě ze zálohy", () => {
    const note = derivedNoteBefore({ action: "tax_document", source: proforma, proformaDeductionMinor: 0 });
    expect(note).toBe("Potvrzujeme přijetí platby k zálohové faktuře č. Z920260001.");
    expect(note).toBe(taxDocumentNoteBefore("Z920260001"));
    expect(note).not.toMatch(/výzvu k platbě|Zasíláme Vám zálohovou fakturu/);
  });

  it("kopie zálohové faktury si text výzvy k platbě ponechá", () => {
    expect(
      derivedNoteBefore({ action: "duplicate", source: proforma, proformaDeductionMinor: 0 }),
    ).toBe(PROFORMA_NOTE);
  });

  it("vyúčtování zálohy uvádí odpočet zaplacené zálohy", () => {
    const note = derivedNoteBefore({
      action: "convert_to_invoice",
      source: proforma,
      proformaDeductionMinor: 35_000_000,
    });
    expect(note).toMatch(/^Vyúčtování zálohové faktury č\. Z920260001 \(odpočet zaplacené zálohy 350\s000\sKč\)\.$/);
  });

  it("dobropis uvádí původní fakturu a důvod", () => {
    expect(
      derivedNoteBefore({
        action: "credit_note",
        source: { ...proforma, number: "20260001" },
        proformaDeductionMinor: 0,
        reason: "Sleva",
      }),
    ).toBe("Opravný daňový doklad k původní faktuře č. 20260001. Sleva");
  });

  it("PDF daňového dokladu nevyzývá k úhradě, záloha ano", () => {
    expect(pdfTotalLabel("tax_document", "cs", { paidMinor: 35_000_000, totalMinor: 35_000_000 })).toBe("Celkem uhrazeno");
    expect(pdfTotalLabel("tax_document", "en", { paidMinor: 35_000_000, totalMinor: 35_000_000 })).toBe("Total paid");
    // Chybějící údaje o úhradě (náhled bez paidMinor) nikdy netvrdí „uhrazeno“.
    expect(pdfTotalLabel("tax_document", "cs")).toBe("Celkem");
    expect(pdfTotalLabel("tax_document", "en", { totalMinor: 35_000_000 })).toBe("Total");
    expect(pdfTotalLabel("tax_document", "cs", { paidMinor: 0, totalMinor: 0 })).toBe("Celkem");
    expect(pdfTotalLabel("proforma", "cs")).toBe("Celkem k úhradě");
    expect(pdfTotalLabel("invoice", "cs")).toBe("Celkem k úhradě");
    // Bez zapsané přijaté platby celé částky netvrdí „uhrazeno“.
    expect(pdfTotalLabel("tax_document", "cs", { paidMinor: 0, totalMinor: 35_000_000 })).toBe("Celkem");
    expect(pdfTotalLabel("tax_document", "cs", { paidMinor: 35_000_000, totalMinor: 35_000_000 })).toBe(
      "Celkem uhrazeno",
    );
  });

  it("PDF daňového dokladu ukazuje datum přijetí platby místo splatnosti", () => {
    const base = {
      issueDate: "2026-12-03",
      duzp: "2026-12-03",
      dueDate: "2026-12-17",
      paidAt: "2026-12-02",
      vatMode: "non_vat" as const,
      paymentMethod: "bank_transfer",
    };
    const tax = pdfMetaCells({ ...base, docType: "tax_document" }, "cs");
    expect(tax.map((c) => c.label)).toEqual(["Datum vystavení", "Datum přijetí platby", "Forma úhrady"]);
    expect(tax[1].value).toBe(formatDateCz("2026-12-02"));
    expect(JSON.stringify(tax)).not.toContain(formatDateCz("2026-12-17"));
    expect(pdfMetaCells({ ...base, docType: "tax_document", paidAt: "2026-11-20T00:00:00.000Z" }, "en")[1]).toMatchObject({
      label: "Payment received",
      value: formatDateCz("2026-11-20"),
    });

    const proforma = pdfMetaCells({ ...base, docType: "proforma" }, "cs");
    expect(proforma.map((c) => c.label)).toContain("Datum splatnosti");
    expect(JSON.stringify(proforma)).toContain(formatDateCz("2026-12-17"));
  });

  it("daňový doklad k platbě nemá QR platbu (je už uhrazen)", () => {
    expect(documentHasPaymentQr("tax_document")).toBe(false);
    expect(documentHasPaymentQr("credit_note")).toBe(false);
    expect(documentHasPaymentQr("quote")).toBe(false);
    expect(documentHasPaymentQr("invoice")).toBe(true);
    expect(documentHasPaymentQr("proforma")).toBe(true);
  });
});

describe("úhrada daňového dokladu k platbě", () => {
  const pf = { docType: "proforma", status: "issued", totalMinor: 100_000, currency: "CZK" };

  it("částka a datum úhrady pocházejí z přijatých plateb, ne z data vystavení", () => {
    expect(planTaxDocument(pf, [{ amountMinor: 100_000, paidAt: "2026-12-02" }])).toEqual({
      ok: true,
      paidMinor: 100_000,
      paidAt: "2026-12-02",
    });
    // Více splátek → datum poslední z nich.
    expect(
      planTaxDocument(pf, [
        { amountMinor: 60_000, paidAt: "2026-12-05T00:00:00.000Z" },
        { amountMinor: 40_000, paidAt: "2026-11-20" },
      ]),
    ).toEqual({ ok: true, paidMinor: 100_000, paidAt: "2026-12-05" });
  });

  it("částečnou úhradu odmítne — 1 000 Kč záloha s platbou 300 Kč", () => {
    const plan = planTaxDocument(pf, [{ amountMinor: 30_000, paidAt: "2026-12-02" }]);
    expect(plan.ok).toBe(false);
    if (!plan.ok) {
      expect(plan.status).toBe(409);
      expect(plan.error).toMatch(/jen z části \(300\sKč z 1\s000\sKč\)/);
    }
  });

  it("ručně zakládaný daňový doklad vyžaduje přijatou částku a datum", () => {
    const base = { status: "issued", totalMinor: 50_000, today: "2026-12-03" };
    expect(taxDocumentReceiptProblem({ ...base, receivedMinor: 0, receivedAt: null })).toMatch(/datum přijetí/);
    expect(taxDocumentReceiptProblem({ ...base, receivedMinor: 50_000, receivedAt: null })).toMatch(/datum přijetí/);
    expect(taxDocumentReceiptProblem({ ...base, receivedMinor: 0, receivedAt: "2026-12-02" })).toMatch(/přijatou částku/);
    expect(taxDocumentReceiptProblem({ ...base, receivedMinor: 30_000, receivedAt: "2026-12-02" })).toMatch(/odpovídat/);
    expect(taxDocumentReceiptProblem({ ...base, receivedMinor: 50_000, receivedAt: "2026-12-04" })).toMatch(/budoucnosti/);
    expect(taxDocumentReceiptProblem({ ...base, receivedMinor: 50_000, receivedAt: "2026-12-02" })).toBeNull();
    // Neexistující kalendářní datum (Date.parse by je „normalizoval“).
    expect(taxDocumentReceiptProblem({ ...base, receivedMinor: 50_000, receivedAt: "2026-02-30" })).toMatch(/datum přijetí/);
    // Koncept bez platby je v pořádku, s neúplnou platbou ne.
    expect(taxDocumentReceiptProblem({ ...base, status: "draft", receivedMinor: 0, receivedAt: null })).toBeNull();
    expect(taxDocumentReceiptProblem({ ...base, status: "draft", receivedMinor: 0, receivedAt: "2026-12-02" })).not.toBeNull();
  });

  it("bez zapsané platby, k nevystavené záloze nebo k jinému dokladu odmítne", () => {
    expect(planTaxDocument(pf, []).ok).toBe(false);
    expect(planTaxDocument({ ...pf, status: "draft" }, [{ amountMinor: 100_000, paidAt: "2026-12-02" }]).ok).toBe(false);
    expect(planTaxDocument({ ...pf, docType: "invoice" }, [{ amountMinor: 100_000, paidAt: "2026-12-02" }]).ok).toBe(false);
    expect(planTaxDocument(pf, [{ amountMinor: 100_000, paidAt: "" }]).ok).toBe(false);
    expect(planTaxDocument(pf, [{ amountMinor: 100_000, paidAt: "2026-02-30" }]).ok).toBe(false);
  });

  it("historie plateb daňového dokladu a vyúčtování ukazuje úhrady zdrojové zálohy", () => {
    expect(
      paymentHistorySourceId({ docType: "tax_document", relatedDocumentId: "pf", proformaDeductionMinor: 0 }),
    ).toBe("pf");
    expect(
      paymentHistorySourceId({ docType: "invoice", relatedDocumentId: "pf", proformaDeductionMinor: 35_000_000 }),
    ).toBe("pf");
  });

  it("ostatní doklady ukazují vlastní úhrady", () => {
    expect(
      paymentHistorySourceId({ docType: "invoice", relatedDocumentId: null, proformaDeductionMinor: 0 }),
    ).toBeNull();
    // Faktura z nabídky / bez odpočtu zálohy má vlastní úhrady.
    expect(
      paymentHistorySourceId({ docType: "invoice", relatedDocumentId: "q", proformaDeductionMinor: 0 }),
    ).toBeNull();
    expect(
      paymentHistorySourceId({ docType: "credit_note", relatedDocumentId: "inv", proformaDeductionMinor: 0 }),
    ).toBeNull();
    expect(
      paymentHistorySourceId({ docType: "tax_document", relatedDocumentId: null, proformaDeductionMinor: 0 }),
    ).toBeNull();
  });
});

describe("PDF renderer — QR platba podle typu dokladu", () => {
  const base = {
    number: "DD20260003",
    issueDate: "2026-12-03",
    duzp: "2026-12-03",
    dueDate: "2026-12-17",
    paymentMethod: "bank_transfer",
    variableSymbol: "20260003",
    constantSymbol: "0308",
    currency: "CZK",
    vatMode: "non_vat" as const,
    roundToWhole: false,
    showQr: true,
    spaydString: "SPD*1.0*ACC:CZ6608000000006755832339*AM:350000.00*CC:CZK*X-VS:20260003",
    noteBefore: "",
    noteAfter: "",
    supplier: { name: "Dodavatel" },
    customer: { name: "Odběratel" },
    bank: { accountNumber: "6755832339/0800", iban: "CZ6608000000006755832339" },
    items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 35_000_000, vatRate: 0 }],
  };
  const imageCount = async (docType: "tax_document" | "proforma") => {
    const { generateInvoicePdfBuffer } = await import("@/lib/pdf/invoice-pdf");
    const pdf = (await generateInvoicePdfBuffer({ ...base, docType } as never)).toString("latin1");
    return (pdf.match(/\/Subtype \/Image/g) ?? []).length;
  };

  it("daňový doklad nevykreslí QR ani s uloženým showQr + SPAYD (import, ruční založení)", async () => {
    const proformaImages = await imageCount("proforma");
    expect(proformaImages).toBeGreaterThan(0);
    // Jediný obrázek v PDF je QR platba.
    expect(await imageCount("tax_document")).toBe(0);
  });
});
