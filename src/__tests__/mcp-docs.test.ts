import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MCP_CLAUDE_CODE_COMMAND, MCP_CODEX_CONFIG, MCP_URL } from "@/lib/mcp/connect";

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
