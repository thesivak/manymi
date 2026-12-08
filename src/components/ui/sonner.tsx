"use client";

import { Toaster as Sonner, type ToasterProps } from "sonner";

/** App-wide toast host. Call `toast("…")` / `toast.error("…")` from `sonner` anywhere. */
function Toaster(props: ToasterProps) {
  return (
    <Sonner
      position="bottom-left"
      offset={24}
      mobileOffset={{ bottom: "calc(76px + env(safe-area-inset-bottom, 0px))" }}
      toastOptions={{
        classNames: {
          toast:
            "!rounded-[3px] !border !border-foreground !bg-primary !text-primary-foreground !font-sans !text-sm !shadow-[0_12px_32px_-16px_rgba(11,18,32,0.6)]",
          description: "!text-primary-foreground/75",
          actionButton: "!bg-primary-foreground !text-primary !rounded-[2px] !font-semibold",
          cancelButton: "!bg-transparent !text-primary-foreground/75",
          error: "!bg-destructive !border-destructive !text-destructive-foreground",
        },
      }}
      {...props}
    />
  );
}

export { Toaster };
