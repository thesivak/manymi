import "@/__tests__/helpers/setup-dom";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { contacts, invoices, type Company } from "@/db/schema";
import InvoiceDetailPage from "@/app/(app)/faktury/[id]/page";
import NewInvoicePage from "@/app/(app)/faktury/nova/page";
import { POST } from "@/app/api/invoices/route";
import { PATCH } from "@/app/api/invoices/[id]/route";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { addContact, importInvoice, invoiceRow, itemRows, mcp, newCompany, nextNumber, OWNER, removeCompanies, YEAR } from "@/__tests__/helpers/review-fixtures";
import { loadSettlementNote } from "@/lib/domain/settlement-note";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { InvoicePdfData } from "@/lib/pdf/invoice-pdf";

/** Interakční testy skutečného editoru: DOM, skutečné stránky, API handlery a lokální databáze. */

const state = vi.hoisted(() => ({ company: null as unknown, preview: null as unknown }));
vi.mock("@/lib/auth", () => ({ getAuthContext: async () => ({ ...OWNER, activeCompany: state.company }) }));
vi.mock("@/lib/domain/cnb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domain/cnb")>()),
  resolveCnbQuoteForDate: async (currency: string, date: string) => ({ currency, amount: 1, rate: "24.490", rateNumeric: 24.49, perUnit: 24.49, publishedDate: date, listNumber: "1" }),
}));
vi.mock("@/components/InvoicePdfPreview", () => ({
  InvoicePdfPreview: (props: { data: unknown }) => {
    state.preview = props.data;
    return null;
  },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
  usePathname: () => "/faktury",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("notFound"); },
  redirect: () => { throw new Error("redirect"); },
}));

const ALFA = "27082440";
const BETA = "25063677";
const GAMA = "45317054";
const ARES: Record<string, Record<string, unknown>> = {
  [ALFA]: { ico: ALFA, name: "Alfa s.r.o.", dic: `CZ${ALFA}`, vatPayer: true, street: "Alfova 1", city: "Praha", zip: "110 00" },
  [BETA]: { ico: BETA, name: "Beta s.r.o.", dic: `CZ${BETA}`, vatPayer: true, street: "Betova 2", city: "Brno", zip: "602 00" },
  [GAMA]: { ico: GAMA, name: "Gama a.s.", dic: "", vatPayer: false, street: "Gamova 3", city: "", zip: "" },
};

type Sent = { method: string; status: number; body: Record<string, unknown>; response: Record<string, unknown> };
let sent: Sent[] = [];
/** Nedokončené požadavky editoru; interakce čeká na ně, ne na pevnou dobu (pomalejší CI). */
let pending = 0;
/** Odpověď API nepřijde hned, takže test bez skutečného čekání selže i na rychlém stroji. */
const API_DELAY_MS = 40;
let root: Root | null = null;

