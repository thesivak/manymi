"use client";

import Link from "next/link";
import { IntentLink } from "@/components/IntentLink";
import { usePathname, useRouter } from "next/navigation";
import { Building2, Menu, Plus } from "lucide-react";
import { useState, useTransition } from "react";
import { BrandMark, BrandWord } from "@/components/Brand";
import { LegalFooter } from "@/components/LegalFooter";
import { UserMenu, type UserMenuUser } from "@/components/auth/UserMenu";
import { Button } from "@/components/ui/button";
import { companyLogoUrl } from "@/lib/company-logo";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

interface CompanySummary {
  id: string;
  name: string;
  ico: string;
  dic: string;
  vatPayer: boolean;
  vatPeriod: string;
  logoUpdatedAt?: string | null;
}

interface AppShellProps {
  activeCompany: CompanySummary;
  companies: CompanySummary[];
  todayLabel: string;
  user: UserMenuUser;
  children: React.ReactNode;
}

const NAV_ITEMS = [
  { href: "/", label: "Přehled" },
  { href: "/faktury", label: "Prodej" },
  { href: "/nakup", label: "Nákup" },
  { href: "/cenik", label: "Ceník" },
  { href: "/finance", label: "Finance" },
  { href: "/kontakty", label: "Kontakty" },
];

