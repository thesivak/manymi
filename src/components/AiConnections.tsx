"use client";

import { Copy } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatDateCz } from "@/lib/domain/money";
import { MCP_CONNECT_PROMPT, MCP_RESOURCE } from "@/lib/oauth-mcp";

interface AiConnection {
  id: string;
  clientName: string;
  companyName: string | null;
  canWrite: boolean;
  createdAt: string;
}

/** Návod na připojení AI asistenta přes OAuth a seznam připojených asistentů s odpojením. */
export function AiConnections({ onToast }: { onToast: (message: string) => void }) {
  const [items, setItems] = useState<AiConnection[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/settings/ai-connections");
    const json = (await res.json().catch(() => ({}))) as { data?: AiConnection[] };
    setItems(json.data ?? []);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function disconnect(item: AiConnection) {
    if (!window.confirm(`Odpojit ${item.clientName}? Asistent okamžitě ztratí přístup k firmě ${item.companyName ?? ""}.`)) return;
    setBusy(item.id);
    const res = await fetch(`/api/settings/ai-connections?id=${encodeURIComponent(item.id)}`, { method: "DELETE" });
    setBusy(null);
    if (res.ok) {
      onToast(`${item.clientName} odpojen.`);
      void load();
    } else {
      onToast("Odpojení se nepodařilo.");
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h3 className="mb-1.5 text-sm font-bold">Připojit AI asistenta (doporučeno)</h3>
        <p className="text-sm text-muted-foreground leading-relaxed">
          V Claudovi, ChatGPT nebo jiném asistentovi s podporou MCP přidejte vlastní konektor
          (Custom connector) s touto adresou. Přihlásíte se do Manymi, vyberete firmu a povolíte
          přístup, API klíč není potřeba.
        </p>
        <div className="mt-2.5 flex items-center gap-2">
          <code className="mono text-xs rounded-[3px] border border-border bg-card px-3 py-2">{MCP_RESOURCE}</code>
          <Button
            type="button"
            variant="link"
            onClick={() => {
              navigator.clipboard?.writeText(MCP_RESOURCE);
              onToast("Adresa MCP serveru zkopírována.");
            }}
          >
            <Copy className="size-3.5" />
            Kopírovat
          </Button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              navigator.clipboard?.writeText(MCP_CONNECT_PROMPT);
              onToast("Prompt zkopírován. Vložte ho svému AI asistentovi.");
            }}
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

      <div>
        <h3 className="mb-2 text-sm font-bold">Připojení asistenti</h3>
        {items === null ? (
          <p className="text-sm text-muted-foreground">Načítám…</p>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Zatím jste nepřipojili žádného AI asistenta.</p>
        ) : (
          <ul className="divide-y divide-border rounded-[3px] border border-border bg-card">
            {items.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="text-sm">
                  <div className="font-semibold">{item.clientName}</div>
                  <div className="text-muted-foreground">
                    {item.companyName ?? "Firma už neexistuje"} · {item.canWrite ? "čtení i zápis" : "jen čtení"} · od{" "}
                    {formatDateCz(item.createdAt.slice(0, 10))}
                  </div>
                </div>
                <Button type="button" variant="outline" size="sm" disabled={busy === item.id} onClick={() => disconnect(item)}>
                  {busy === item.id ? "Odpojuji…" : "Odpojit"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
