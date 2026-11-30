"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { PrefetchKind } from "next/dist/client/components/router-reducer/router-reducer-types";
import type { ComponentProps } from "react";

type IntentLinkProps = Omit<ComponentProps<typeof Link>, "href" | "prefetch"> & { href: string };

/**
 * Odkaz, který stránku plně přednačte až při záměru (najetí myší, fokus, dotyk), ne hned
 * při zobrazení. Hlavní navigace jich má osm: přednačítání všech při každém načtení stránky
 * pouštělo desítky dotazů do databáze na pozadí a zdržovalo to, na co uživatel opravdu klikl.
 * Náskok mezi najetím a kliknutím (~100–300 ms) stačí, aby přechod působil okamžitě.
 */
export function IntentLink({ href, onMouseEnter, onFocus, onTouchStart, ...props }: IntentLinkProps) {
  const router = useRouter();
  const prefetch = () => router.prefetch(href, { kind: PrefetchKind.FULL });
  return (
    <Link
      href={href}
      prefetch={false}
      onMouseEnter={(e) => {
        onMouseEnter?.(e);
        prefetch();
      }}
      onFocus={(e) => {
        onFocus?.(e);
        prefetch();
      }}
      onTouchStart={(e) => {
        onTouchStart?.(e);
        prefetch();
      }}
      {...props}
    />
  );
}
