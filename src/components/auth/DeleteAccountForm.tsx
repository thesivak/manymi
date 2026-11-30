"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authClient } from "@/lib/auth-client";

const CONFIRM = "SMAZAT";

export function DeleteAccountForm() {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onDelete() {
    setPending(true);
    setError(null);
    const res = await fetch("/api/account", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: value.trim() }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setError(data.error ?? "Účet se nepodařilo zrušit.");
      setPending(false);
      return;
    }
    await authClient.signOut().catch(() => undefined);
    router.replace("/sign-in");
    router.refresh();
  }

  return (
    <div className="auth-form">
      <div className="auth-field">
        <Label htmlFor="delete-confirm">Pro potvrzení napište {CONFIRM}</Label>
        <Input
          id="delete-confirm"
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Button
        type="button"
        variant="destructive"
        disabled={pending || value.trim() !== CONFIRM}
        onClick={onDelete}
      >
        {pending ? "Ruším účet…" : "Nevratně zrušit účet"}
      </Button>
    </div>
  );
}
