import { describe, expect, it, vi } from "vitest";
import {
  assertCompanyRefs,
  canGrantRole,
  INVITATION_TTL_DAYS,
  isInvitationExpired,
  isKnownRole,
  isOwnerRole,
  KNOWN_ROLES,
  normalizeRefId,
  requireOwner,
  type CompanyRefLookup,
} from "../permissions";

describe("permissions — role", () => {
  it("zná pouze role owner a accountant", () => {
    expect(KNOWN_ROLES).toEqual(["owner", "accountant"]);
    expect(isKnownRole("owner")).toBe(true);
    expect(isKnownRole("accountant")).toBe(true);
    for (const role of ["admin", "Owner", "", " owner", null, undefined, 1, {}]) {
      expect(isKnownRole(role)).toBe(false);
    }
  });

  it("za vlastníka považuje jen přesně 'owner'", () => {
    expect(isOwnerRole("owner")).toBe(true);
    expect(isOwnerRole("accountant")).toBe(false);
    expect(isOwnerRole("OWNER")).toBe(false);
    expect(isOwnerRole(undefined)).toBe(false);
  });

  it("roli může udělit jen vlastník a jen známou roli", () => {
    expect(canGrantRole("owner", "owner")).toBe(true);
    expect(canGrantRole("owner", "accountant")).toBe(true);
    expect(canGrantRole("owner", "admin")).toBe(false);
    expect(canGrantRole("accountant", "owner")).toBe(false);
    expect(canGrantRole("accountant", "accountant")).toBe(false);
    expect(canGrantRole("unknown", "accountant")).toBe(false);
  });

  it("requireOwner vrací null pro vlastníka a 403 pro ostatní", async () => {
    expect(requireOwner({ role: "owner" })).toBeNull();

    const denied = requireOwner({ role: "accountant" }, "Jen vlastník.");
    expect(denied?.status).toBe(403);
    expect(await denied?.json()).toEqual({ error: "Jen vlastník." });

    expect(requireOwner({ role: "something-else" })?.status).toBe(403);
  });
});

describe("permissions — platnost pozvánky", () => {
  const now = new Date("2026-06-15T12:00:00.000Z");
  const daysAgo = (days: number) =>
    new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

  it("čerstvá pozvánka je platná", () => {
    expect(isInvitationExpired(daysAgo(0), now)).toBe(false);
    expect(isInvitationExpired(daysAgo(INVITATION_TTL_DAYS - 1), now)).toBe(false);
    expect(isInvitationExpired(daysAgo(INVITATION_TTL_DAYS), now)).toBe(false);
  });

  it("pozvánka starší než TTL je prošlá", () => {
    expect(isInvitationExpired(daysAgo(INVITATION_TTL_DAYS + 0.01), now)).toBe(true);
    expect(isInvitationExpired(daysAgo(365), now)).toBe(true);
  });

  it("neplatné datum se bere jako prošlé", () => {
    expect(isInvitationExpired("", now)).toBe(true);
    expect(isInvitationExpired("not-a-date", now)).toBe(true);
  });
});

describe("permissions — odkazy v rámci firmy", () => {
  it("normalizeRefId vrací neprázdný ořezaný řetězec nebo null", () => {
    expect(normalizeRefId("abc")).toBe("abc");
    expect(normalizeRefId("  abc  ")).toBe("abc");
    expect(normalizeRefId("")).toBeNull();
    expect(normalizeRefId("   ")).toBeNull();
    expect(normalizeRefId(null)).toBeNull();
    expect(normalizeRefId(undefined)).toBeNull();
    expect(normalizeRefId(42)).toBeNull();
    expect(normalizeRefId({ id: "x" })).toBeNull();
  });

  const owned: Record<string, Set<string>> = {
    "company-a": new Set(["contact:c1", "bankAccount:b1", "sequence:s1"]),
    "company-b": new Set(["contact:c2"]),
  };
  const lookup: CompanyRefLookup = async (kind, id, companyId) =>
    owned[companyId]?.has(`${kind}:${id}`) ?? false;

  it("projde, pokud všechny odkazy patří firmě", async () => {
    const result = await assertCompanyRefs(
      "company-a",
      { contact: "c1", bankAccount: "b1", sequence: "s1" },
      lookup,
    );
    expect(result).toBeNull();
  });

  it("prázdné odkazy přeskočí bez dotazu", async () => {
    const spy = vi.fn(lookup);
    const result = await assertCompanyRefs(
      "company-a",
      { contact: null, bankAccount: undefined, sequence: "" },
      spy,
    );
    expect(result).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("odmítne kontakt jiné firmy s 400", async () => {
    const result = await assertCompanyRefs("company-a", { contact: "c2" }, lookup);
    expect(result?.status).toBe(400);
    expect((await result?.json()).error).toMatch(/kontakt/);
  });

  it("odmítne neexistující bankovní účet a číselnou řadu", async () => {
    const bank = await assertCompanyRefs("company-b", { bankAccount: "b1" }, lookup);
    expect(bank?.status).toBe(400);
    expect((await bank?.json()).error).toMatch(/bankovní účet/);

    const seq = await assertCompanyRefs("company-a", { sequence: "missing" }, lookup);
    expect(seq?.status).toBe(400);
    expect((await seq?.json()).error).toMatch(/číselná řada/);
  });

  it("předává lookupu správné companyId", async () => {
    const spy = vi.fn(lookup);
    await assertCompanyRefs("company-b", { contact: "c2" }, spy);
    expect(spy).toHaveBeenCalledWith("contact", "c2", "company-b");
  });
});
