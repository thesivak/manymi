import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { InvoiceDetailClient } from "../InvoiceDetailClient";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import { InvoiceDocumentChain } from "../InvoiceDocumentChain";
import { InvoiceEditorClient, type InvoiceEditorProps } from "../InvoiceEditorClient";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("../InvoicePdfPreview", () => ({ InvoicePdfPreview: () => null }));

const party = { name: "Test", ico: "", dic: "", vatPayer: true, street: "", city: "", zip: "", country: "CZ", email: "" };
const initialData: InvoiceEditorProps["initialData"] = {
  number: "Z-2026-0001", sequenceId: "", contactId: "", customer: party,
  issueDate: "2026-12-01", duzp: "2026-12-01", dueDays: 14, dueDate: "2026-12-15",
  paymentMethod: "bank_transfer", bankAccountId: "", bankAccountNumber: "", bankIban: "", bankSwift: "",
  variableSymbol: "00099", constantSymbol: "", orderNumber: "", discountPercent: 0, currency: "CZK",
  vatMode: "standard", roundToWhole: false, showQr: false, noteBefore: "", noteAfter: "", items: [],
};

function editor(mode: "create" | "edit", variableSymbol: string) {
  return renderToStaticMarkup(h(InvoiceEditorClient, { mode, supplier: party, contacts: [], bankAccounts: [], sequences: [], initialData: { ...initialData, variableSymbol } }));
}

describe("advance invoice navigation", () => {
  it("renders Czech read-only links and cancelled status", () => {
    const html = renderToStaticMarkup(h(InvoiceDocumentChain, { documents: [
      { id: "advance", number: "Z-2026-0001", docType: "proforma", status: "issued", totalMinor: 12100 },
      { id: "dd", number: "DD-2026-0001", docType: "tax_document", status: "issued", totalMinor: 12100 },
      { id: "final", number: "2026-0001", docType: "invoice", status: "cancelled", totalMinor: 0 },
    ] }));
    expect(html).toContain('href="/faktury/advance"');
    expect(html).toContain("Zdrojová záloha");
    expect(html).toContain('href="/faktury/dd"');
    expect(html).toContain("Daňový doklad k platbě");
    expect(html).toContain('href="/faktury/final"');
    expect(html).toContain("Vyúčtovací faktura");
    expect(html).toContain("stornováno");
    expect(html).not.toContain("<button");
  });

  it("has an optional non-blocking 15-day hint and hides empty navigation", () => {
    expect(renderToStaticMarkup(h(InvoiceDocumentChain, { documents: [] }))).toBe("");
    const html = renderToStaticMarkup(h(InvoiceDocumentChain, { documents: [], showPaymentHint: true }));
    expect(html).toContain("do 15 dnů od přijetí platby");
    expect(html).not.toContain("Související doklady");
    expect(html).not.toContain('role="alert"');
  });
});

describe("saved variable symbol in editor", () => {
  it("preserves a saved custom VS on reopening a draft", () => {
    expect(editor("edit", "00099")).toContain('value="00099"');
    expect(editor("edit", "00099")).not.toContain('value="20260001"');
  });

  it("derives empty and number-derived saved VS automatically", () => {
    expect(editor("edit", "")).toContain('value="20260001"');
    expect(editor("create", "")).toContain('value="20260001"');
    expect(editor("create", "00099")).toContain('value="00099"');
  });
});


describe("paid advance payment hint and DDKP action", () => {
  function detail(vatPayer: boolean, paidMinor: number, coveredMinor = 0, docType: "proforma" | "invoice" = "proforma", status = "issued") {
    const invoice: Parameters<typeof InvoiceDetailClient>[0]["invoice"] = {
      ...initialData, id: "advance", docType, status, quoteStatus: "open", printLanguage: "cs", priceType: "without_vat",
      proformaDeductionMinor: 0, totalMinor: 12100, paidMinor, spaydString: "", supplier: party,
      bank: { accountNumber: "", iban: "", swift: "" }, payments: [], attachments: [], emails: [], items: [],
      derived: deriveInvoiceStatus({ status, docType, totalMinor: 12100, paidMinor, dueDate: initialData.dueDate }),
    };
    return renderToStaticMarkup(h(InvoiceDetailClient, { invoice, vatPayer, relatedDocuments: coveredMinor > 0 ? [
      { id: "dd", number: "DD-1", docType: "tax_document", status: "issued", totalMinor: coveredMinor },
    ] : [] }));
  }

  it("shows a quiet reminder and action for an uncovered payment by a VAT payer", () => {
    expect(detail(true, 5000)).toContain("do 15 dnů od přijetí platby");
    expect(detail(true, 5000)).toContain("Daňový doklad k platbě</button>");
  });

  it("hides both for non-payers, unpaid/covered advances, other document types and cancelled advances", () => {
    for (const html of [detail(false, 5000), detail(true, 0), detail(true, 5000, 5000), detail(true, 5000, 0, "invoice"), detail(true, 5000, 0, "proforma", "cancelled")]) {
      expect(html).not.toContain("do 15 dnů od přijetí platby");
      expect(html).not.toContain("Daňový doklad k platbě</button>");
    }
  });
});


it("shows the source advance when editing a derived draft", () => {
  const html = renderToStaticMarkup(h(InvoiceEditorClient, {
    mode: "edit", supplier: party, contacts: [], bankAccounts: [], sequences: [], initialData,
    relatedDocuments: [{ id: "source-advance", number: "Z-2026-0001", docType: "proforma", status: "issued", totalMinor: 12100 }],
  }));
  expect(html).toContain('href="/faktury/source-advance"');
  expect(html).toContain("Zdrojová záloha");
});


it("sanitizes legacy VS and shows overdue payment deadlines", () => {
  expect(editor("edit", "abc00099-x")).toContain('value="00099"');
  const html = renderToStaticMarkup(h(InvoiceDocumentChain, { documents: [], showPaymentHint: true, paymentDeadline: "2020-01-16" }));
  expect(html).toContain("Lhůta již uplynula");
  expect(html).toContain("text-destructive");
});
