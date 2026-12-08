import * as React from "react";
import { cn } from "@/lib/utils";

function headerText(node: React.ReactNode): string {
  return React.Children.toArray(node).map((child) => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    if (React.isValidElement<{ children?: React.ReactNode }>(child)) {
      return headerText(child.props.children);
    }
    return "";
  }).join("").trim();
}

interface TableProps extends React.HTMLAttributes<HTMLTableElement> {
  /** Keep dense matrices (for example invoice line items) in their own scroll area. */
  responsive?: boolean;
}

const Table = React.forwardRef<HTMLTableElement, TableProps>(
  ({ className, children, responsive = false, ...props }, ref) => {
    const sections = React.Children.toArray(children);
    const header = sections.find((child) => React.isValidElement(child) && child.type === TableHeader);
    const labels: string[] = [];
    if (React.isValidElement<{ children?: React.ReactNode }>(header)) {
      React.Children.forEach(header.props.children, (row) => {
        if (!React.isValidElement<{ children?: React.ReactNode }>(row)) return;
        React.Children.forEach(row.props.children, (cell) => {
          if (React.isValidElement<{ children?: React.ReactNode }>(cell)) labels.push(headerText(cell.props.children).replace(/[↑↓]/g, "").trim());
        });
      });
    }
    const cards = responsive && labels.length > 0;
    const content = cards ? sections.map((section) => {
      if (!React.isValidElement<{ children?: React.ReactNode }>(section) || section.type !== TableBody) return section;
      return React.cloneElement(section, {}, React.Children.map(section.props.children, (row) => {
        if (!React.isValidElement<{ children?: React.ReactNode }>(row)) return row;
        return React.cloneElement(row, {}, React.Children.map(row.props.children, (cell, index) => {
          if (!React.isValidElement<React.TdHTMLAttributes<HTMLTableCellElement>>(cell)) return cell;
          return React.cloneElement(cell, {
            "data-label": labels[index] || undefined,
            "data-column": index,
          } as React.TdHTMLAttributes<HTMLTableCellElement>);
        }));
      }));
    }) : children;
    return (
      <div className="table-scroll relative w-full min-w-0 overflow-x-auto border border-foreground bg-card">
        <table ref={ref} role="table" className={cn("app-table w-full caption-bottom text-sm", cards && "responsive-table", className)} {...props}>
          {content}
        </table>
      </div>
    );
  },
);
Table.displayName = "Table";

const TableHeader = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <thead role="rowgroup" ref={ref} className={cn("border-b-[1.5px] border-foreground bg-card", className)} {...props} />
));
TableHeader.displayName = "TableHeader";

const TableBody = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tbody role="rowgroup" ref={ref} className={cn("[&_tr:last-child]:border-0", className)} {...props} />
));
TableBody.displayName = "TableBody";

const TableFooter = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tfoot
    ref={ref}
    className={cn("border-t border-border bg-muted/50 font-medium [&>tr]:last:border-b-0", className)}
    {...props}
  />
));
TableFooter.displayName = "TableFooter";

const TableRow = React.forwardRef<HTMLTableRowElement, React.HTMLAttributes<HTMLTableRowElement>>(
  ({ className, ...props }, ref) => (
    <tr
      ref={ref}
      role="row"
      className={cn(
        "border-b border-border transition-colors hover:bg-muted/40 data-[state=selected]:bg-muted",
        className,
      )}
      {...props}
    />
  ),
);
TableRow.displayName = "TableRow";

const TableHead = React.forwardRef<
  HTMLTableCellElement,
  React.ThHTMLAttributes<HTMLTableCellElement>
>(({ className, ...props }, ref) => (
  <th
    scope="col"
    role="columnheader"
    ref={ref}
    className={cn(
      "h-10 whitespace-nowrap px-4 text-left align-middle text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground [&:has([role=checkbox])]:pr-0",
      className,
    )}
    {...props}
  />
));
TableHead.displayName = "TableHead";

const TableCell = React.forwardRef<
  HTMLTableCellElement,
  React.TdHTMLAttributes<HTMLTableCellElement>
>(({ className, ...props }, ref) => (
  <td
    role="cell"
    ref={ref}
    className={cn("px-4 py-3.5 align-middle [&:has([role=checkbox])]:pr-0", className)}
    {...props}
  />
));
TableCell.displayName = "TableCell";

const TableCaption = React.forwardRef<
  HTMLTableCaptionElement,
  React.HTMLAttributes<HTMLTableCaptionElement>
>(({ className, ...props }, ref) => (
  <caption ref={ref} className={cn("mt-4 text-sm text-muted-foreground", className)} {...props} />
));
TableCaption.displayName = "TableCaption";

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
};
