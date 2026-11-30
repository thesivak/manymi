"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth-client";

export interface UserMenuUser {
  name: string;
  email: string;
  image: string | null;
  /** Provozovatel: vidí správu waitlistu. */
  isAdmin?: boolean;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

export function UserMenu({ user }: { user: UserMenuUser }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="user-menu" ref={ref}>
      <button
        type="button"
        className="user-menu__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Účet ${user.email}`}
        onClick={() => setOpen((v) => !v)}
      >
        {user.image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={user.image} alt="" referrerPolicy="no-referrer" />
        ) : (
          <span>{initials(user.name)}</span>
        )}
      </button>
      {open && (
        <div className="user-menu__panel" role="menu">
          <div className="user-menu__id">
            <strong>{user.name}</strong>
            <span>{user.email}</span>
          </div>
          <Link href="/ucet" role="menuitem" onClick={() => setOpen(false)}>
            Účet a data
          </Link>
          {user.isAdmin && (
            <Link href="/nastaveni/waitlist" role="menuitem" onClick={() => setOpen(false)}>
              Waitlist
            </Link>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={async () => {
              await authClient.signOut();
              router.replace("/sign-in");
              router.refresh();
            }}
          >
            Odhlásit se
          </button>
        </div>
      )}
    </div>
  );
}
