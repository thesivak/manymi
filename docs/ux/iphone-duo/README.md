## PR review corrections

The fixture runner now creates its missing parent, replaces stale fixture routes, ignores generated routes in Git, and cleans up on SIGHUP. `viewport-fit=cover` is exported only by the authenticated app layout. Responsive tables are opt-in: sales documents, purchase documents, bank transactions, and the contacts list; settings, component-rendered sequence rows, admin, catalog, imports and detail tables retain native layout.

Fine-pointer desktop widths above 1100px restore the inline 320px search, native control sizes and single-line row actions. Browser rechecks at 1280×800 and 1440×900 measured 320px search, no page overflow and approximately 65px sales rows. Small buttons are 34px. At 382×580, 669×867 and 951×585, search remains sticky and touch controls retain 44px targets, with no page overflow. The tab indicator is inset against the divider. Quotes use “Platnost do” in their sort options and cell labels. A simulated rejected save at 382px scrolled and focused the visible error alert (local fixture blocks writes).

Updated screenshots: [desktop 1280](./sales-1280x800.png), [desktop 1440](./sales-1440x900.png), [mobile error focus](./editor-error-382x580.png), plus refreshed 382/669/951 sales captures. Refreshed sales captures show the top of the page. Other images below are original verification evidence.

# Fluid signed-in workspace verification

The shell and shared lists use available CSS space, with no user-agent checks, posture APIs, screen-width checks, or reload on resize. The existing ink/paper palette, typefaces, sharp table frames, and understated navigation remain in use.

## Layout decisions

| Available space | Behavior |
| --- | --- |
| ≤560px | Sales document cards with number, customer, amount, status, due/issue dates, selection, and quick actions. Other shared tables become labeled two-column rows. |
| 561–1100px | Sales rows use an explicit customer column, separate amount/status area, dates, and an action row. Other shared tables use labeled three-column rows. Long party names use at most two lines; descriptions use a single line with ellipsis. |
| ≤640px | 56px header with account and a navigation disclosure. All main sections and settings remain available. Invoice creation sits in the thumb area; invoice editor save/issue controls occupy a solid bottom action bar. |
| 641–1180px | Compact 104px, two-row desktop/tablet navigation. Context metadata truncates, and the date is omitted to preserve space. |
| >1180px | Single-row desktop header; native desktop tables above 1100px. |
| Height ≤450px, width ≤1100px | Header scrolls away, company context is omitted, and search alone remains sticky. This preserves working space at 594×368. |

Search sticks under the opaque header. Section tabs, status filters, and detail workflow actions scroll horizontally with snap points. Sorting and select-all remain accessible when desktop table headings are visually hidden. Inputs are at least 16px; primary controls, row actions, checkboxes, menu links, and account controls have at least 44px targets. Safe-area padding, `viewport-fit=cover`, `100dvh`, and the short menu's `100svh` limit account for iOS chrome.

Export/secondary document actions use native disclosures. The existing single-column editor continues through 1100px; its A4 preview follows the form and does not stick over the form. Finance's bank-entry grid now uses two columns at tablet widths, three at larger widths, and six only when there is room.

The responsive cards intentionally supersede DESIGN.md's original minimum-width scrolling table behavior for shared document lists. Tables without headings and explicit `responsive={false}` retain a contained horizontal scroll area.

## Reproduce locally

Use Node 22 (the CI runtime), install with `pnpm install --frozen-lockfile`, then run:

```sh
pnpm dev:ux
```

Open `http://localhost:3100/site/ux-preview?typ=proforma&view=sales`. Available views: `sales`, `detail`, `form`, `purchases`, `finance`, `contacts`. Purchase/contact forms open from their normal buttons.

The fixture runner creates temporary development-only routes and removes them on exit. It clears database/auth configuration in the child process, blocks client API writes, and serves a local sample PDF without a database. The sample PDF is fixed, including in the editor fixture. Fixtures use real application components and artificial company/customer data. Because the fixture URL lives outside the signed-in route tree, shell active-link highlighting and contextual invoice-button variants follow the preview URL. No authentication or database-backed workflows were exercised.

## Browser verification

T3 Code's Chromium preview was resized to all five supplied Safari CSS viewports:

| Viewport | Sales | Detail | Invoice editor | Purchases | Finance | Contacts | Purchase form | Contact form |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 382×580 | Pass | Pass | Pass | Pass | Pass | Pass | Pass | Pass |
| 594×368 | Pass | Pass | Pass | Pass | Pass | Pass | Pass | Pass |
| 385×571 | Pass | Pass | Pass | Pass | Pass | Pass | Pass | Pass |
| 669×867 | Pass | Pass | Pass | Pass | Pass | Pass | Pass | Pass |
| 951×585 | Pass | Pass | Pass | Pass | Pass | Pass | Pass | Pass |

For all 40 checks, document scroll width equaled viewport width. All measured form controls used 16px text. See [viewport-checks.json](./viewport-checks.json). Additional sales checks at 1024×768 and 1280×800 had no page overflow; desktop table layout resumed at 1280px.

Interaction checks passed: menu focus moves to its first item; Escape closes it and restores trigger focus; every mobile navigation link measures 44px high. Searching for “Ateliér” retained its query and one matching row through 382→669→951→385px without navigation/reload. Mobile select-all selected all five fixture rows without overflow. Ascending amount sorting moved Z-2026-002 to the first row. Bulk actions remain reachable and wrap on narrow screens. No payment, reminder, or other write action was executed.

These are CSS viewport checks in Chromium, not physical-device Safari validation. Native Safari safe-area, software-keyboard, and browser-chrome behavior still need a device check. The supplied viewport reference is [WebKit Features for Safari 27.1](https://webkit.org/blog/18486/webkit-features-for-safari-27-1/).

## Screenshots

Screenshots use synthetic fixtures. Next.js's development indicator was hidden for the final captures. Sales screenshots are scrolled to show the sticky search and actual rows; short landscape intentionally shows the header scrolled away.

| View | Narrow | Unfolded |
| --- | --- | --- |
| Sales / zálohy | [382×580](./sales-382x580.png), [385×571](./sales-385x571.png), [594×368](./sales-594x368.png) | [669×867](./sales-669x867.png), [951×585](./sales-951x585.png) |
| Detail | [382×580](./detail-382x580.png) | [669×867](./detail-669x867.png) |
| Invoice form | [382×580](./form-382x580.png) | [669×867](./form-669x867.png) |
| Purchases | [382×580](./purchases-382x580.png) | [669×867](./purchases-669x867.png) |
| Finance | [382×580](./finance-382x580.png) | [669×867](./finance-669x867.png) |
| Contacts | [382×580](./contacts-382x580.png) | [669×867](./contacts-669x867.png) |
| Mobile navigation | [382×580](./navigation-382x580.png) | — |

## Automated checks

Node 22.23.5: `pnpm lint`, `pnpm typecheck`, and `pnpm test` passed. Tests: 212 passed, 3 skipped. The three existing PostgreSQL integration tests skip when DATABASE_URL is absent; the existing Better Auth startup warning reports that absent configuration. No database was configured or contacted. Four added table tests cover card labels, nested heading text, intact full-width/empty rows, links/semantics, and native component-row behavior by default.

No production deployment, database change, or merge was performed.
