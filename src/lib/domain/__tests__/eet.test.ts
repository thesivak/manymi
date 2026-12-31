import { describe, expect, it } from "vitest";
import {
  defaultSubjectToEet,
  defaultVoucherSubjectToEet,
  isEetInForce,
  PAYMENT_KINDS,
  paymentKindOf,
  paymentKindParts,
  paymentMethodLabel,
  resolveSubjectToEet,
  validatePaymentChannel,
} from "../eet";

const DAY = "2027-01-01";

describe("EET 2.0: výchozí příznak podle způsobu úhrady", () => {
  it.each([
    ["cash", null, true],
    ["card", "terminal", true],
    ["card", null, true],
    ["card", "online", false],
    ["bank_transfer", null, false],
    ["bank_transfer", "on_site", true],
    ["neznámý", null, false],
  ])("%s / %s → %s", (method, channel, expected) => {
    expect(defaultSubjectToEet({ method, channel, date: DAY })).toBe(expected);
    // Do konce roku 2026 běžná evidence neplatí.
    expect(defaultSubjectToEet({ method, channel, date: "2026-12-31" })).toBe(false);
  });

  it("hranice účinnosti je 1. 1. 2027", () => {
    expect(isEetInForce("2026-12-31")).toBe(false);
    expect(isEetInForce("2027-01-01")).toBe(true);
    expect(isEetInForce("2027-01-01T08:00:00.000Z")).toBe(true);
  });

  it("pokladní doklad: jen příjem, který není interním převodem", () => {
    const voucher = { direction: "in", isInternalTransfer: false, date: DAY };
    expect(defaultVoucherSubjectToEet(voucher)).toBe(true);
    expect(defaultVoucherSubjectToEet({ ...voucher, direction: "out" })).toBe(false);
    expect(defaultVoucherSubjectToEet({ ...voucher, isInternalTransfer: true })).toBe(false);
    expect(defaultVoucherSubjectToEet({ ...voucher, date: "2026-12-31" })).toBe(false);
  });

  it("výslovná volba má přednost, před účinností ale nelze označit ano", () => {
    expect(resolveSubjectToEet(undefined, true, DAY)).toEqual({ ok: true, value: true });
    expect(resolveSubjectToEet(null, false, DAY)).toEqual({ ok: true, value: false });
    expect(resolveSubjectToEet(false, true, DAY)).toEqual({ ok: true, value: false });
    expect(resolveSubjectToEet(true, false, DAY)).toEqual({ ok: true, value: true });
    expect(resolveSubjectToEet(false, false, "2026-12-31")).toEqual({ ok: true, value: false });
    expect(resolveSubjectToEet(true, false, "2026-12-31")).toMatchObject({ ok: false });
  });
});

describe("způsob úhrady s okolností platby", () => {
  it("každá volba formuláře se uloží platně a načte zpět stejná", () => {
    for (const { value, label } of PAYMENT_KINDS) {
      const { method, channel } = paymentKindParts(value);
      expect(validatePaymentChannel(method, channel)).toBeNull();
      expect(paymentKindOf(method, channel)).toBe(value);
      expect(paymentMethodLabel(method, channel)).toBe(label);
    }
    // Karta ze starších dokladů nemá okolnost, přehled ji nevydává za terminál.
    expect(paymentMethodLabel("card", null)).toBe("Kartou");
  });

  it.each([["cash", "terminal"], ["cash", "on_site"], ["card", "on_site"], ["bank_transfer", "online"], ["card", "x"]])(
    "odmítne %s + %s",
    (method, channel) => expect(validatePaymentChannel(method, channel)).toMatch(/okolnost platby/),
  );
});
