import { afterAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { companies, invoices } from "@/db/schema";
import { PATCH } from "@/app/api/settings/route";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { invoiceRow, mcp, newCompany, OWNER, readPdf, removeCompanies, storedPdf } from "@/__tests__/helpers/review-fixtures";
import { localizeRegistryNote, localizeUnit, withRegistryNoteEn } from "@/lib/domain/document-language";
import { generateInvoicePdfBuffer, layoutFooter, type InvoicePdfData } from "../invoice-pdf";

/** Jednotky, zápis v rejstříku a patička anglického PDF. */

const auth = vi.hoisted(() => ({ company: null as unknown }));
vi.mock("@/lib/auth", () => ({ getAuthContext: async () => ({ ...OWNER, activeCompany: auth.company }) }));

const REGISTRY = "Zapsána v OR u Městského soudu v Praze, oddíl C, vložka 123456";
const REGISTRY_EN = "Registered in the Commercial Register kept by the Municipal Court in Prague, Section C, Insert 123456";
const PHONE = "+420 777 123 456";
const item = (unit: string, quantityMilli = 2000) => ({ description: "Work", quantityMilli, unit, unitPriceMinor: 10000, vatRate: 21 });
const data = (extra: Partial<InvoicePdfData> = {}, supplier: Partial<InvoicePdfData["supplier"]> = {}): InvoicePdfData => ({
  number: "20260029", status: "issued", printLanguage: "en", issueDate: "2026-06-15", duzp: "2026-06-15", dueDate: "2026-06-29",
  paymentMethod: "bank_transfer", variableSymbol: "20260029", constantSymbol: "", currency: "EUR", exchangeRate: "24.49", vatMode: "standard",
  roundToWhole: false, showQr: false, spaydString: "", noteBefore: "", noteAfter: "",
  supplier: { name: "Dodavatel s.r.o.", ico: "08765430", dic: "CZ08765430", vatPayer: true, street: "Ulice 1", city: "Praha", zip: "110 00", email: "fakturace@dodavatel.example", phone: PHONE, registryNote: REGISTRY, ...supplier },
  customer: { name: "Customer NV", ico: "", dic: "BE0552588214", vatPayer: true, street: "Rue 1", city: "Gent", zip: "9000", country: "Belgie" },
  bank: { accountNumber: "", iban: "", swift: "" }, items: [item("ks")], ...extra,
});

/** Texty PDF s polohou (y od horního okraje) na první straně. */
async function placed(bytes: Uint8Array) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true });
  const page = await (await task.promise).getPage(1);
  const { height, width } = page.getViewport({ scale: 1 });
  const items = (await page.getTextContent()).items.flatMap((it) =>
    "str" in it && it.str.trim() ? [{ text: it.str, x: it.transform[4] as number, right: it.transform[4] + it.width, y: Math.round(height - it.transform[5]) }] : []);
  await task.destroy();
  return { items, height, width };
}
const footerRows = async (d: InvoicePdfData) => {
  const { items, height } = await placed(await generateInvoicePdfBuffer(d));
  const rows = new Map<number, typeof items>();
  for (const it of items.filter((i) => i.y > height - 50)) rows.set(it.y, [...(rows.get(it.y) ?? []), it]);
  return { height, rows: [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([y, list]) => ({ y, list, text: list.map((i) => i.text).join(" ").replace(/\s+/g, " ") })) };
};

describe("jednotky v anglickém dokladu", () => {
  it.each([
    ["ks", 2000, "pcs"], ["ks", 1000, "pcs"], ["Ks.", 5000, "pcs"], ["hod", 2500, "hrs"], ["hod.", 1000, "hr"], ["hodin", 8000, "hrs"],
    ["den", 3000, "days"], ["den", 1000, "day"], ["dní", -2000, "days"], ["měs", 12000, "months"], ["měsíc", 1000, "month"], ["bal", 500, "packs"],
    // Vlastní text, mezinárodní značky a názvy vlastností objektu zůstávají.
    ["sprint", 2000, "sprint"], ["hod práce", 2000, "hod práce"], ["km", 2000, "km"], ["MD", 2000, "MD"], ["pcs", 2000, "pcs"], ["constructor", 2000, "constructor"], ["", 1000, ""],
  ])("%s × %i → %s", (unit, quantity, expected) => {
    expect(localizeUnit(unit, quantity, "en")).toBe(expected);
    expect(localizeUnit(unit, quantity, "cs")).toBe(unit);
  });

  it("PDF: anglicky přeložené, česky beze změny", async () => {
    const items = [item("ks"), item("hod", 8000), item("den", 1000), item("člověkosprint")];
    const en = await readPdf(await generateInvoicePdfBuffer(data({ items })));
    for (const text of ["2 pcs", "8 hrs", "1 day", "2 člověkosprint"]) expect(en).toContain(text);
    expect(en).not.toMatch(/\d (ks|hod|den)\b/);
    const cs = await readPdf(await generateInvoicePdfBuffer(data({ items, printLanguage: "cs" })));
    for (const text of ["2 ks", "8 hod", "1 den"]) expect(cs).toContain(text);
  });
});

