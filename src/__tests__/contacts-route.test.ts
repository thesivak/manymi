import crypto from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { bankAccounts, companies, contacts } from "@/db/schema";
import { POST } from "@/app/api/contacts/route";
import { PATCH } from "@/app/api/contacts/[id]/route";
import { localTestDbEnabled } from "./helpers/local-test-db";

// Výchozí měna a účet odběratele z formuláře kontaktu (/kontakty) — stejná validace jako MCP.

const auth = vi.hoisted(() => ({ companyId: "", role: "owner" }));
vi.mock("@/lib/auth", () => ({
  getAuthContext: async () => ({
    userId: null,
    userEmail: "owner@example.test",
    role: auth.role,
    activeCompany: { id: auth.companyId },
  }),
}));

describe.skipIf(!localTestDbEnabled())("REST /api/contacts — výchozí měna a účet odběratele", () => {
  let otherCompanyId = "";
  const acc = { czk: "", eur: "", foreign: "" };

  beforeAll(async () => {
    await ensureDatabaseReady();
  });
  beforeEach(async () => {
    auth.companyId = `contacts-test-${crypto.randomUUID()}`;
    otherCompanyId = `contacts-other-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    for (const id of [auth.companyId, otherCompanyId]) {
      await db.insert(companies).values({ id, name: "Kontakty test", createdAt: now, updatedAt: now });
    }
    acc.czk = crypto.randomUUID();
    acc.eur = crypto.randomUUID();
    acc.foreign = crypto.randomUUID();
    await db.insert(bankAccounts).values([
      { id: acc.czk, companyId: auth.companyId, label: "ČS", accountNumber: "6755816339/0800", bankCode: "0800", iban: "CZ2808000000006755816339", swift: "GIBACZPX", currency: "CZK", isDefault: true, createdAt: now },
      { id: acc.eur, companyId: auth.companyId, label: "ČS EUR", accountNumber: "2217426263/0800", bankCode: "0800", iban: "CZ3108000000002217426263", swift: "GIBACZPX", currency: "EUR", isDefault: false, createdAt: now },
      { id: acc.foreign, companyId: otherCompanyId, label: "Cizí", accountNumber: "19-2000145399/0800", bankCode: "0800", iban: "", swift: "", currency: "EUR", isDefault: true, createdAt: now },
    ]);
  });
  afterEach(async () => {
    for (const id of [auth.companyId, otherCompanyId]) await db.delete(companies).where(eq(companies.id, id));
  });

  const post = (body: unknown) =>
    POST(new Request("https://app.manymi.cz/api/contacts", { method: "POST", body: JSON.stringify(body) }));
  const patch = (id: string, body: unknown) =>
    PATCH(new Request(`https://app.manymi.cz/api/contacts/${id}`, { method: "PATCH", body: JSON.stringify(body) }), {
      params: Promise.resolve({ id }),
    });
  const load = async (id: string) =>
    (await db.select().from(contacts).where(and(eq(contacts.id, id), eq(contacts.companyId, auth.companyId))))[0]!;

  it("uloží Zapfloor s EUR a účtem 2217426263/0800, úprava a vymazání", async () => {
    const res = await post({ name: "Zapfloor Next generation", dic: "BE0552588214", defaultCurrency: "eur", defaultBankAccountId: acc.eur });
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(await load(data.id)).toMatchObject({ defaultCurrency: "EUR", defaultBankAccountId: acc.eur });

    // Jiné pole beze změny výchozích hodnot
    expect((await patch(data.id, { note: "VIP" })).status).toBe(200);
    expect(await load(data.id)).toMatchObject({ note: "VIP", defaultCurrency: "EUR", defaultBankAccountId: acc.eur });

    // Vymazání
    expect((await patch(data.id, { defaultCurrency: null, defaultBankAccountId: null })).status).toBe(200);
    expect(await load(data.id)).toMatchObject({ defaultCurrency: null, defaultBankAccountId: null });
  });

  it("odmítne cizí účet, účet v jiné měně a neplatnou měnu; kontakt bez polí zůstane jako dřív", async () => {
    const foreign = await post({ name: "A", defaultBankAccountId: acc.foreign });
    expect(foreign.status).toBe(400);
    expect((await foreign.json()).error).toMatch(/nepatří do aktivní firmy/);
    const mismatch = await post({ name: "B", defaultCurrency: "EUR", defaultBankAccountId: acc.czk });
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json()).error).toMatch(/je v měně CZK/);
    expect((await post({ name: "C", defaultCurrency: "EURO" })).status).toBe(400);

    const plain = await post({ name: "Bez výchozích" });
    const { data } = await plain.json();
    expect(await load(data.id)).toMatchObject({ defaultCurrency: null, defaultBankAccountId: null });
    // Účet v jiné měně, než je už uložená měna kontaktu
    await patch(data.id, { defaultCurrency: "EUR" });
    const bad = await patch(data.id, { defaultBankAccountId: acc.czk });
    expect(bad.status).toBe(400);
    expect(await load(data.id)).toMatchObject({ defaultCurrency: "EUR", defaultBankAccountId: null });
  });
});
