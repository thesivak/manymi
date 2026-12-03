import { describe, expect, it } from "vitest";
import {
  derivedDocumentHasPaymentQr,
  derivedNoteBefore,
  paymentHistorySourceId,
  taxDocumentNoteBefore,
  taxDocumentPaidAt,
} from "../derived-document";
import { pdfTotalLabel } from "@/lib/pdf/invoice-pdf";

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
    expect(pdfTotalLabel("tax_document", "cs")).toBe("Celkem uhrazeno");
    expect(pdfTotalLabel("tax_document", "en")).toBe("Total paid");
    expect(pdfTotalLabel("proforma", "cs")).toBe("Celkem k úhradě");
    expect(pdfTotalLabel("invoice", "cs")).toBe("Celkem k úhradě");
  });

  it("daňový doklad k platbě nemá QR platbu (je už uhrazen)", () => {
    expect(derivedDocumentHasPaymentQr("tax_document")).toBe(false);
    expect(derivedDocumentHasPaymentQr("credit_note")).toBe(false);
    expect(derivedDocumentHasPaymentQr("quote")).toBe(false);
    expect(derivedDocumentHasPaymentQr("invoice")).toBe(true);
    expect(derivedDocumentHasPaymentQr("proforma")).toBe(true);
  });
});

describe("úhrada daňového dokladu k platbě", () => {
  it("datum úhrady je datum přijetí platby zálohy, ne datum vystavení", () => {
    expect(taxDocumentPaidAt({ paidAt: "2026-12-02" }, "2026-12-03")).toBe("2026-12-02");
    expect(taxDocumentPaidAt({ paidAt: "2026-11-20T00:00:00.000Z" }, "2026-12-03")).toBe("2026-11-20");
    expect(taxDocumentPaidAt({ paidAt: null }, "2026-12-03")).toBe("2026-12-03");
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
