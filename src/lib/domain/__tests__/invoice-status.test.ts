import { describe, expect, it } from "vitest";
import { deriveInvoiceStatus } from "../invoice-status";

const base = { status: "issued", docType: "credit_note", dueDate: "2026-12-14" };

describe("deriveInvoiceStatus — dobropis (záporná částka)", () => {
  it("nevyrovnaný dobropis čeká na vrácení, ne na úhradu", () => {
    const s = deriveInvoiceStatus({ ...base, totalMinor: -12345, paidMinor: 0 }, "2026-11-30");
    expect(s.derived).toBe("sent");
    expect(s.label).toBe("Čeká na vrácení");
    expect(s.remainingMinor).toBe(12345);
  });

  it("částečně a plně vrácený dobropis", () => {
    expect(deriveInvoiceStatus({ ...base, totalMinor: -12345, paidMinor: -5000 }, "2026-11-30").label).toBe(
      "Částečně vráceno",
    );
    const paid = deriveInvoiceStatus(
      { ...base, totalMinor: -12345, paidMinor: -12345, paidAt: "2026-11-30" },
      "2026-11-30",
    );
    expect(paid.label).toBe("Vráceno");
    expect(paid.dueSubtext.startsWith("vráceno")).toBe(true);
  });

  it("běžná faktura zůstává „Čeká na úhradu“", () => {
    const s = deriveInvoiceStatus({ ...base, docType: "invoice", totalMinor: 12345, paidMinor: 0 }, "2026-11-30");
    expect(s.label).toBe("Čeká na úhradu");
  });
});
