import { describe, expect, it } from "vitest";
import { advanceDerivationAmount, advancePaymentTotals, advancePaymentDate, type RelatedInvoice } from "../advance-invoices";
import { calculateInvoiceTotals } from "../money";
import { deriveInvoiceStatus } from "../invoice-status";
import { extractVariableSymbol } from "../czech";
import { hasCustomVariableSymbol, variableSymbolSchema } from "../variable-symbol";

const source = { status: "issued", vatMode: "standard", docType: "proforma", paidMinor: 12100 };
const dd: RelatedInvoice = { id: "dd", number: "DD-2026-0001", docType: "tax_document", status: "issued", totalMinor: 5000 };

describe("advance derivation", () => {
  it("requires an advance, a VAT payer and an actual payment", () => {
    expect(() => advanceDerivationAmount("tax_document", { ...source, docType: "invoice" }, true, [])).toThrow(/pouze ze zálohové/);
    expect(() => advanceDerivationAmount("tax_document", source, false, [])).toThrow(/neplátce.*konečnou fakturou/);
    for (const paidMinor of [0, -100]) {
      expect(() => advanceDerivationAmount("tax_document", { ...source, paidMinor }, true, [])).toThrow(/zaevidujte úhradu/);
    }
  });

  it("deducts existing DDKPs and rejects an exhausted or over-covered payment", () => {
    expect(advanceDerivationAmount("tax_document", source, true, [dd])).toBe(7100);
    for (const totalMinor of [12100, 13000]) {
      expect(() => advanceDerivationAmount("tax_document", source, true, [{ ...dd, totalMinor }])).toThrow(/plně pokryta/);
    }
    // Historical records remain counted, including cancelled DDKPs.
    expect(advanceDerivationAmount("tax_document", source, true, [{ ...dd, status: "cancelled" }])).toBe(12100);
  });

  it("blocks another active settlement but permits replacing a cancelled one", () => {
    const settlement = { ...dd, docType: "invoice" };
    for (const status of ["issued", "draft"]) {
      expect(() => advanceDerivationAmount("convert_to_invoice", source, true, [{ ...settlement, status }])).toThrow(/již existuje/);
    }
    expect(advanceDerivationAmount("convert_to_invoice", source, true, [{ ...settlement, status: "cancelled" }])).toBe(12100);
    expect(advanceDerivationAmount("convert_to_invoice", { ...source, paidMinor: 0 }, false, [])).toBe(0);
    expect(advanceDerivationAmount("convert_to_invoice", { ...source, paidMinor: 100 }, false, [])).toBe(100);
    expect(advanceDerivationAmount("convert_to_invoice", { ...source, docType: "quote" }, true, [])).toBe(0);
  });

  it("allocates partial payments across VAT rates exactly, without repeating discount or rounding", () => {
    const original = calculateInvoiceTotals({
      items: [21, 12, 0].map((vatRate) => ({ quantityMilli: 1000, unitPriceMinor: 10001, vatRate })),
      vatMode: "standard", discountPercent: 10, roundToWhole: true,
    });
    for (const amount of [1, 2, 123, 7100, original.totalMinor]) {
      const { items, totals } = advancePaymentTotals(original.vatBreakdown, amount, "standard");
      expect(totals.totalMinor).toBe(amount);
      expect(totals.vatTotalMinor + totals.subtotalMinor).toBe(amount);
      expect(items.every((item) => item.unitPriceMinor > 0)).toBe(true);
      expect(totals.roundingMinor).toBe(0);
      expect(totals.discountMinor).toBe(0);
    }
    expect(() => advancePaymentTotals([], 100, "standard")).toThrow(/kladný základ/);
  });

  it("preserves zero-due settlement status", () => {
    const totals = calculateInvoiceTotals({ items: [{ quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 21 }], vatMode: "standard", roundToWhole: false, proformaDeductionMinor: source.paidMinor });
    expect(totals.totalMinor).toBe(0);
    expect(deriveInvoiceStatus({ ...totals, status: "issued", paidMinor: 0, docType: "invoice", dueDate: "2026-12-01" }).dueSubtext).toBe("vyúčtováno (0 Kč)");
  });
});

describe("variable symbol", () => {
  it("accepts up to ten digits, preserving leading zeros, with blank meaning automatic", () => {
    for (const value of ["", "0", "0001234567", "1234567890"]) expect(variableSymbolSchema.parse(value)).toBe(value);
    expect(variableSymbolSchema.parse(" 00123 ")).toBe("00123");
    for (const value of ["12345678901", "1a", "12-34", "1 2", "１２"]) {
      expect(variableSymbolSchema.safeParse(value).success).toBe(false);
    }
  });

  it("recognizes saved custom values while new automatic values can follow the number", () => {
    expect(hasCustomVariableSymbol("2026-0001", "00099")).toBe(true);
    expect(hasCustomVariableSymbol("2026-0001", "20260001")).toBe(false);
    expect(hasCustomVariableSymbol("2026-0001", "")).toBe(false);
  });

  it("documents the current cross-series VS collision without changing historical values", () => {
    expect(["2026-0001", "Z-2026-0001", "DD-2026-0001"].map(extractVariableSymbol)).toEqual(["20260001", "20260001", "20260001"]);
  });
});


it("uses the uncovered payment date and rejects ambiguous or missing dates", () => {
  const source = { paidMinor: 300, paidAt: null };
  const payments = [{ amountMinor: 100, paidAt: "2026-11-01" }, { amountMinor: 200, paidAt: "2026-11-02" }];
  expect(() => advancePaymentDate(source, payments, [])).toThrow(/více dat/);
  expect(advancePaymentDate(source, payments, [{ ...dd, totalMinor: 100, duzp: "2026-11-01" }])).toBe("2026-11-02");
  expect(() => advancePaymentDate(source, [], [])).toThrow(/datum/);
});

it("rejects non-issued advances and nonstandard VAT, and cancelled conversion", () => {
  for (const status of ["draft", "cancelled"]) expect(() => advanceDerivationAmount("tax_document", { ...source, status }, true, [])).toThrow(/vystavené/);
  expect(() => advanceDerivationAmount("tax_document", { ...source, vatMode: "reverse_charge" }, true, [])).toThrow(/běžný režim/);
  expect(() => advanceDerivationAmount("convert_to_invoice", { ...source, status: "cancelled" }, true, [])).toThrow(/Stornovaný/);
});
