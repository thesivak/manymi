import { describe, expect, it } from "vitest";
import type { PartySnapshot } from "@/lib/pdf/invoice-pdf";
import {
  applyAresParty, bindCustomerOwner, changeCustomerEmail, changeCustomerIdentifiers, changeCustomerName, customerFromContact,
  initialCustomerOwner, removedCustomerEmail, type CustomerContact, type CustomerForm,
} from "../customer-form";

/** E-mail odběratele nesmí přejít na jinou firmu, ať se odběratel změní jakkoli. */

const ALFA_ICO = "27082440";
const BETA_ICO = "25063677";
const MAIL = "alfa@example.test";
const BETA_ARES = { ico: BETA_ICO, name: "Beta s.r.o.", dic: `CZ${BETA_ICO}`, street: "Betova 2", city: "Brno", zip: "602 00" };
const party = (extra: Partial<PartySnapshot> = {}): PartySnapshot => ({
  name: "Alfa", ico: "", dic: "", vatPayer: false, street: "", city: "", zip: "", country: "Česká republika", email: MAIL, ...extra,
});
/** Uložený koncept (MCP, import) nebo šablona. */
const stored = (extra: Partial<PartySnapshot> = {}): CustomerForm => ({ customer: party(extra), owner: initialCustomerOwner(party(extra)) });
const contact = (extra: Partial<CustomerContact> = {}): CustomerContact => ({
  id: "alfa", name: "Alfa", ico: "", dic: "", vatPayer: false, street: "", city: "", zip: "", country: "Česká republika", email: MAIL, ...extra,
});
const empty: CustomerForm = { customer: party({ name: "", email: "" }), owner: null };

type Step = (f: CustomerForm) => CustomerForm;
const build = (contacts: CustomerContact[] = []) => ({
  ico: (ico: string): Step => (f) => changeCustomerIdentifiers(f, { ico }, contacts),
  dic: (dic: string): Step => (f) => changeCustomerIdentifiers(f, { dic }, contacts),
  name: (name: string): Step => (f) => changeCustomerName(f, name, contacts),
  email: (email: string): Step => (f) => changeCustomerEmail(f, email, contacts),
  ares: (data: Parameters<typeof applyAresParty>[1]): Step => (f) => applyAresParty(f, data, contacts),
});
const run = (form: CustomerForm, ...steps: Step[]) => steps.reduce((f, step) => step(f), form);
const { ico, dic, name, email, ares } = build();

