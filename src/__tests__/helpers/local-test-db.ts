/**
 * Integrační testy proti izolovanému lokálnímu PostgreSQL. Samotné DATABASE_URL je nikdy nezapne:
 * je potřeba stejná BANK_TEST_DATABASE_URL mířící na localhost a databázi /manymi_bank_test.
 */
export function localTestDbEnabled(): boolean {
  const testUrl = process.env.BANK_TEST_DATABASE_URL;
  if (!testUrl) return false;
  const parsed = new URL(testUrl);
  if (
    !["localhost", "127.0.0.1"].includes(parsed.hostname) ||
    parsed.pathname !== "/manymi_bank_test" ||
    process.env.DATABASE_URL !== testUrl
  ) {
    throw new Error("DB tests require an explicit matching localhost /manymi_bank_test DATABASE_URL.");
  }
  return true;
}
