import { describe, expect, it } from "vitest";
import {
  checkBankPairing,
  currenciesMatch,
  documentRemainingMinor,
  expectedBankDirection,
  invoicePaymentEligibility,
  isValidIsoDate,
  nextPaidState,
  purchasePaymentEligibility,
  validatePaymentAmount,
} from "../settlement";

const issuedInvoice = {
  status: "issued",
  docType: "invoice",
  totalMinor: 100_000,
  paidMinor: 0,
  currency: "CZK",
};

const unmatchedCredit = {
  direction: "credit",
  currency: "CZK",
  amountMinor: 100_000,
  matchStatus: "unmatched",
  paymentId: null,
};

describe("úhrady — datum a měna", () => {
  it("přijímá jen skutečná kalendářní data", () => {
    expect(isValidIsoDate("2026-11-30")).toBe(true);
    expect(isValidIsoDate("2028-02-29")).toBe(true);
    expect(isValidIsoDate("2026-02-29")).toBe(false);
    expect(isValidIsoDate("2026-02-30")).toBe(false);
    expect(isValidIsoDate("2026-13-01")).toBe(false);
    expect(isValidIsoDate("2026-1-01")).toBe(false);
    expect(isValidIsoDate("")).toBe(false);
  });

  it("porovnává měny bez ohledu na velikost písmen, prázdná = CZK", () => {
    expect(currenciesMatch("eur", "EUR")).toBe(true);
    expect(currenciesMatch("", "CZK")).toBe(true);
    expect(currenciesMatch("EUR", "CZK")).toBe(false);
  });
});

describe("úhrady — zbývající částka a způsobilost dokladu", () => {
  it("počítá zbývající částku shodně s odvozeným stavem (dobropisy v absolutní hodnotě)", () => {
    expect(documentRemainingMinor({ totalMinor: 1000, paidMinor: 400 })).toBe(600);
    expect(documentRemainingMinor({ totalMinor: 1000, paidMinor: 1200 })).toBe(0);
    expect(documentRemainingMinor({ totalMinor: -1000, paidMinor: 300 })).toBe(700);
    expect(documentRemainingMinor({ totalMinor: -1000, paidMinor: -300 })).toBe(700);
  });

  it("povolí úhradu jen vystavené, nestornované faktury se zbývající částkou", () => {
    expect(invoicePaymentEligibility(issuedInvoice)).toEqual({ ok: true, remainingMinor: 100_000 });
    expect(invoicePaymentEligibility({ ...issuedInvoice, status: "draft" }).ok).toBe(false);
    expect(invoicePaymentEligibility({ ...issuedInvoice, status: "cancelled" }).ok).toBe(false);
    expect(invoicePaymentEligibility({ ...issuedInvoice, docType: "quote" }).ok).toBe(false);
    expect(invoicePaymentEligibility({ ...issuedInvoice, docType: "tax_document" }).ok).toBe(false);
    expect(invoicePaymentEligibility({ ...issuedInvoice, paidMinor: 100_000 }).ok).toBe(false);
    expect(invoicePaymentEligibility({ ...issuedInvoice, totalMinor: 0 }).ok).toBe(false);
    expect(purchasePaymentEligibility({ totalMinor: 500, paidMinor: 500 }).ok).toBe(false);
    expect(purchasePaymentEligibility({ totalMinor: 500, paidMinor: 100 })).toEqual({
      ok: true,
      remainingMinor: 400,
    });
  });

  it("odmítá nekladné částky a přeplatky nad zbývající částku", () => {
    expect(validatePaymentAmount(500, 500)).toBeNull();
    expect(validatePaymentAmount(0, 500)).toMatch(/kladná/);
    expect(validatePaymentAmount(-1, 500)).toMatch(/kladná/);
    expect(validatePaymentAmount(1.5, 500)).toMatch(/kladná/);
    expect(validatePaymentAmount(501, 500)).toMatch(/převyšuje/);
  });
});

