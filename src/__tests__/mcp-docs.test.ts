import { readFileSync } from "node:fs";
import path from "node:path";
import type { Metadata } from "next";
import { describe, expect, it } from "vitest";
import { MCP_CLAUDE_CODE_COMMAND, MCP_CODEX_CONFIG, MCP_CONNECT_PROMPT, MCP_URL } from "@/lib/mcp/connect";
import { MCP_TOOLS } from "@/lib/mcp/server";

const ROOT = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
/** Odsazení v markdownu (bloky v seznamu) nehraje roli. */
const dedent = (s: string) => s.replace(/^[ \t]+/gm, "");

describe("README — MCP", () => {
  const readme = read("README.md");

  it("uvádí https://app.manymi.cz/mcp a ne starou adresu", () => {
    expect(readme).toContain(`**MCP server:** \`${MCP_URL}\``);
    expect(readme).not.toContain("app.manymi.cz/api/mcp");
  });

  it("obsahuje Codex config, Claude Code a mcp-remote s hlavičkou Authorization", () => {
    expect(dedent(readme)).toContain(`\`\`\`toml\n${MCP_CODEX_CONFIG}\n\`\`\``);
    expect(readme).toContain(MCP_CLAUDE_CODE_COMMAND);
    expect(readme).toContain(`"args": ["-y", "mcp-remote", "${MCP_URL}", "--header", "Authorization:\${AUTH_HEADER}"]`);
    expect(readme).toContain('"AUTH_HEADER": "Bearer mnm_live_..."');
    expect(readme).not.toMatch(/mnm_live_[A-Za-z0-9]{4,}/);
  });

  it("počet nástrojů a jejich výčet v dokumentaci odpovídá serveru", () => {
    expect(readme).toContain(`(Streamable HTTP, ${MCP_TOOLS.length} nástrojů)`);
    const architecture = read("docs/ARCHITECTURE.md");
    for (const tool of MCP_TOOLS) {
      expect(architecture).toContain(`| \`${tool.name}\` |`);
      expect(MCP_CONNECT_PROMPT).toContain(tool.name);
    }
  });

  it("nepopisuje OAuth připojení k MCP", () => {
    expect(readme).not.toMatch(/Přístup přes OAuth|DCR nebo CIMD|\/oauth\/souhlas/);
  });
});

describe("Landing page — MCP", () => {
  const page = read("src/app/(site)/site/page.tsx");

  it("ukazuje app.manymi.cz/mcp a neslibuje ChatGPT ani OAuth výběr firmy", () => {
    expect(page).toContain("app.manymi.cz/mcp");
    expect(page).not.toContain("api/mcp");
    expect(page).not.toMatch(/ChatGPT|Grok|API klíč není potřeba|kterou při připojení vyberete|odpojit/);
  });

  it("FAQ: firmu určuje API klíč a jeho zrušení odebere přístup", () => {
    expect(page).toContain("Jen data firmy, ke které patří API klíč.");
    expect(page).toMatch(/když ho tam zrušíte, asistent přístup okamžitě ztratí/);
  });
});

describe("Landing page — metadata pro náhledy odkazů (og:/twitter:)", async () => {
  const NO_PROMISE = /ChatGPT|Grok/;
  // Řetězec segmentů domovské stránky manymi.cz/ (rewrite na /site): stránka → (site) layout → root layout.
  const chain: Array<{ name: string; metadata?: Metadata }> = [
    { name: "site/page", metadata: (await import("@/app/(site)/site/page")).metadata },
    { name: "(site)/layout", metadata: ((await import("@/app/(site)/layout")) as { metadata?: Metadata }).metadata },
    { name: "layout", metadata: (await import("@/app/layout")).metadata },
  ];
  /** Next bere openGraph/twitter z nejbližšího segmentu, který je definuje (bez slučování s rodiči). */
  const effective = <K extends keyof Metadata>(key: K) => chain.find((s) => s.metadata?.[key] !== undefined)?.metadata?.[key];

  it("žádný segment domovské stránky neslibuje ChatGPT ani Grok", () => {
    for (const segment of chain) expect(JSON.stringify(segment.metadata ?? {}), segment.name).not.toMatch(NO_PROMISE);
    expect(read("src/app/opengraph-image.alt.txt")).not.toMatch(NO_PROMISE);
  });

  it("og:description a twitter:description odpovídají textu Claude Code / Codex / Cursor", () => {
    const og = effective("openGraph") as { description?: string };
    const twitter = effective("twitter") as { description?: string };
    for (const description of [og?.description, twitter?.description]) {
      expect(description).toBeTruthy();
      expect(description).toContain("Claude Code, Codex nebo Cursor");
      expect(description).not.toMatch(NO_PROMISE);
    }
  });
});
