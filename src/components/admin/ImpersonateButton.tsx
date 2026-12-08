"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const DEFAULT_REASON = "Podpora na žádost uživatele";

export function ImpersonateButton({ userId, email }: { userId: string; email: string }) {
  const [pending, setPending] = useState(false);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(DEFAULT_REASON);

  async function start(event: React.FormEvent) {
    event.preventDefault();
    setOpen(false);
    setPending(true);
    const res = await fetch("/api/admin/impersonate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, reason }),
    });
    if (res.ok) {
      window.location.href = "/";
      return;
    }
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    toast.error(data.error ?? data.message ?? "Impersonaci se nepodařilo zahájit.");
    setPending(false);
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() => {
          setReason(DEFAULT_REASON);
          setOpen(true);
        }}
      >
        {pending ? "Přepínám…" : "Přihlásit se jako"}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <form onSubmit={start} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Přihlásit se jako {email}?</DialogTitle>
              <DialogDescription>Důvod se zapíše do auditu.</DialogDescription>
            </DialogHeader>
            <div className="grid gap-2">
              <Label htmlFor={`impersonate-reason-${userId}`}>Důvod</Label>
              <Input
                id={`impersonate-reason-${userId}`}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                autoFocus
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Zrušit
              </Button>
              <Button type="submit">Přihlásit se</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
