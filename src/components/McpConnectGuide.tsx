"use client";

import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  MCP_API_KEY_ENV,
  MCP_CLAUDE_CODE_COMMAND,
  MCP_CODEX_CONFIG,
  MCP_CONNECT_PROMPT,
  MCP_HTTP_CONFIG,
  MCP_REMOTE_CONFIG,
  MCP_URL,
} from "@/lib/mcp/connect";

const SNIPPETS = [
  {
    title: "Codex",
    note: (
      <>
        Do <code className="mono">~/.codex/config.toml</code>, klíč do proměnné prostředí{" "}
        <code className="mono">{MCP_API_KEY_ENV}</code>.
      </>
    ),
    code: MCP_CODEX_CONFIG,
  },
  {
    title: "Claude Code",
    note: (
      <>
        Klíč do proměnné prostředí <code className="mono">{MCP_API_KEY_ENV}</code>.
      </>
    ),
    code: MCP_CLAUDE_CODE_COMMAND,
  },
  {
    title: "Claude Desktop a další klienti (mcp-remote)",
    note: <>Klíč předá mcp-remote v hlavičce Authorization.</>,
    code: MCP_REMOTE_CONFIG,
  },
  {
    title: "Klienti s vlastními HTTP hlavičkami (Cursor, T3 Code…)",
    note: null,
    code: MCP_HTTP_CONFIG,
  },
];

/** Adresa MCP serveru a ukázkové konfigurace klientů s API klíčem (bez OAuth). */
export function McpConnectGuide({ onToast }: { onToast: (message: string) => void }) {
  async function copy(text: string, message: string) {
    try {
      await navigator.clipboard.writeText(text);
      onToast(message);
    } catch {
      onToast("Kopírování se nepodařilo. Označte text a zkopírujte ho ručně.");
    }
  }

  return (
    <div className="space-y-5">
      <div>
        <h3 className="mb-1.5 text-sm font-bold">Adresa MCP serveru</h3>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Server ověřuje jen API klíč v hlavičce <code className="mono">Authorization: Bearer …</code>.
          Klíč vygenerujete vlevo a do konfigurace ho vložte místo <code className="mono">mnm_live_...</code>{" "}
          nebo do proměnné prostředí.
        </p>
        <div className="mt-2.5 flex items-center gap-2">
          <code className="mono text-xs rounded-[3px] border border-border bg-card px-3 py-2">{MCP_URL}</code>
          <Button type="button" variant="link" onClick={() => void copy(MCP_URL, "Adresa MCP serveru zkopírována.")}>
            <Copy className="size-3.5" />
            Kopírovat
          </Button>
        </div>
      </div>

      {SNIPPETS.map((snippet) => (
        <div key={snippet.title}>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold">{snippet.title}</h3>
            <Button
              type="button"
              variant="link"
              onClick={() => void copy(snippet.code, `Konfigurace pro ${snippet.title} zkopírována.`)}
            >
              <Copy className="size-3.5" />
              Kopírovat
            </Button>
          </div>
          {snippet.note && <p className="mb-2 text-xs text-muted-foreground">{snippet.note}</p>}
          <pre className="mono text-xs rounded-[3px] border border-border bg-card p-4 overflow-x-auto leading-relaxed">
            {snippet.code}
          </pre>
        </div>
      ))}

      <div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void copy(MCP_CONNECT_PROMPT, "Prompt zkopírován. Vložte ho svému AI asistentovi.")}
          >
            <Copy className="size-3.5" />
            Zkopírovat prompt
          </Button>
          <span className="text-xs text-muted-foreground">
            Vložte ho asistentovi: připojí se, řekne vám, co umí, a bez vašeho potvrzení nic nevystaví.
          </span>
        </div>
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-muted-foreground">Zobrazit prompt</summary>
          <pre className="mono mt-2 whitespace-pre-wrap rounded-[3px] border border-border bg-card p-3 leading-relaxed">
            {MCP_CONNECT_PROMPT}
          </pre>
        </details>
      </div>
    </div>
  );
}
