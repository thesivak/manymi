"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";

export function GoogleButton({ callbackURL, label }: { callbackURL: string; label: string }) {
  const [pending, setPending] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      className="w-full"
      disabled={pending}
      onClick={async () => {
        setPending(true);
        await authClient.signIn.social({ provider: "google", callbackURL });
        setPending(false);
      }}
    >
      {label}
    </Button>
  );
}

export function OrDivider() {
  return (
    <div className="auth-divider" role="separator">
      <span>nebo</span>
    </div>
  );
}
