import { describe, expect, it } from "vitest";
import { aggregateSalesOverview, type SoldItemRow } from "../sales-overview";

const row = (over: Partial<SoldItemRow>): SoldItemRow => ({
  description: "Konzultace",
  unit: "hod",
  quantityMilli: 1000,
  subtotalMinor: 100_00,
  totalMinor: 121_00,
  currency: "CZK",
  exchangeRate: null,
  exchangeRateAmount: null,
  exchangeRateMilli: null,
  exchangeRateSource: null,
  ...over,
});

describe("přehled prodeje v ceníku", () => {
  it("cizoměnové položky přepočte kurzem dokladu, místo aby EUR sčítal s Kč", () => {
    const [only] = aggregateSalesOverview([
      row({}),
      row({ currency: "EUR", subtotalMinor: 10_00, totalMinor: 10_00, exchangeRate: "25.000", exchangeRateAmount: 1, exchangeRateSource: "cnb" }),
    ]);
    expect(only).toMatchObject({ name: "Konzultace", unit: "hod", quantityMilli: 2000, subtotalMinor: 350_00, totalMinor: 371_00 });
  });
});
