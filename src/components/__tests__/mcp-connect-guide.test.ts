import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { McpConnectGuide } from "@/components/McpConnectGuide";
import {
  MCP_CLAUDE_CODE_COMMAND,
  MCP_CODEX_CONFIG,
  MCP_CONNECT_PROMPT,
  MCP_HTTP_CONFIG,
  MCP_REMOTE_CONFIG,
  MCP_URL,
} from "@/lib/mcp/connect";

/** Text z HTML: bez tagů a s dekódovanými entitami, aby šlo porovnat se snippety. */
function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

describe("Nastavení → MCP & API (vykreslené)", () => {
  const html = renderToStaticMarkup(createElement(McpConnectGuide, { onToast: () => {} }));
  const text = textOf(html);

  it("ukazuje adresu https://app.manymi.cz/mcp", () => {
    expect(MCP_URL).toBe("https://app.manymi.cz/mcp");
    expect(text).toContain("https://app.manymi.cz/mcp");
  });

  it("vykreslí Codex, Claude Code, mcp-remote a HTTP konfiguraci beze změny", () => {
    for (const snippet of [MCP_CODEX_CONFIG, MCP_CLAUDE_CODE_COMMAND, MCP_REMOTE_CONFIG, MCP_HTTP_CONFIG, MCP_CONNECT_PROMPT]) {
      expect(text).toContain(snippet);
    }
    expect(text).toContain('[mcp_servers.manymi]\nurl = "https://app.manymi.cz/mcp"\nbearer_token_env_var = "MANYMI_API_KEY"');
    expect(text).toContain('"--header", "Authorization:${AUTH_HEADER}"');
  });

  it("neukazuje starou adresu, OAuth konektor ani skutečný klíč", () => {
    expect(text).not.toContain("/api/mcp");
    expect(text).not.toMatch(/mnm_live_[A-Za-z0-9]{4,}/);
    expect(text).not.toMatch(/Custom connector|API klíč není potřeba|Připojení asistenti/);
  });

  it("SettingsClient vykresluje právě tento návod a nemá vlastní MCP adresu", () => {
    const src = readFileSync(path.resolve(__dirname, "../SettingsClient.tsx"), "utf8");
    expect(src).toContain("<McpConnectGuide onToast={showToast} />");
    expect(src).not.toMatch(/api\/mcp|AiConnections|přes OAuth/);
  });
});