describe("úhrady — párování bankovních pohybů", () => {
  it("určuje směr podle druhu dokladu a znaménka", () => {
    expect(expectedBankDirection("invoice", 1000)).toBe("credit");
    expect(expectedBankDirection("invoice", -1000)).toBe("debit");
    expect(expectedBankDirection("purchase", 1000)).toBe("debit");
    expect(expectedBankDirection("purchase", -1000)).toBe("credit");
  });

  it("alokuje min(zbývající, částka pohybu)", () => {
    const partial = checkBankPairing({ ...unmatchedCredit, amountMinor: 30_000 }, {
      kind: "invoice",
      ...issuedInvoice,
    });
    expect(partial).toEqual({ ok: true, allocMinor: 30_000, remainingMinor: 100_000 });

    const over = checkBankPairing({ ...unmatchedCredit, amountMinor: 150_000 }, {
      kind: "invoice",
      ...issuedInvoice,
      paidMinor: 40_000,
    });
    expect(over).toEqual({ ok: true, allocMinor: 60_000, remainingMinor: 60_000 });
  });

  it("odmítá plně uhrazený doklad místo alokace celé částky pohybu", () => {
    const res = checkBankPairing(unmatchedCredit, {
      kind: "invoice",
      ...issuedInvoice,
      paidMinor: 100_000,
    });
    expect(res.ok).toBe(false);
  });

  it("odmítá špatný směr, jinou měnu, již spárovaný pohyb a nezpůsobilý doklad", () => {
    const doc = { kind: "invoice" as const, ...issuedInvoice };
    expect(checkBankPairing({ ...unmatchedCredit, direction: "debit" }, doc)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/příchozí/),
    });
    expect(checkBankPairing({ ...unmatchedCredit, currency: "EUR" }, doc)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Měna/),
    });
    expect(checkBankPairing({ ...unmatchedCredit, matchStatus: "matched" }, doc).ok).toBe(false);
    expect(checkBankPairing({ ...unmatchedCredit, paymentId: "p1" }, doc).ok).toBe(false);
    expect(checkBankPairing({ ...unmatchedCredit, matchStatus: "ignored" }, doc).ok).toBe(false);
    expect(checkBankPairing(unmatchedCredit, { ...doc, status: "cancelled" }).ok).toBe(false);
    expect(checkBankPairing(unmatchedCredit, { ...doc, status: "draft" }).ok).toBe(false);
    expect(checkBankPairing(unmatchedCredit, { ...doc, docType: "quote" }).ok).toBe(false);
  });

  it("páruje odchozí platbu s nákupem a příchozí odmítne", () => {
    const purchase = { kind: "purchase" as const, currency: "CZK", totalMinor: 2000, paidMinor: 0 };
    expect(
      checkBankPairing({ ...unmatchedCredit, direction: "debit", amountMinor: 2050 }, purchase),
    ).toEqual({ ok: true, allocMinor: 2000, remainingMinor: 2000 });
    expect(checkBankPairing({ ...unmatchedCredit, amountMinor: 2000 }, purchase).ok).toBe(false);
  });
});

describe("úhrady — přepočet stavu dokladu", () => {
  it("přičte úhradu a nastaví datum podle nejnovější alokace", () => {
    expect(
      nextPaidState({ paidMinor: 0, paidAt: null }, 500, ["2026-11-01", "2026-11-20"]),
    ).toEqual({ paidMinor: 500, paidAt: "2026-11-20" });
  });

  it("po zrušení poslední úhrady vynuluje částku i datum", () => {
    expect(nextPaidState({ paidMinor: 500, paidAt: "2026-11-20" }, -500, [])).toEqual({
      paidMinor: 0,
      paidAt: null,
    });
    expect(nextPaidState({ paidMinor: 300, paidAt: "2026-11-20" }, -500, [])).toEqual({
      paidMinor: 0,
      paidAt: null,
    });
  });

  it("zachová importovanou úhradu bez alokací i znaménko u dobropisů", () => {
    expect(nextPaidState({ paidMinor: 800, paidAt: "2026-10-01" }, -300, [])).toEqual({
      paidMinor: 500,
      paidAt: "2026-10-01",
    });
    expect(nextPaidState({ paidMinor: -400, paidAt: "2026-10-01" }, 100, ["2026-11-02"])).toEqual({
      paidMinor: -500,
      paidAt: "2026-11-02",
    });
  });
});