describe("zápis v rejstříku", () => {
  it("přeloží znění z ARES a běžná znění soudu", () => {
    expect(localizeRegistryNote("Zapsáno v obchodním rejstříku, sp. zn. C 123456/MSPH", "en")).toBe("Registered in the Commercial Register, File No. C 123456/MSPH");
    expect(localizeRegistryNote("Zapsáno v spolkovém rejstříku, sp. zn. L 12/KSBR", "en")).toContain("Register of Associations");
    expect(localizeRegistryNote("Společnost je zapsána v obchodním rejstříku vedeném Krajským soudem v Brně, oddíl C, vložka 777", "en")).toBe("Registered in the Commercial Register kept by the Regional Court in Brno, Section C, Insert 777");
    expect(localizeRegistryNote("Zapsána v OR u MS v Praze, oddíl C, vložka 123456", "en")).toBe(REGISTRY_EN);
  });

  it("anglické znění z nastavení má přednost, česky se netiskne", () => {
    expect(localizeRegistryNote(REGISTRY, "en", " Own wording ")).toBe("Own wording");
    expect(localizeRegistryNote("Vlastní text", "en", "")).toBe("Vlastní text");
    expect(localizeRegistryNote(REGISTRY, "cs", "Own wording")).toBe(REGISTRY);
  });

  it("starší doklad doplní anglické znění jen ke stejnému českému", () => {
    const company = { registryNote: "Vlastní text", registryNoteEn: "Own wording" };
    expect(withRegistryNoteEn({ registryNote: "Vlastní text" }, company)).toMatchObject({ registryNoteEn: "Own wording" });
    expect(withRegistryNoteEn({ registryNote: "Jiný text" }, company)).not.toHaveProperty("registryNoteEn");
    expect(withRegistryNoteEn({ registryNote: "Vlastní text", registryNoteEn: "Frozen" }, company).registryNoteEn).toBe("Frozen");
  });
});

