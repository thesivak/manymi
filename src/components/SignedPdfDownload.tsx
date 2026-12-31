"use client";

import { useEffect, useRef, useState } from "react";

type State =
  | { kind: "loading" }
  | { kind: "done"; filename: string; href: string }
  | { kind: "error"; message: string };

function filenameFrom(disposition: string | null, fallback: string): string {
  const match = /filename="([^"]+)"/.exec(disposition ?? "");
  return match?.[1] ?? fallback;
}

/**
 * Stáhne PDF přes podepsaný token z fragmentu URL. Token se pošle jen v hlavičce Authorization
 * a z adresního řádku se hned odstraní (nezůstane v historii ani ve sdíleném odkazu).
 */
export function SignedPdfDownload({ invoiceId }: { invoiceId: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  // Token se z adresy čte jen jednou (dvojí spuštění efektu ve StrictMode ho už v URL nenajde).
  const tokenRef = useRef<string | null>(null);

  useEffect(() => {
    if (tokenRef.current === null) {
      tokenRef.current = window.location.hash.slice(1);
      if (tokenRef.current) window.history.replaceState(null, "", window.location.pathname);
    }
    const token = tokenRef.current;
    if (!token) {
      setState({ kind: "error", message: "Odkaz neobsahuje token. Vyžádejte si nový odkaz přes get_invoice_pdf." });
      return;
    }
    let objectUrl = "";
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/invoices/${encodeURIComponent(invoiceId)}/pdf?download=1`, {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
          credentials: "omit",
          signal: controller.signal,
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          setState({ kind: "error", message: body?.error ?? `Stažení se nepodařilo (HTTP ${res.status}).` });
          return;
        }
        const filename = filenameFrom(res.headers.get("content-disposition"), "doklad.pdf");
        objectUrl = URL.createObjectURL(await res.blob());
        const link = document.createElement("a");
        link.href = objectUrl;
        link.download = filename;
        link.click();
        setState({ kind: "done", filename, href: objectUrl });
      } catch (err) {
        if (controller.signal.aborted) return;
        setState({ kind: "error", message: err instanceof Error ? err.message : "Stažení se nepodařilo." });
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [invoiceId]);

  if (state.kind === "loading") return <p className="text-sm text-muted-foreground">Stahuji PDF…</p>;
  if (state.kind === "error") return <p className="text-sm text-destructive">{state.message}</p>;
  return (
    <p className="text-sm">
      PDF se stáhlo.{" "}
      <a className="underline" href={state.href} download={state.filename}>
        Stáhnout znovu ({state.filename})
      </a>
    </p>
  );
}
