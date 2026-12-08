"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ImageUp, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { COMPANY_LOGO_ACCEPT, COMPANY_LOGO_MAX_BYTES } from "@/lib/company-logo";

interface CompanyLogoUploaderProps {
  logoUrl: string | null;
  companyName: string;
  disabled?: boolean;
  onMessage: (message: string) => void;
}

export function CompanyLogoUploader({
  logoUrl: initialLogoUrl,
  companyName,
  disabled = false,
  onMessage,
}: CompanyLogoUploaderProps) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [logoUrl, setLogoUrl] = useState(initialLogoUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function upload(file: File) {
    setError("");
    if (file.size > COMPANY_LOGO_MAX_BYTES) {
      setError("Logo může mít nejvýše 1 MB.");
      return;
    }
    if (file.type && !COMPANY_LOGO_ACCEPT.split(",").includes(file.type)) {
      setError("Logo musí být obrázek ve formátu PNG nebo JPG.");
      return;
    }
    setBusy(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const res = await fetch("/api/settings/logo", { method: "POST", body });
      const json = (await res.json().catch(() => ({}))) as { logoUrl?: string; error?: string };
      if (!res.ok) {
        setError(json.error || "Logo se nepodařilo nahrát.");
        return;
      }
      setLogoUrl(json.logoUrl ?? null);
      onMessage("Logo bylo nahráno.");
      router.refresh();
    } catch {
      setError("Logo se nepodařilo nahrát.");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function remove() {
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/settings/logo", { method: "DELETE" });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setError(json.error || "Logo se nepodařilo odebrat.");
        return;
      }
      setLogoUrl(null);
      onMessage("Logo bylo odebráno.");
      router.refresh();
    } catch {
      setError("Logo se nepodařilo odebrat.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-1.5">
      <Label htmlFor="s-logo">Logo firmy</Label>
      <div className="flex flex-wrap items-center gap-4">
        <div className="company-logo-preview" aria-hidden={!logoUrl}>
          {logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- soukromý obrázek z API, ne statický asset
            <img src={logoUrl} alt={`Logo ${companyName}`} />
          ) : (
            <span className="text-xs text-muted-foreground">Bez loga</span>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <input
            ref={inputRef}
            id="s-logo"
            type="file"
            accept={COMPANY_LOGO_ACCEPT}
            className="sr-only"
            disabled={disabled || busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void upload(file);
            }}
          />
          <Button
            type="button"
            variant="outline"
            disabled={disabled || busy}
            onClick={() => inputRef.current?.click()}
          >
            {busy ? <Loader2 className="size-4 animate-spin" /> : <ImageUp className="size-4" />}
            {logoUrl ? "Nahrát jiné logo" : "Nahrát logo"}
          </Button>
          {logoUrl && (
            <Button type="button" variant="ghost" disabled={disabled || busy} onClick={remove}>
              <Trash2 className="size-4" />
              Odebrat
            </Button>
          )}
        </div>
      </div>
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          PNG nebo JPG do 1 MB. Zobrazí se v hlavičce faktur a v aplikaci. Nejlépe vypadá
          vodorovné logo na průhledném nebo bílém pozadí.
        </p>
      )}
    </div>
  );
}
