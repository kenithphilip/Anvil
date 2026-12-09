# Role menus: a short main menu for each role

Status: ACCEPTED 2026-12-09. The owner accepted the defaults for D-1 to D-5 (section 7). Nothing is built.

## 1. The problem

People who use SAP, Tally or Salesforce judge a new tool quickly. A long menu tells them "this is one more ERP to learn".

Today the left menu has 56 items in 10 groups. Every new item is shown by default (`nav-settings.ts`: the per-role list is opt-out). The sidebar shows each role every item it can open (`rbac.ts` MATRIX, through `RBAC.filterNav` in `app.tsx`):

| Role | Items in its sidebar |
|---|---|
| Admin | 55 |
| Sales manager | 53 |
| Viewer | 51 |
| Sales engineer | 49 |
| Finance | 47 |
| Procurement | 38 |
| Operator | 23 |

These counts assume that the Admin > Navigation hide list is empty.

Three more facts:
- The menu holds tools for the people who set Anvil up, next to daily work: Eval Suites, Profile Studio, Template Marketplace, Anomaly Compute, Agents and Master Data Graph.
- Search (Cmd+K) jumps to only 10 of the 56 items (`CmdK.tsx` NAV_JUMPS).
- Demand Story has no MATRIX row, so no role sees it today, and its route sends every role back to My Day. Section 5 joins it into Inventory Planning. Until then, it needs a MATRIX row (a separate one-line fix).

## 2. The rule

1. Each role gets a **main menu** of at most 10 items, in the order of its daily work. The main menu shows at the top, with no group labels.
2. Every other item that the role can open goes under **More**, grouped as today. More is closed by default.
3. Search finds every item that the role can open.
4. **Access does not change.** The `rbac.ts` MATRIX and the Admin > Navigation hide list still decide what a role can open. The main menu decides only where an item shows. If a role cannot open a main-menu item, the item does not show.

## 3. The main menus

All items below are ones that the role can open today.

| Role | Main menu, in order |
|---|---|
| Sales engineer | My Day, Inbox, Quotes, Sales Orders, Opportunities, Leads, Customers, Spares Matrix, Shipments, Ask Anvil |
| Sales manager | My Day, Approvals, Sales Dashboard, Opportunities, Quotes, Sales Orders, Customers, Cost & Margin, Spares Matrix, Ask Anvil |
| Procurement | My Day, Purchase Orders, Supplier RFQ, Inventory Planning, Planned POs, Stock Exceptions, Suppliers, Item Master, Shipments, Freight Bidding |
| Finance | My Day, Approvals, Invoices, Credit Notes, e-Invoice, e-Way Bills, Tally Sync, Cost & Margin, Customers |
| Operator | My Day, Sales Orders, Internal SOs, Shipments, Delays, e-Way Bills, Service Visits, AMC Schedule, CAR Reports |
| Viewer | My Day, Ask Anvil, Sales Dashboard, Quotes, Sales Orders, Customers, Shipments, Spares Matrix |
| Design engineer | My Day, Spares Matrix, Item Master, Import BOM, Customers, Quotes, Sales Orders, Ask Anvil |
| Design manager | My Day, Spares Matrix, Item Master, Import BOM, Approvals, Quotes, Sales Orders, Customers, Ask Anvil |
| Customer support | My Day, Customers, Spares Matrix, Sales Orders, Shipments, Service Visits, AMC Schedule, CAR Reports, Ask Anvil |
| Admin | My Day, Approvals, Sales Orders, Quotes, Customers, Item Master, Audit, Security, Admin Center |

"Sales Dashboard" and "Purchase Orders" are new names (section 4).

### 3.1 A Tools group for setup items

These items move to a new group, **Tools**, at the bottom of More:

- Eval Suites
- Profile Studio
- Template Marketplace
- Anomaly Compute
- Agents
- Master Data Graph
- Duplicates
- Customer Duplicates

For an admin, Tools opens by default under the main menu. For other roles, Tools stays inside More. No access changes.

### 3.2 Phone

The phone tab bar (`MobileShell.tsx`) shows the first four main-menu items, then More.

## 4. New names (label only)

The route ids do not change, so links and bookmarks keep working.

| Today | Proposed | Why |
|---|---|---|
| Source POs | Purchase Orders | These are orders to suppliers (statuses Sent to supplier, Awaiting ack, Received). SAP and Tally both call them purchase orders. |
| Sales Ops Cockpit | Sales Dashboard | A plain name for the manager's pipeline view. |
| Internal SOs | No-charge Orders (D-3) | The screen holds FOC supply, warranty replacement, product trial, expected PO and internal transfer. In SAP, "internal order" means a cost object, which misleads SAP users. |
| Anomaly Compute | Order Checks | The screen opens on the findings of the checks on each order, with the rules in a second tab. |
| Profile Studio | PO Formats | It edits the stored format of each customer's PO. |
| Eval Suites | Extraction Tests | It runs test cases against the PO reader. |
| Template Marketplace | Format Library | It is a library of PO formats. |

## 5. Later: join items that do the same job (screen work)

Each join is one PR. Each one removes menu items without removing any function.

| Join | Into | Items removed |
|---|---|---|
| Opportunities + Pipeline Kanban | Opportunities, with List and Kanban views | 1 |
| Inbox + Email Triage + Extraction Review | Inbox, with tabs Documents, Email and Needs review. Communications stays as the outgoing side. | 2 |
| Inventory Planning + Planned POs + Stock Exceptions + Allocations + Demand Story | Inventory Planning, with one tab for each | 4 |
| Shipments + Delays | Shipments, with a Delays tab | 1 |
| Duplicates + Customer Duplicates | Duplicates, with a type filter | 1 |

After these five joins, the menu has 47 items instead of 56. The main menus in section 3 then use the joined names.

## 6. How to build phase 1 (one PR)

1. `src/v3-app/lib/nav.ts`: add `MAIN_MENU: Record<Role, string[]>` with the lists in section 3, and add the Tools group. Apply the new labels from section 4.
2. `src/v3-app/components/Shell.tsx`: show the main items first. Then show More, closed by default, with every other item the role can open, grouped. Remember whether More is open.
3. `src/v3-app/components/CmdK.tsx`: build the "Jump to" list from the role's visible menu, not from the 10 fixed entries.
4. `src/v3-app/components/MobileShell.tsx`: use the first four main-menu items as tabs.
5. Tests:
   - For each role, every main item is an item that the role can open.
   - Each main menu has at most 10 items, and no item shows twice.
   - The sidebar shows the main items, then More.
   - Search finds an item that is only under More.

No API change and no migration. The main menu is fixed in code in phase 1. If admins must change it, phase 1b stores a `main` list per role next to the hide list in `nav_settings`.

**Order with open PR #628.** That PR adds a pilot nav preset for Mode B, which hides items through the same hide list. The two features work together: a hidden item leaves both the main menu and More. Both PRs change `nav-settings.ts` and the Navigation admin, so build phase 1 after #628 merges.

## 7. Decisions (accepted 2026-12-09)

| Id | Question | Decision |
|---|---|---|
| D-1 | Is the Operator role the plant and service person, or the order clerk? #628 uses it for the Mode B clerk. | Plant and service person, as in section 3. The #628 preset can still cut it down to the clerk's two items. |
| D-2 | Do Leads stay a separate item from Opportunities? | Yes. Salesforce users expect both. |
| D-3 | What is the new name for Internal SOs? | No-charge Orders |
| D-4 | Can admins change the main menus in phase 1, or only in phase 1b? | Code defaults in phase 1. |
| D-5 | Who uses the Viewer role? | Managers who read only. The main menu in section 3 is for them. |
