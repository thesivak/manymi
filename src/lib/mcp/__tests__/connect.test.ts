import { describe, expect, it } from "vitest";
import {
  MCP_API_PATH,
  MCP_CLAUDE_CODE_COMMAND,
  MCP_CODEX_CONFIG,
  MCP_CONNECT_PROMPT,
  MCP_HTTP_CONFIG,
  MCP_PATH,
  MCP_REMOTE_CONFIG,
  MCP_URL,
} from "@/lib/mcp/connect";

const ALL = [MCP_CODEX_CONFIG, MCP_CLAUDE_CODE_COMMAND, MCP_REMOTE_CONFIG, MCP_HTTP_CONFIG, MCP_CONNECT_PROMPT];

describe("MCP — adresa a ukázkové konfigurace v Nastavení", () => {
  it("veřejná adresa je https://app.manymi.cz/mcp", () => {
    expect(MCP_PATH).toBe("/mcp");
    expect(MCP_API_PATH).toBe("/api/mcp");
    expect(MCP_URL).toBe("https://app.manymi.cz/mcp");
  });

  it("Codex config čte klíč z MANYMI_API_KEY", () => {
    expect(MCP_CODEX_CONFIG).toBe(
      '[mcp_servers.manymi]\nurl = "https://app.manymi.cz/mcp"\nbearer_token_env_var = "MANYMI_API_KEY"',
    );
  });

  it("mcp-remote předá klíč hlavičkou Authorization", () => {
    const config = JSON.parse(MCP_REMOTE_CONFIG);
    const server = config.mcpServers.manymi;
    expect(server.command).toBe("npx");
    expect(server.args).toEqual(["-y", "mcp-remote", MCP_URL, "--header", "Authorization:${AUTH_HEADER}"]);
    expect(server.env.AUTH_HEADER).toBe("Bearer mnm_live_...");
  });

  it("HTTP config a Claude Code posílají Bearer klíč na /mcp", () => {
    const http = JSON.parse(MCP_HTTP_CONFIG).mcpServers.manymi;
    expect(http).toEqual({ url: MCP_URL, headers: { Authorization: "Bearer mnm_live_..." } });
    expect(MCP_CLAUDE_CODE_COMMAND).toBe(
      'claude mcp add --transport http manymi https://app.manymi.cz/mcp --header "Authorization: Bearer $MANYMI_API_KEY"',
    );
  });

  it("žádný snippet neukazuje starou adresu, OAuth ani skutečný klíč", () => {
    for (const text of ALL) {
      expect(text).toContain(MCP_URL);
      expect(text).not.toContain("/api/mcp");
      expect(text).not.toMatch(/mnm_live_[A-Za-z0-9]{4,}/);
    }
    expect(MCP_CONNECT_PROMPT).toMatch(/žádný OAuth/);
  });
});
