"use client";

import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { cn } from "@/lib/utils";

const Tabs = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Root ref={ref} className={cn("module-tabs min-w-0 max-w-full", className)} {...props} />
));
Tabs.displayName = TabsPrimitive.Root.displayName;

const TabsList = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.List
    ref={ref}
    className={cn(
      "module-tabs__list flex w-full flex-nowrap overflow-x-auto items-center gap-1 border-b border-border pb-0 text-muted-foreground",
      className,
    )}
    {...props}
  />
));
TabsList.displayName = TabsPrimitive.List.displayName;

// `focusVisible` is not yet in TypeScript's DOM lib; browsers without it ignore the option.
const pointerFocus: FocusOptions & { focusVisible?: boolean } = { focusVisible: false };

const TabsTrigger = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, onMouseDown, ...props }, ref) => (
  <TabsPrimitive.Trigger
    ref={ref}
    onMouseDown={(event) => {
      onMouseDown?.(event);
      // Radix focuses the trigger from script on mousedown, which Chrome treats as
      // keyboard focus and paints the :focus-visible ring after a plain click.
      // Focusing first without the ring turns Radix's own focus() into a no-op.
      if (!event.defaultPrevented && !props.disabled && event.button === 0 && !event.ctrlKey) {
        event.currentTarget.focus(pointerFocus);
      }
    }}
    className={cn(
      "module-tabs__trigger inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-3 py-2.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 data-[state=active]:border-foreground data-[state=active]:font-semibold data-[state=active]:text-foreground disabled:pointer-events-none disabled:opacity-50 cursor-pointer -mb-px",
      className,
    )}
    {...props}
  />
));
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn("mt-4 focus-visible:outline-none", className)}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;

export { Tabs, TabsList, TabsTrigger, TabsContent };