describe.skipIf(!localTestDbEnabled())("editor dokladu: skutečné interakce", () => {
  beforeEach(() => {
    sent = [];
    const respond = async (input: string, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.startsWith("/api/ares/")) {
        return Response.json({ data: { country: "Česká republika", verifiedAt: new Date().toISOString(), ...ARES[url.pathname.split("/").pop()!] } });
      }
      if (url.pathname === "/api/cnb") return Response.json({ quote: { rateNumeric: 24.49, amount: 1 }, publishedDate: `${YEAR}-01-02` });
      if (url.pathname.startsWith("/api/invoices")) {
        await new Promise((r) => setTimeout(r, API_DELAY_MS));
        const request = new Request(url, { method: init?.method, headers: init?.headers, body: init?.body });
        const id = url.pathname.split("/")[3];
        const res = id ? await PATCH(request, { params: Promise.resolve({ id }) }) : await POST(request);
        const response = (await res.clone().json()) as Record<string, unknown>;
        sent.push({ method: init?.method ?? "GET", status: res.status, body: JSON.parse(String(init?.body)), response });
        return res;
      }
      throw new Error(`Neočekávaný požadavek ${url.pathname}`);
    };
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      pending++;
      try {
        return await respond(input, init);
      } finally {
        pending--;
      }
    });
  });
  afterEach(async () => {
    await settle();
    await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });
  afterAll(removeCompanies);

  /** Počká, až doběhnou všechny požadavky (i navazující) a React zpracuje jejich odpovědi. */
  async function settle() {
    const deadline = Date.now() + 15_000;
    do {
      await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
      if (Date.now() > deadline) throw new Error("Požadavky editoru nedoběhly do 15 s.");
    } while (pending > 0);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
  async function mount(page: Promise<unknown>) {
    const element = (await page) as ReactElement;
    await act(async () => root?.unmount());
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(TooltipProvider, null, element)));
  }
  const openNew = (params: Record<string, string> = {}) => mount(NewInvoicePage({ searchParams: Promise.resolve(params) } as Parameters<typeof NewInvoicePage>[0]));
  const openDraft = (id: string) => mount(InvoiceDetailPage({ params: Promise.resolve({ id }) } as Parameters<typeof InvoiceDetailPage>[0]));
  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  async function type(id: string, value: string) {
    const el = field(id);
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  }
  const button = (text: string | RegExp) => {
    const found = [...document.querySelectorAll("button")].filter((b) => (typeof text === "string" ? b.textContent?.trim() === text : text.test(b.textContent ?? "")));
    expect(found.length, `tlačítko ${text}`).toBeGreaterThan(0);
    return found.at(-1)!;
  };
  const click = async (text: string | RegExp) => {
    await act(async () => button(text).click());
    await settle();
  };
  /** Vybere položku v Radix Selectu klávesnicí. */
  async function choose(id: string, option: string | RegExp) {
    await act(async () => { field(id).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const item = [...document.querySelectorAll('[role="option"]')].find((o) => (typeof option === "string" ? o.textContent?.trim() === option : option.test(o.textContent ?? "")));
    expect(item, `volba ${option}`).toBeTruthy();
    await act(async () => { item!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await settle();
  }
  async function fillItem(price: string) {
    const inputs = [...document.querySelectorAll("input,textarea")] as HTMLInputElement[];
    const byLabel = (re: RegExp) => inputs.find((i) => re.test(`${i.getAttribute("aria-label")} ${i.placeholder} ${i.id}`))!;
    const desc = byLabel(/popis položky|item-desc|Popis/i);
    const unitPrice = byLabel(/cena/i);
    expect(desc && unitPrice).toBeTruthy();
    desc.id ||= "t-desc";
    unitPrice.id ||= "t-price";
    await type(desc.id, "Práce");
    await type(unitPrice.id, price);
  }
  const preview = () => state.preview as InvoicePdfData;
  const alert = () => document.querySelector('[role="alert"]')?.textContent ?? "";
  const setup = async (extra: Partial<Company> = {}) => {
    const made = await newCompany(extra);
    state.company = made.company;
    return made;
  };

  it("odběratel A → B přes IČO a ARES: e-mail, kontakt, měna, účet i jazyk patří B", async () => {
    const { company, acc } = await setup();
    await addContact(company, { name: "Alfa s.r.o.", ico: ALFA, email: "alfa@example.test" });
    const beta = await addContact(company, { name: "Beta s.r.o.", ico: BETA, email: "beta@example.test", defaultCurrency: "EUR", defaultBankAccountId: acc.eur, defaultLanguage: "en" });
    await openNew();
    await choose("contact-picker", /Alfa/);
    expect(field("cust-email").value).toBe("alfa@example.test");

    // Rozepsané neznámé IČO: e-mail Alfy zmizí, návrat k jejímu IČO ho vrátí.
    await type("cust-ico", "2506");
    expect(field("cust-email").value).toBe("");
    await type("cust-ico", ALFA);
    expect(field("cust-email").value).toBe("alfa@example.test");

    // Samotné IČO Bety stačí k převzetí celého kontaktu.
    await type("cust-ico", BETA);
    expect(field("cust-name").value).toBe("Beta s.r.o.");
    expect(field("cust-email").value).toBe("beta@example.test");
    await click(/Načíst z ARES/);
    expect(field("cust-email").value).toBe("beta@example.test");
    expect(field("cust-street").value).toBe("Betova 2");
    expect(preview()).toMatchObject({ printLanguage: "en", currency: "EUR" });
    await fillItem("100");
    await click("Vystavit fakturu");
    expect(sent[0], JSON.stringify(sent[0]?.response)).toMatchObject({ status: 201 });
    const inv = await invoiceRow(sent[0]!.response.id as string);
    expect(JSON.parse(inv.customerSnapshotJson)).toMatchObject({ name: "Beta s.r.o.", ico: BETA, email: "beta@example.test" });
    expect(inv).toMatchObject({ contactId: beta, currency: "EUR", printLanguage: "en" });
    expect(inv.customerSnapshotJson).not.toContain("alfa");
  }, 60000);

  it("odběratel mimo adresář z ARES e-mail předchozího nepřevezme; u téhož odběratele ruční e-mail zůstane", async () => {
    const { company } = await setup();
    await addContact(company, { name: "Alfa s.r.o.", ico: ALFA, email: "alfa@example.test" });
    await openNew();
    await choose("contact-picker", /Alfa/);
    await type("cust-email", "ucetni@alfa.test");
    await click(/Načíst z ARES/);
    expect(field("cust-email").value).toBe("ucetni@alfa.test");
    await type("cust-ico", GAMA);
    await click(/Načíst z ARES/);
    expect(field("cust-name").value).toBe("Gama a.s.");
    expect(field("cust-email").value).toBe("");
    // Adresa, kterou ARES nemá, se od předchozí firmy také nepřevezme.
    expect(field("cust-city").value).toBe("");
    // Ručně zadaný e-mail nového odběratele přežije opakované načtení.
    await type("cust-email", "gama@example.test");
    await click(/Načíst z ARES/);
    expect(field("cust-email").value).toBe("gama@example.test");
  }, 60000);

  it("nejednoznačný kontakt: „bez vazby na kontakt“ jde zvolit přímo a doklad se uloží", async () => {
    const { company } = await setup();
    await addContact(company, { name: "Alfa Praha", ico: ALFA });
    await addContact(company, { name: "Alfa Brno", ico: ALFA });
    await openNew();
    await type("cust-ico", ALFA);
    await type("cust-name", "Alfa Ostrava");
    await type("cust-street", "Nová 5");
    await type("cust-city", "Ostrava");
    await fillItem("100");
    await click("Uložit koncept");
    expect(sent[0]!.status).toBe(400);
    expect(alert()).toContain("Koncept nelze uložit");
    await click(/pokračujte bez vazby/);
    expect(document.body.textContent).toContain("zůstane bez vazby");
    await click("Uložit koncept");
    expect(sent[1], JSON.stringify(sent[1]?.response)).toMatchObject({ status: 201, body: { saveContact: false, contactId: null } });
    expect((await invoiceRow(sent[1]!.response.id as string)).contactId).toBeNull();
    expect(await db.select().from(contacts).where(eq(contacts.companyId, company.id))).toHaveLength(2);
  }, 60000);

  it("ručně zvolenou splatnost ani jazyk výběr kontaktu nepřepíše, nezvolené převezme", async () => {
    const { company } = await setup();
    await addContact(company, { name: "Alfa s.r.o.", ico: ALFA, defaultDueDays: 7, defaultLanguage: "en" });
    await openNew();
    await choose("contact-picker", /Alfa/);
    await fillItem("100");
    await click("Uložit koncept");
    const auto = await invoiceRow(sent[0]!.response.id as string);
    const days = (inv: typeof auto) => Math.round((Date.parse(inv.dueDate) - Date.parse(inv.issueDate)) / 86_400_000);
    expect(days(auto)).toBe(7);
    expect(auto.printLanguage).toBe("en");

    await openNew();
    await click("30 dní");
    await choose("inv-lang", /Angličtina/);
    await choose("inv-lang", "Čeština");
    await choose("contact-picker", /Alfa/);
    expect(preview().printLanguage).toBe("cs");
    await fillItem("100");
    await click("Uložit koncept");
    const manual = await invoiceRow(sent[1]!.response.id as string);
    expect(days(manual)).toBe(30);
    expect(manual.printLanguage).toBe("cs");

    // Přepnutí jazyka uloženého konceptu: náhled hned, doklad po uložení, nic dalšího se nezmění.
    await openDraft(manual.id);
    await choose("inv-lang", /Angličtina/);
    expect(preview().printLanguage).toBe("en");
    await click("Uložit koncept");
    expect(sent[2]!.status).toBe(200);
    const switched = await invoiceRow(manual.id);
    expect({ ...switched, updatedAt: "", printLanguage: "cs", vatClause: manual.vatClause }).toEqual({ ...manual, updatedAt: "", sequenceId: switched.sequenceId });
  }, 60000);

  it("koncept z MCP: uložení nezabere číslo, vystavení posune řadu a další faktura má nové číslo", async () => {
    const { company, acc } = await setup();
    const customer = { customerName: "Odběratel s.r.o.", customerStreet: "Ulice 1", customerCity: "Praha", items: [{ description: "Práce", unitPrice: 100 }] };
    const draft = await mcp(company, "create_invoice", customer);
    const other = await mcp(company, "create_invoice", customer);
    await mcp(company, "update_invoice_draft", { invoiceId: draft.id, bankAccount: acc.czk, variableSymbol: "777" });
    for (const id of [draft.id, other.id]) {
      await openDraft(id);
      expect(field("inv-num").value).toBe(`${YEAR}-0002`);
      await click("Uložit koncept");
      expect(sent.at(-1), JSON.stringify(sent.at(-1)?.response)).toMatchObject({ status: 200 });
      expect((await invoiceRow(id)).number).toMatch(/^KONCEPT-/);
    }
    expect(await nextNumber(company)).toBe(2);
    await openDraft(draft.id);
    await click("Vystavit fakturu");
    expect(await invoiceRow(draft.id)).toMatchObject({ status: "issued", number: `${YEAR}-0002`, variableSymbol: "777" });
    expect(await nextNumber(company)).toBe(3);
    // VS druhého konceptu se odvodí až ze skutečného čísla.
    await openDraft(other.id);
    await click("Vystavit fakturu");
    expect(await invoiceRow(other.id)).toMatchObject({ status: "issued", number: `${YEAR}-0003`, variableSymbol: `${YEAR}0003` });
    await openNew();
    expect(field("inv-num").value).toBe(`${YEAR}-0004`);
  }, 60000);

  it("konflikt při uložení konceptu má nadpis „Koncept nelze uložit“, při vystavení „Fakturu nelze vystavit“", async () => {
    const { company } = await setup();
    const draft = await mcp(company, "create_invoice", { customerName: "Odběratel", customerStreet: "Ulice 1", customerCity: "Praha", items: [{ description: "Práce", unitPrice: 100 }] });
    await openDraft(draft.id);
    await mcp(company, "update_invoice_draft", { invoiceId: draft.id, orderNumber: "PO-1" });
    await click("Uložit koncept");
    expect(sent[0]!.status).toBe(409);
    expect(alert()).toContain("Koncept nelze uložit");
    expect(alert()).not.toContain("vystavit");
    await click("Vystavit fakturu");
    expect(alert()).toContain("Fakturu nelze vystavit");
    expect((await itemRows(draft.id))).toHaveLength(1);
  }, 60000);

  /** Koncept z MCP bez IČO, DIČ a kontaktu; adresu mění ARES nebo uživatel. */
  const alfaDraft = (company: Company) => mcp(company, "create_invoice", { customerName: "Alfa", customerEmail: "alfa@example.test", customerStreet: "Alfova 1", customerCity: "Praha", items: [{ description: "Práce", unitPrice: 100 }] });
  const notice = () => plain(document.body.textContent ?? "").includes("alfa@example.test patřil předchozímu odběrateli");
  const plain = (text: string) => text.replace(/\s/g, " ");

  it.each(["ARES", "ruční název"])("koncept bez identifikátorů: IČO jiné firmy a %s, e-mail Alfy na vystavené faktuře není", async (way) => {
    const { company } = await setup();
    const draft = await alfaDraft(company);
    await openDraft(draft.id);
    expect(field("cust-email").value).toBe("alfa@example.test");
    await type("cust-ico", BETA);
    if (way === "ARES") await click(/Načíst z ARES/);
    else await type("cust-name", "Beta s.r.o.");
    expect(field("cust-email").value).toBe("");
    expect(notice()).toBe(true);
    await click("Vystavit fakturu");
    expect(sent[0], JSON.stringify(sent[0]?.response)).toMatchObject({ status: 200 });
    const inv = await invoiceRow(draft.id);
    expect(inv.status).toBe("issued");
    expect(JSON.parse(inv.customerSnapshotJson)).toMatchObject({ name: "Beta s.r.o.", ico: BETA });
    expect(inv.customerSnapshotJson).not.toContain("alfa@");
    expect(JSON.stringify(await db.select().from(contacts).where(eq(contacts.companyId, company.id)))).not.toContain("alfa@");
  }, 60000);

  it.each(["koncept z MCP", "nová faktura"])("%s: Alfa s IČO Bety uložená před ARES, po znovuotevření e-mail Alfy na fakturu Bety nejde", async (kind) => {
    const { company } = await setup();
    let id = "";
    if (kind === "nová faktura") {
      await openNew();
      await type("cust-name", "Alfa");
      await type("cust-email", "alfa@example.test");
      await type("cust-street", "Alfova 1");
      await type("cust-city", "Praha");
      await fillItem("100");
    } else {
      id = (await alfaDraft(company)).id;
      await openDraft(id);
    }
    await type("cust-ico", BETA);
    // Nově psaný odběratel se uloží normálně i s e-mailem, u uloženého už vlastník jistý není.
    expect(field("cust-email").value).toBe(kind === "nová faktura" ? "alfa@example.test" : "");
    await click("Uložit koncept");
    expect(sent[0]!.status, JSON.stringify(sent[0]?.response)).toBeLessThan(300);
    id ||= sent[0]!.response.id as string;
    await openDraft(id);
    await click(/Načíst z ARES/);
    expect(field("cust-name").value).toBe("Beta s.r.o.");
    expect(field("cust-email").value).toBe("");
    await click("Vystavit fakturu");
    const inv = await invoiceRow(id);
    expect(inv.status, JSON.stringify(sent.at(-1)?.response)).toBe("issued");
    expect(JSON.parse(inv.customerSnapshotJson)).toMatchObject({ name: "Beta s.r.o.", ico: BETA });
    expect(inv.customerSnapshotJson).not.toContain("alfa@");

    // Adresář: koncept nezaložil smíšený kontakt, vystavení založilo Betu bez e-mailu a doklad na ni navázalo.
    const directory = await db.select().from(contacts).where(eq(contacts.companyId, company.id));
    expect(directory).toHaveLength(1);
    expect(directory[0]).toMatchObject({ id: inv.contactId, name: "Beta s.r.o.", ico: BETA, email: "" });

    // Další faktura přes MCP z údajů vystavené.
    const read = await mcp(company, "get_invoice", { invoiceId: id });
    const { name, ico, dic, street, city, zip } = read.customer;
    const beta = { contactId: read.contactId ?? inv.contactId, customerName: name, customerIco: ico, customerDic: dic, customerStreet: street, customerCity: city, customerZip: zip, items: [{ description: "Práce", unitPrice: 100 }] };
    for (const args of [{ ...beta, customerEmail: "" }, beta]) {
      const next = await invoiceRow((await mcp(company, "create_invoice", args)).id);
      expect(next.contactId).toBe(inv.contactId);
      expect(JSON.parse(next.customerSnapshotJson)).toMatchObject({ name: "Beta s.r.o.", ico: BETA, email: "" });
    }
  }, 60000);

  it("starší smíšený kontakt (Alfa s IČO Bety): ARES na rozdíl názvů upozorní, e-mail nepřevezme a vazbu jde zrušit", async () => {
    const { company } = await setup();
    const mixed = await addContact(company, { name: "Alfa", ico: BETA, email: "alfa@example.test" });
    const differs = () => document.getElementById("contact-name-differs");
    for (const detach of [false, true]) {
      await openNew();
      await choose("contact-picker", /Alfa/);
      expect(differs()).toBeNull();
      await click(/Načíst z ARES/);
      expect(field("cust-email").value).toBe("");
      expect(differs()?.textContent).toContain("jmenuje „Alfa“");
      if (detach) {
        await click(/pokračujte bez vazby/);
        expect(differs()).toBeNull();
      }
      await fillItem("100");
      await click("Vystavit fakturu");
      expect(sent.at(-1), JSON.stringify(sent.at(-1)?.response)).toMatchObject({ status: 201 });
      const inv = await invoiceRow(sent.at(-1)!.response.id as string);
      expect(inv.contactId).toBe(detach ? null : mixed);
      expect(JSON.parse(inv.customerSnapshotJson)).toMatchObject({ name: "Beta s.r.o.", email: "" });
    }
    expect(await db.select().from(contacts).where(eq(contacts.companyId, company.id))).toHaveLength(1);
  }, 60000);

  it("nový odběratel: koncept kontakt nezakládá, vystavení ano i z konceptu, a podruhé ho nezdvojí", async () => {
    const { company } = await setup();
    const directory = () => db.select().from(contacts).where(eq(contacts.companyId, company.id));
    const fill = async (name: string) => {
      await openNew();
      await type("cust-name", name);
      await type("cust-email", "novy@example.test");
      await type("cust-street", "Ulice 1");
      await type("cust-city", "Praha");
      await fillItem("100");
    };
    await fill("Nový odběratel");
    await click("Uložit koncept");
    const id = sent[0]!.response.id as string;
    expect(await directory()).toHaveLength(0);
    await openDraft(id);
    await click("Vystavit fakturu");
    expect(sent[1], JSON.stringify(sent[1]?.response)).toMatchObject({ status: 200 });
    expect(await directory()).toMatchObject([{ id: (await invoiceRow(id)).contactId, name: "Nový odběratel", email: "novy@example.test" }]);
    await fill("Nový odběratel");
    await click("Uložit koncept");
    await openDraft(sent[2]!.response.id as string);
    await click("Vystavit fakturu");
    expect(await directory()).toHaveLength(1);

    await fill("Přímo vystavený");
    await click("Vystavit fakturu");
    expect((await directory()).map((c) => c.name).sort()).toEqual(["Nový odběratel", "Přímo vystavený"]);
  }, 60000);

  it("odebraný e-mail jde výslovně ponechat; e-mail zadaný před firmou se po opuštění pole naváže na ni", async () => {
    const { company } = await setup();
    await openDraft((await alfaDraft(company)).id);
    await type("cust-ico", ALFA);
    await click(/Načíst z ARES/);
    expect(field("cust-email").value).toBe("");
    await click("Ponechat e-mail");
    expect(field("cust-email").value).toBe("alfa@example.test");
    expect(notice()).toBe(false);

    await openNew();
    await type("cust-email", "alfa@example.test");
    await type("cust-name", "Alfa");
    await act(async () => { field("cust-name").dispatchEvent(new window.FocusEvent("focusout", { bubbles: true })); });
    await type("cust-name", "Beta");
    expect(field("cust-email").value).toBe("");
  }, 60000);

  it("přelom roku: nové datum nabídne číslo nového roku a doklad se s ním vystaví", async () => {
    const { company } = await setup();
    const day = `${YEAR + 1}-01-02`;
    const draft = await alfaDraft(company);
    await db.update(invoices).set({ number: `${YEAR}-0002` }).where(eq(invoices.id, draft.id));
    await openDraft(draft.id);
    expect(field("inv-num").value).toBe(`${YEAR}-0002`);
    await type("inv-issue", day);
    expect(field("inv-num").value).toBe(`${YEAR + 1}-0001`);
    await type("inv-issue", `${YEAR}-12-30`);
    expect(field("inv-num").value).toBe(`${YEAR}-0002`);
    await type("inv-issue", day);
    await click("Vystavit fakturu");
    expect(sent[0], JSON.stringify(sent[0]?.response)).toMatchObject({ status: 200 });
    expect(await invoiceRow(draft.id)).toMatchObject({ status: "issued", number: `${YEAR + 1}-0001`, issueDate: day });
    expect(await nextNumber(company)).toBe(2);
  }, 60000);

  it("přepnutí jazyka importovaného konceptu bez kurzu v editoru nezmění kurz ani částky", async () => {
    const { company } = await setup();
    const inv = await importInvoice(company, {
      currency: "EUR", subtotalMinor: 10000, vatTotalMinor: 2100, totalMinor: 12100,
      items: [{ description: "A", unitPriceMinor: 5000, vatRate: 21, subtotalMinor: 5000, vatMinor: 1049, totalMinor: 6049 }, { description: "B", unitPriceMinor: 5000, vatRate: 21, subtotalMinor: 5000, vatMinor: 1051, totalMinor: 6051 }],
    });
    await db.update(invoices).set({ exchangeRate: "1", exchangeRateAmount: 1, exchangeRateMilli: 1000, exchangeRateSource: "import", exchangeRateDate: null }).where(eq(invoices.id, inv.id));
    const [before, items] = [await invoiceRow(inv.id), await itemRows(inv.id)];
    await openDraft(inv.id);
    await choose("inv-lang", /Angličtina/);
    await click("Uložit koncept");
    expect(sent[0], JSON.stringify(sent[0]?.response)).toMatchObject({ status: 200 });
    const money = (r: typeof before) => [r.exchangeRate, r.exchangeRateMilli, r.exchangeRateSource, r.exchangeRateDate, r.subtotalMinor, r.vatTotalMinor, r.totalMinor, r.totalCzkMinor];
    const after = await invoiceRow(inv.id);
    expect(after.printLanguage).toBe("en");
    expect(money(after)).toEqual(money(before));
    expect((await itemRows(inv.id)).map((i) => i.totalMinor)).toEqual(items.map((i) => i.totalMinor));
  }, 60000);

  it("vyúčtování v editoru: úvodní text i náhled jsou v jazyce dokladu a vystaví se se skutečným odpočtem", async () => {
    const { company } = await setup({ vatPayer: false, vatStatus: "non_vat_payer" });
    const proforma = await mcp(company, "create_invoice", { docType: "proforma", action: "issue", customerName: "Odběratel", customerStreet: "Ulice 1", customerCity: "Praha", items: [{ description: "Práce", unitPrice: 1000 }] });
    const pay = (amount: number) => mcp(company, "record_payment", { invoiceId: proforma.id, amount });
    await pay(200);
    await openNew({ settleProformaId: proforma.id });
    const shown = () => plain(document.getElementById("settlement-note")?.textContent ?? "");
    expect(shown()).toContain("odpočet zálohy 200 Kč");
    expect(field("note-before").value).toBe("");
    await type("note-before", "Vlastní text");
    await choose("inv-lang", /Angličtina/);
    expect(shown()).toContain("advance payment deducted: 200 CZK");
    expect(shown()).toContain(plain(preview().settlementNote!));
    expect(preview().noteBefore).toBe("Vlastní text");
    await pay(100);
    await click("Vystavit fakturu");
    await click("Vystavit s přepočtem");
    expect(sent.at(-1), JSON.stringify(sent.at(-1)?.response)).toMatchObject({ status: 201 });
    const issued = await invoiceRow(sent.at(-1)!.response.id as string);
    expect(issued.totalMinor).toBe(70000);
    expect(plain(await loadSettlementNote(db, issued))).toContain("advance payment deducted: 300 CZK");
    expect(issued.noteBefore).toBe("Vlastní text");
  }, 60000);

  it.each(["koncept", "nová faktura"])("vyúčtování zálohy (%s): platba během dialogu vyžádá nové potvrzení", async (kind) => {
    const { company } = await setup({ vatPayer: false, vatStatus: "non_vat_payer" });
    const proforma = await mcp(company, "create_invoice", { docType: "proforma", action: "issue", customerName: "Odběratel", customerStreet: "Ulice 1", customerCity: "Praha", items: [{ description: "Práce", unitPrice: 1000 }] });
    await openNew({ settleProformaId: proforma.id });
    let draftId = "";
    if (kind === "koncept") {
      await click("Uložit koncept");
      draftId = sent[0]!.response.id as string;
      await openDraft(draftId);
    }
    sent = [];
    const pay = (amount: number) => mcp(company, "record_payment", { invoiceId: proforma.id, amount });
    await pay(100);
    await click("Vystavit fakturu");
    expect(sent[0], JSON.stringify(sent[0]?.response)).toMatchObject({ status: 409, response: { code: "amounts_confirmation_required", reason: "changed", amounts: { stored: { totalMinor: 100000 }, calculated: { totalMinor: 90000 } } } });
    await pay(100);
    await click("Vystavit s přepočtem");
    expect(sent[1]).toMatchObject({ status: 409, response: { amounts: { calculated: { totalMinor: 80000 } } } });
    expect(await nextNumber(company)).toBe(2);
    if (draftId) expect(await invoiceRow(draftId)).toMatchObject({ status: "draft", totalMinor: 100000 });
    expect(document.body.textContent!.replace(/\s/g, " ")).toContain("800 Kč");
    await click("Vystavit s přepočtem");
    expect(sent[2], JSON.stringify(sent[2]?.response).slice(0, 300)).toMatchObject({ status: kind === "koncept" ? 200 : 201 });
    const issued = (await db.select().from(invoices).where(eq(invoices.companyId, company.id))).filter((i) => i.docType === "invoice");
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({ status: "issued", totalMinor: 80000, number: `${YEAR}-0002` });
  }, 60000);
});
