import { describe, expect, it } from "vitest";
import { isSiteHost, resolveHostRoute } from "@/lib/host-routing";

const urls = { siteUrl: "https://manymi.cz", appUrl: "https://app.manymi.cz" };
const route = (host: string, pathname: string, search = "") =>
  resolveHostRoute({ host, pathname, search }, urls);

describe("host routing", () => {
  it("pozná marketingovou doménu včetně www a portu", () => {
    expect(isSiteHost("manymi.cz", urls.siteUrl)).toBe(true);
    expect(isSiteHost("WWW.manymi.cz:443", urls.siteUrl)).toBe(true);
    expect(isSiteHost("app.manymi.cz", urls.siteUrl)).toBe(false);
    expect(isSiteHost("localhost:3000", urls.siteUrl)).toBe(false);
    expect(isSiteHost(null, urls.siteUrl)).toBe(false);
  });

  it("na manymi.cz ukáže landing page a waitlist", () => {
    expect(route("manymi.cz", "/")).toEqual({ kind: "rewrite", pathname: "/site" });
    expect(route("www.manymi.cz", "/")).toEqual({ kind: "rewrite", pathname: "/site" });
    expect(route("manymi.cz", "/waitlist")).toEqual({ kind: "next" });
    expect(route("manymi.cz", "/site")).toEqual({ kind: "redirect", url: "https://manymi.cz/" });
  });

  it("nechá API, robots a sitemap na manymi.cz bez přesměrování", () => {
    expect(route("manymi.cz", "/api/mcp")).toEqual({ kind: "next" });
    expect(route("www.manymi.cz", "/api/health")).toEqual({ kind: "next" });
    expect(route("manymi.cz", "/robots.txt")).toEqual({ kind: "next" });
    expect(route("manymi.cz", "/sitemap.xml")).toEqual({ kind: "next" });
  });

  it("nechá MCP server /mcp na manymi.cz bez přesměrování (middleware ho přepíše na /api/mcp)", () => {
    expect(route("manymi.cz", "/mcp")).toEqual({ kind: "next" });
    expect(route("www.manymi.cz", "/mcp")).toEqual({ kind: "next" });
    expect(route("app.manymi.cz", "/mcp")).toEqual({ kind: "next" });
    expect(route("manymi.cz", "/mcpx")).toEqual({ kind: "redirect", url: "https://app.manymi.cz/mcpx" });
    expect(route("manymi.cz", "/.well-known/oauth-authorization-server")).toEqual({ kind: "next" });
    expect(route("manymi.cz", "/mcp/.well-known/openid-configuration")).toEqual({ kind: "next" });
  });

  it("nechá právní stránky na manymi.cz", () => {
    expect(route("manymi.cz", "/podminky")).toEqual({ kind: "next" });
    expect(route("www.manymi.cz", "/ochrana-osobnich-udaju")).toEqual({ kind: "next" });
    expect(route("manymi.cz", "/zpracovatelska-smlouva")).toEqual({ kind: "next" });
    expect(route("manymi.cz", "/subdodavatele")).toEqual({ kind: "next" });
  });

  it("přesměruje stránky aplikace z manymi.cz na app.manymi.cz", () => {
    expect(route("manymi.cz", "/faktury/nova", "?typ=zaloha")).toEqual({
      kind: "redirect",
      url: "https://app.manymi.cz/faktury/nova?typ=zaloha",
    });
    expect(route("www.manymi.cz", "/sign-in")).toEqual({
      kind: "redirect",
      url: "https://app.manymi.cz/sign-in",
    });
    expect(route("manymi.cz", "/apimore")).toEqual({
      kind: "redirect",
      url: "https://app.manymi.cz/apimore",
    });
  });

  it("na app.manymi.cz, localhostu a preview nic nemění", () => {
    expect(route("app.manymi.cz", "/")).toEqual({ kind: "next" });
    expect(route("app.manymi.cz", "/faktury")).toEqual({ kind: "next" });
    expect(route("localhost:3000", "/site")).toEqual({ kind: "next" });
    expect(route("manymi-git-x.vercel.app", "/")).toEqual({ kind: "next" });
  });
});
