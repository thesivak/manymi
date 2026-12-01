import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";

function render(responsive = true) {
  return renderToStaticMarkup(h(Table, { responsive },
    h(TableHeader, null, h(TableRow, null,
      h(TableHead, null, "Odběratel"),
      h(TableHead, null, h("button", null, "Částka ", h("span", null, "↓"))),
    )),
    h(TableBody, null, [
      h(TableRow, { key: "document" },
        h(TableCell, null, h("a", { href: "/faktury/1" }, "Studio")),
        h(TableCell, null, "68 512 Kč"),
      ),
      h(TableRow, { key: "empty" }, h(TableCell, { colSpan: 2 }, "Žádné další doklady")),
    ]),
  ));
}

describe("responsive table", () => {
  it("associates card cells with their column labels, including nested sortable headings", () => {
    const html = render();
    expect(html).toContain('data-label="Odběratel" data-column="0"');
    expect(html).toContain('data-label="Částka" data-column="1"');
    expect(html).toContain('href="/faktury/1"');
    expect(html).toContain('role="table"');
    expect(html).toContain('scope="col"');
  });

  it("keeps full-width and empty rows intact", () => {
    expect(render()).toContain('colSpan="2"');
    expect(render()).toContain("Žádné další doklady");
  });

  it("allows dense matrices to retain their native layout", () => {
    const html = render(false);
    expect(html).not.toContain("responsive-table");
    expect(html).not.toContain("data-label");
    expect(html).toContain("68 512 Kč");
  });
});

it("keeps component rows native by default, including settings sequence inputs", () => {
  function SequenceRow() {
    return h(TableRow, null, h(TableCell, null, h("input", { "aria-label": "Prefix" })));
  }
  const html = renderToStaticMarkup(h(Table, null,
    h(TableHeader, null, h(TableRow, null, h(TableHead, null, "Prefix"))),
    h(TableBody, null, h(SequenceRow)),
  ));
  expect(html).not.toContain("responsive-table");
  expect(html).toContain('aria-label="Prefix"');
});