export function AppShell({
  activeCompany,
  companies,
  todayLabel,
  user,
  children,
}: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);

  const [switching, setSwitching] = useState(false);
  const [, startTransition] = useTransition();

  const isActive = (href: string) => {
    if (href === "/") return pathname === "/";
    return pathname === href || pathname.startsWith(`${href}/`);
  };

  async function handleSwitchCompany(companyId: string) {
    if (companyId === activeCompany.id) return;
    setSwitching(true);
    try {
      await fetch("/api/companies/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId }),
      });
      startTransition(() => {
        if (pathname.startsWith("/faktury/") && pathname !== "/faktury/nova") {
          router.push("/faktury");
        }
        router.refresh();
      });
    } finally {
      setSwitching(false);
    }
  }

  const vatLabel = !activeCompany.vatPayer
    ? "neplátce DPH"
    : activeCompany.vatPeriod === "quarterly"
      ? "čtvrtletní plátce DPH"
      : "měsíční plátce DPH";

  const activeLogoUrl = companyLogoUrl(activeCompany);

  const isOnboardingDashboard = pathname === "/" && !activeCompany.ico.trim();
  const isNewInvoicePage = pathname === "/faktury/nova";
  // The header "Nová faktura" is always a secondary shortcut; each page owns its one primary action.
  // On phones the floating thumb action stays primary only where the page has none of its own.
  const hasOwnPrimaryCta =
    pathname === "/" ||
    pathname === "/faktury" ||
    pathname === "/nakup" ||
    pathname === "/cenik" ||
    pathname === "/finance" ||
    pathname === "/kontakty" ||
    pathname === "/nastaveni" ||
    (pathname.startsWith("/faktury/") && pathname !== "/faktury");

  return (
    <div className="app-shell">
      <header className="app-header sticky top-0 z-40 border-b border-border bg-card no-print">
        <div className="container appbar__in flex min-h-16 items-center justify-between gap-6">
          <Link
            href="/"
            className="inline-flex items-center gap-2.5 text-foreground no-underline shrink-0"
            aria-label="Manymi — Přehled"
          >
            <BrandMark />
            <BrandWord />
          </Link>

          <nav className="mainnav" aria-label="Hlavní navigace">
            {NAV_ITEMS.map((item) => (
              <IntentLink
                key={item.href}
                href={item.href}
                aria-current={isActive(item.href) ? "page" : undefined}
              >
                {item.label}
              </IntentLink>
            ))}
          </nav>

          <div className="app-header__actions flex items-center gap-3 shrink-0">
            <IntentLink
              href="/nastaveni"
              className={cn(
                "app-settings text-sm font-medium no-underline transition-colors",
                isActive("/nastaveni")
                  ? "text-foreground font-semibold"
                  : "text-muted-foreground hover:text-foreground",
              )}
              aria-current={isActive("/nastaveni") ? "page" : undefined}
            >
              Nastavení
            </IntentLink>
            {!isNewInvoicePage && !isOnboardingDashboard && (
              <Button
                asChild
                variant="outline"
                size="sm"
                className="app-invoice-action h-11 px-3.5"
              >
                <IntentLink href="/faktury/nova" aria-label="Nová faktura">
                  <Plus className="size-3.5" />
                  <span className="hidden sm:inline">Nová faktura</span>
                </IntentLink>
              </Button>
            )}
            <UserMenu user={user} />
            <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
              <SheetTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="app-menu-toggle"
                  aria-label="Otevřít navigaci"
                >
                  <Menu />
                </Button>
              </SheetTrigger>
              <SheetContent side="right" aria-describedby={undefined}>
                <SheetHeader>
                  <SheetTitle>Navigace</SheetTitle>
                </SheetHeader>
                <nav id="mobile-navigation" className="flex flex-col" aria-label="Mobilní navigace">
                  {[...NAV_ITEMS, { href: "/nastaveni", label: "Nastavení" }].map((item) => (
                    <IntentLink
                      key={item.href}
                      href={item.href}
                      aria-current={isActive(item.href) ? "page" : undefined}
                      className="flex min-h-11 items-center border-b border-border px-3 text-[15px] text-foreground no-underline transition-colors hover:bg-accent aria-[current=page]:border-foreground aria-[current=page]:font-bold"
                      onClick={() => setMenuOpen(false)}
                    >
                      {item.label}
                    </IntentLink>
                  ))}
                </nav>
              </SheetContent>
            </Sheet>
          </div>
        </div>
      </header>

      <div className="app-context border-b border-border bg-background no-print">
        <div className="container flex min-h-11 flex-wrap items-center justify-between gap-3 py-2 text-[13.5px]">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 text-foreground">
              {activeLogoUrl ? (
                // eslint-disable-next-line @next/next/no-img-element -- soukromý obrázek z API, ne statický asset
                <img src={activeLogoUrl} alt="" className="company-logo-mark" />
              ) : (
                <Building2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
              )}
              {companies.length > 1 ? (
                <Select
                  value={activeCompany.id}
                  disabled={switching}
                  onValueChange={(v) => handleSwitchCompany(v)}
                >
                  <SelectTrigger
                    aria-label="Aktivní firma"
                    className="h-8 w-auto max-w-full gap-1.5 px-2 py-0 text-[13.5px] font-semibold"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="start">
                    {companies.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name}
                        {c.ico ? ` (${c.ico})` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <strong className="font-semibold">{activeCompany.name}</strong>
              )}
            </span>
            <span className="text-muted-foreground num">
              {[
                activeCompany.ico ? `IČO ${activeCompany.ico}` : "Firma zatím bez IČO",
                activeCompany.vatPayer && activeCompany.dic
                  ? `DIČ ${activeCompany.dic}`
                  : null,
                activeCompany.ico ? vatLabel : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            <IntentLink
              href="/nastaveni?tab=companies"
              className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              <Plus className="size-3" />
              Přidat firmu
            </IntentLink>
          </div>
          <span className="hidden text-muted-foreground sm:inline">{todayLabel}</span>
        </div>
      </div>

      <main key={activeCompany.id}>{children}</main>

      <LegalFooter />
      {!isNewInvoicePage && !isOnboardingDashboard && (
        <Button asChild variant={hasOwnPrimaryCta ? "outline" : "default"} className="app-thumb-action no-print">
          <IntentLink href="/faktury/nova"><Plus />Nová faktura</IntentLink>
        </Button>
      )}
    </div>
  );
}