describe("změna odběratele ve formuláři", () => {
  const sources: Array<[string, CustomerForm]> = [
    ["koncept bez IČO, DIČ a kontaktu", stored()],
    ["koncept s IČO", stored({ ico: ALFA_ICO })],
    ["koncept jen s DIČ", stored({ dic: "CZ27082440" })],
    ["kontakt bez IČO a DIČ", customerFromContact(contact())],
    ["kontakt s IČO", customerFromContact(contact({ ico: ALFA_ICO }))],
    ["ručně psaný odběratel", run(empty, name("Alfa"), email(MAIL))],
  ];
  const changes: Array<[string, Step[]]> = [
    ["platné IČO a ARES", [ico(BETA_ICO), ares(BETA_ARES)]],
    ["IČO po číslicích a ARES", [...Array.from(BETA_ICO, (_, i) => ico(BETA_ICO.slice(0, i + 1))), ares(BETA_ARES)]],
    ["IČO, ARES dvakrát", [ico(BETA_ICO), ares(BETA_ARES), ares(BETA_ARES)]],
    ["platné IČO a ruční název", [ico(BETA_ICO), name("Beta")]],
    ["ruční název a IČO", [name("Beta"), ico(BETA_ICO)]],
    ["smazaný název, IČO a nový název", [name(""), ico(BETA_ICO), name("Beta")]],
    ["DIČ a ruční název", [dic("CZ25063677"), name("Beta")]],
    ["DIČ, IČO a ARES", [dic("CZ25063677"), ico(BETA_ICO), ares(BETA_ARES)]],
    ["smazané identifikátory a jiný název", [ico(""), dic(""), name("Beta")]],
    ["neplatné IČO a jiný název", [ico("123"), name("Beta")]],
  ];
  for (const [source, form] of sources) {
    it.each(changes)(`${source} → %s: e-mail nezůstane`, (_label, steps) => {
      const result = run(form, ...steps);
      expect(result.customer.email).toBe("");
      expect(removedCustomerEmail(result, [])).toBe(MAIL);
    });
  }

  // Uložení a znovuotevření konceptu kdekoli po cestě: z uložených údajů zbude jen snapshot odběratele.
  const reopen: Step = (f) => ({ customer: f.customer, owner: initialCustomerOwner(f.customer) });
  for (const [source, form] of sources) {
    it.each(changes)(`${source} → %s: e-mail nepřežije ani s uložením mezi kroky`, (_label, steps) => {
      for (let saved = 0; saved < 2 ** steps.length; saved++) {
        const path = steps.flatMap((step, i) => ((saved >> i) & 1 ? [step, reopen] : [step]));
        expect(run(form, reopen, ...path).customer.email, `uložení ${saved.toString(2)}`).toBe("");
        expect(run(form, ...path).customer.email, `uložení ${saved.toString(2)}`).toBe("");
      }
    });
  }

  it("kontakt založený ze smíšených údajů (Alfa s IČO Bety) e-mail Betě nedodá", () => {
    const mixed = build([contact({ id: "mix", ico: BETA_ICO })]);
    expect(run(empty, mixed.ico(BETA_ICO), mixed.ares(BETA_ARES)).customer).toMatchObject({ name: "Beta s.r.o.", email: "" });
    expect(run(empty, mixed.ares(BETA_ARES)).customer.email).toBe("");
  });

  it("nový ručně zadaný odběratel: e-mail zůstane v jakémkoli pořadí vyplnění", () => {
    const fields: Step[] = [name("Alfa"), email(MAIL), ico(ALFA_ICO), dic(`CZ${ALFA_ICO}`)];
    const orders = (left: Step[]): Step[][] => (left.length === 0 ? [[]] : left.flatMap((f) => orders(left.filter((x) => x !== f)).map((rest) => [f, ...rest])));
    for (const order of orders(fields)) {
      const blurred = order.flatMap((step) => [step, bindCustomerOwner]);
      expect(run(empty, ...order).customer.email).toBe(MAIL);
      expect(run(empty, ...blurred).customer.email).toBe(MAIL);
      expect(run(empty, ...blurred, reopen, name("Beta")).customer.email).toBe("");
    }
  });

  it("e-mail předchozího nahradí e-mail kontaktu nového odběratele", () => {
    const contacts = [contact({ id: "beta", name: "Beta s.r.o.", ico: BETA_ICO, email: "beta@example.test" })];
    const b = build(contacts);
    for (const steps of [[b.ico(BETA_ICO)], [b.ico(BETA_ICO), b.ares(BETA_ARES)], [b.ares(BETA_ARES)]]) {
      const result = run(stored(), ...steps);
      expect(result.customer).toMatchObject({ name: "Beta s.r.o.", email: "beta@example.test" });
      expect(removedCustomerEmail(result, contacts)).toBe("");
    }
    // Kontakt bez e-mailu: pole je prázdné, ne po předchozím.
    const silent = [{ ...contacts[0]!, email: "" }];
    expect(run(stored(), build(silent).ico(BETA_ICO)).customer.email).toBe("");
  });

  it("stejný odběratel (název a společný identifikátor) o e-mail nepřijde", () => {
    const aresAlfa = { ico: ALFA_ICO, name: "ALFA", dic: `CZ${ALFA_ICO}` };
    const withIco = stored({ ico: ALFA_ICO });
    expect(run(withIco, ares(aresAlfa)).customer.email).toBe(MAIL);
    expect(run(withIco, dic(`CZ${ALFA_ICO}`)).customer.email).toBe(MAIL);
    expect(run(withIco, name("Beta"), name("Alfa")).customer.email).toBe(MAIL);
    expect(run(withIco, ico(BETA_ICO), ico(ALFA_ICO)).customer.email).toBe(MAIL);
    expect(run(withIco, ico("2708"), ares(aresAlfa)).customer.email).toBe(MAIL);
    expect(run(stored(), ico(BETA_ICO), ico("")).customer.email).toBe(MAIL);
  });

  it("nejistý vlastník: e-mail se odebere a nabídne k ponechání", () => {
    const aresAlfa = { ico: ALFA_ICO, name: "Alfa s.r.o.", dic: `CZ${ALFA_ICO}` };
    for (const steps of [[ico(ALFA_ICO)], [ico(ALFA_ICO), ares(aresAlfa)], [name("Alfa Group")]]) {
      const result = run(stored(), ...steps);
      expect(result.customer.email).toBe("");
      expect(removedCustomerEmail(result, [])).toBe(MAIL);
      expect(run(result, email(removedCustomerEmail(result, []))).customer.email).toBe(MAIL);
    }
  });

  it("odebraný e-mail jde výslovně ponechat a pak platí pro nového odběratele", () => {
    const beta = run(stored(), ico(BETA_ICO), ares(BETA_ARES));
    const kept = run(beta, email(removedCustomerEmail(beta, [])));
    expect(run(kept, ares(BETA_ARES)).customer.email).toBe(MAIL);
    expect(run(kept, ico(ALFA_ICO)).customer.email).toBe("");
  });

  it("e-mail zadaný před odběratelem se naváže po opuštění pole", () => {
    expect(run(empty, email(MAIL), ico(BETA_ICO), ares(BETA_ARES)).customer.email).toBe(MAIL);
    expect(run(empty, email(MAIL), name("Alfa"), ico(BETA_ICO), ares(BETA_ARES)).customer.email).toBe("");
    expect(run(empty, email(MAIL), name("Alfa"), bindCustomerOwner, name("Beta")).customer.email).toBe("");
    expect(run(empty, email(MAIL), ico(ALFA_ICO), bindCustomerOwner, ico(BETA_ICO)).customer.email).toBe("");
    // Rozepsané IČO není totožnost: dopsání e-mail neodebere.
    expect(run(empty, email(MAIL), ico("2708"), bindCustomerOwner, ico(ALFA_ICO)).customer.email).toBe(MAIL);
  });

  it("adresa napsaná k novému odběrateli opakované ARES bez adresy přežije", () => {
    const typed = run(stored({ street: "Alfova 1" }), ico(BETA_ICO), name("Beta s.r.o."));
    const form = { ...typed, customer: { ...typed.customer, street: "Nová 5", city: "Brno" } };
    expect(run(form, ares({ ico: BETA_ICO, name: "Beta s.r.o." })).customer).toMatchObject({ street: "Nová 5", city: "Brno", email: "" });
  });
});