describe("patička PDF", () => {
  it("telefon se nedělí: zápis je zvlášť a kontakty celé na řádku pod ním", async () => {
    const { rows, height } = await footerRows(data());
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text).toContain(REGISTRY_EN);
    expect(rows[0]!.text).toContain("Page 1 / 1");
    expect(rows[1]!.text).toBe(`fakturace@dodavatel.example · ${PHONE}`);
    expect(rows[1]!.y).toBeLessThan(height - 15);
  });

  it("krátká patička zůstává na jednom řádku, dlouhá nezasáhne do čísla strany ani mimo stránku", async () => {
    const short = await footerRows(data({}, { registryNote: "" }));
    expect(short.rows).toHaveLength(1);
    const long = await footerRows(data({}, { registryNoteEn: "Long registry wording ".repeat(40), email: `${"dlouha-adresa".repeat(7)}@example.test` }));
    const page = long.rows[0]!.list.find((i) => i.text.startsWith("Page"))!;
    for (const row of long.rows) {
      expect(row.y).toBeLessThan(long.height - 5);
      for (const it of row.list) if (!it.text.startsWith("Page")) expect(it.right).toBeLessThanOrEqual(page.x + 1);
    }
    expect(long.rows.at(-1)!.text).toBe(PHONE);
    const unbroken = await footerRows(data({}, { registryNoteEn: "W".repeat(1000), email: `${"m".repeat(200)}@example.test` }));
    const number = unbroken.rows[0]!.list.find((i) => i.text.startsWith("Page"))!;
    expect(unbroken.rows).toHaveLength(4);
    for (const row of unbroken.rows) {
      expect(row.y).toBeLessThan(unbroken.height - 5);
      for (const it of row.list) if (!it.text.startsWith("Page")) expect(it.right).toBeLessThanOrEqual(number.x + 1);
    }
  });

  it("dlouhý text patičky se měří jen tolikrát, kolik je potřeba", () => {
    // Měření šířky písma je drahé: postup po jednom znaku zdržel PDF o sekundy (selhání CI na 788900b).
    for (const registry of ["W".repeat(1000), "W".repeat(100_000), "slovo ".repeat(20_000)]) {
      let calls = 0;
      let chars = 0;
      layoutFooter(registry, ["m".repeat(5000), PHONE], (text) => {
        calls++;
        // První měření zkouší celou patičku na jeden řádek.
        if (calls > 1) chars += text.length;
        return text.length <= 100;
      });
      expect(calls).toBeLessThan(150);
      expect(chars).toBeLessThan(25_000);
    }
  });

  it("rozložení řádků", () => {
    const fits = (text: string) => text.length <= 20;
    expect(layoutFooter("", [], fits)).toEqual([]);
    expect(layoutFooter("Zápis", ["a@b.cz"], fits)).toEqual(["Zápis   ·   a@b.cz"]);
    expect(layoutFooter("Zápis v rejstříku firem", ["a@b.cz", "+420 777"], fits)).toEqual(["Zápis v rejstříku", "firem", "a@b.cz", "+420 777"]);
    // Slovo delší než řádek se rozdělí, nic nepřesáhne šířku ani čtyři řádky a zkrácení je vidět.
    expect(layoutFooter("X".repeat(45), [], fits)).toEqual(["X".repeat(20), "X".repeat(20), "XXXXX"]);
    for (const registry of ["X".repeat(1000), "Zápis ".repeat(160), `Zápis ${"Y".repeat(300)} konec`]) {
      const lines = layoutFooter(registry, [`${"e".repeat(40)}@b.cz`, "+420 777"], fits);
      expect(lines).toHaveLength(4);
      expect(lines.every(fits), lines.join("|")).toBe(true);
      expect(lines[1]).toMatch(/…$/);
      expect(lines[2]).toMatch(/^e+…$/);
    }
  });
});

describe.skipIf(!localTestDbEnabled())("nastavení firmy a uložené doklady", () => {
  afterAll(removeCompanies);

  it("anglické znění jde uložit i smazat, tiskne se na nových i dřívějších dokladech", async () => {
    const { company } = await newCompany({ registryNote: "Vlastní zápis firmy" });
    const args = { action: "issue", language: "en", customerName: "Customer", customerStreet: "Ulice 1", customerCity: "Praha", items: [{ description: "Work", quantity: 2, unit: "hod", unitPrice: 100 }] };
    const older = await mcp(company, "create_invoice", args);
    expect(await storedPdf(company, older.id)).toContain("Vlastní zápis firmy");

    const save = async (body: Record<string, unknown>) => {
      auth.company = company;
      const res = await PATCH(new Request("http://localhost/api/settings", { method: "PATCH", body: JSON.stringify({ name: company.name, ico: company.ico, dic: company.dic, street: company.street, city: company.city, zip: company.zip, registryNote: company.registryNote, ...body }) }));
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      return (await db.select().from(companies).where(eq(companies.id, company.id)))[0]!;
    };
    const updated = await save({ registryNoteEn: " Own registry wording " });
    expect(updated.registryNoteEn).toBe("Own registry wording");
    // Starší klient pole neposílá a hodnotu nesmaže.
    expect((await save({})).registryNoteEn).toBe("Own registry wording");

    const snapshot = (await invoiceRow(older.id)).supplierSnapshotJson;
    const text = await storedPdf(company, older.id);
    expect(text).toContain("Own registry wording");
    expect(text).toContain("2 hrs");
    expect((await invoiceRow(older.id)).supplierSnapshotJson).toBe(snapshot);

    const newer = await mcp(updated, "create_invoice", args);
    expect(JSON.parse((await invoiceRow(newer.id)).supplierSnapshotJson)).toMatchObject({ registryNoteEn: "Own registry wording" });
    await db.update(invoices).set({ printLanguage: "cs" }).where(eq(invoices.id, newer.id));
    expect(await storedPdf(company, newer.id)).not.toContain("Own registry wording");
    expect((await save({ registryNoteEn: "" })).registryNoteEn).toBeNull();
  });
});
