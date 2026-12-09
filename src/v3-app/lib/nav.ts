// Sidebar nav tree + role list. ESM port of the constants that lived at
// the top of src/v3/shell.jsx. The icon references resolve at module load,
// so this file imports from icons.jsx and is not tree-shakable past the
// icons that ship in NAV.

import { ReactNode } from "react";
import { Icon } from "./icons";

export interface NavBadge { v: string; k?: string; }
export interface NavItem { id: string; label: string; icon: ReactNode; badge?: NavBadge; }
export interface NavGroup { label: string; items: NavItem[]; }
export interface RoleEntry { id: string; label: string; short: string; }

export const NAV: NavGroup[] = [
  {
    label: "Workflows",
    items: [
      // Badges are populated live from telemetry. See lib/telemetry.ts.
      { id: "home",      label: "My Day",        icon: Icon.bolt },
      { id: "ask",       label: "Ask Anvil",     icon: Icon.brain },
      { id: "intake",    label: "Inbox",         icon: Icon.inbox },
      { id: "extraction-review", label: "Extraction Review", icon: Icon.inbox },
      { id: "quotes",    label: "Quotes",        icon: Icon.doc },
      { id: "so",        label: "Sales Orders",  icon: Icon.layers },
      { id: "internal",  label: "No-charge Orders", icon: Icon.cycle },
      { id: "approvals", label: "Approvals",     icon: Icon.shieldCheck },
    ],
  },
  {
    label: "Sales",
    items: [
      { id: "leads",            label: "Leads",          icon: Icon.flame },
      { id: "opps",             label: "Opportunities",  icon: Icon.signal },
      { id: "sales-ops",        label: "Sales Dashboard", icon: Icon.graph },
      { id: "pipeline-kanban",  label: "Pipeline Kanban",icon: Icon.diff },
      { id: "projects",         label: "Projects",       icon: Icon.briefcase },
      { id: "shipments",        label: "Shipments",      icon: Icon.truck },
    ],
  },
  {
    label: "Procurement",
    items: [
      { id: "spo",                  label: "Purchase Orders",    icon: Icon.pkg },
      { id: "supplier-rfq",         label: "Supplier RFQ",       icon: Icon.send },
      { id: "spares",               label: "Spares Matrix",      icon: Icon.layers },
      { id: "items-import",         label: "Import BOM",         icon: Icon.upload },
      { id: "delays",               label: "Delays",             icon: Icon.alert },
      // Inventory-planning module (Phase 3). Dashboard surfaces
      // 12-week shortage timeline + KPIs; the other inventory
      // screens hang off it. The route ids match the rbac MATRIX
      // rows landed in Phase 2.
      { id: "inventory-planning",   label: "Inventory Planning", icon: Icon.cycle },
      { id: "inventory-plans",      label: "Planned POs",        icon: Icon.cal },
      { id: "demand-story",         label: "Demand Story",       icon: Icon.bolt },
      { id: "inventory-exceptions", label: "Stock Exceptions",   icon: Icon.alert },
      { id: "inventory-allocations",label: "Allocations",        icon: Icon.lock },
      { id: "inventory-suppliers",  label: "Suppliers",          icon: Icon.briefcase },
      { id: "logistics",            label: "Freight Bidding",    icon: Icon.truck },
    ],
  },
  {
    label: "Service",
    items: [
      { id: "svc-visits",label: "Service Visits",icon: Icon.wrench },
      { id: "amc",       label: "AMC Schedule",  icon: Icon.cal },
      { id: "car",       label: "CAR Reports",   icon: Icon.flag },
    ],
  },
  {
    label: "Finance",
    items: [
      { id: "tally",              label: "Tally Sync",        icon: Icon.ledger },
      { id: "einvoice",           label: "e-Invoice",         icon: Icon.doc },
      { id: "eway-bills",         label: "e-Way Bills",       icon: Icon.truck },
      { id: "invoices",           label: "Invoices",          icon: Icon.doc },
      { id: "credit-notes",       label: "Credit Notes",      icon: Icon.doc },
      { id: "recurring-invoices", label: "Recurring Invoices",icon: Icon.cycle },
      { id: "cost",               label: "Cost & Margin",     icon: Icon.cash },
      // Bet 6: TReDS receivables loop (sandbox).
      { id: "treds",              label: "TReDS",             icon: Icon.cash },
    ],
  },
  // Bet 7: BRSR value-chain reporting (SEBI BRSR Core).
  {
    label: "Sustainability",
    items: [
      { id: "brsr-supplier",        label: "BRSR Disclosure",   icon: Icon.flag },
      { id: "brsr-buyer-dashboard", label: "BRSR Value Chain",  icon: Icon.graph },
    ],
  },
  {
    label: "Data",
    items: [
      { id: "customers",           label: "Customers",         icon: Icon.users },
      { id: "items",               label: "Item Master",       icon: Icon.tag },
      { id: "forecasts",           label: "Forecasts",         icon: Icon.signal },
    ],
  },
  {
    label: "Comms & Security",
    items: [
      { id: "comms",     label: "Communications",icon: Icon.send },
      { id: "email",     label: "Email Triage",  icon: Icon.inbox },
      { id: "voice",     label: "Voice",         icon: Icon.send },
      { id: "security",  label: "Security",      icon: Icon.shield },
    ],
  },
  {
    label: "Admin",
    items: [
      { id: "audit",     label: "Audit",         icon: Icon.history },
      { id: "admin",     label: "Admin Center",  icon: Icon.settings },
    ],
  },
  // Setup tools (docs/ROLE_MENUS.md section 3.1). Access is unchanged; for
  // every role but admin this group sits under More.
  {
    label: "Tools",
    items: [
      { id: "evals",       label: "Extraction Tests",  icon: Icon.brain },
      { id: "studio",      label: "PO Formats",        icon: Icon.diff },
      // Bet 2: format-template marketplace (consumer-side surface).
      { id: "marketplace", label: "Format Library",    icon: Icon.layers },
      { id: "anomaly",     label: "Order Checks",      icon: Icon.alert },
      { id: "agents",      label: "Agents",            icon: Icon.bolt },
      { id: "graph",       label: "Master Data Graph", icon: Icon.graph },
      { id: "duplicates",  label: "Duplicates",        icon: Icon.layers },
      { id: "customer-duplicates", label: "Customer Duplicates", icon: Icon.users },
    ],
  },
];

// Each role's main menu (docs/ROLE_MENUS.md section 3): at most 10 items, in
// the order of its daily work. The sidebar shows these first and puts every
// other item the role can open under More. Placement only: RBAC and the
// Admin > Navigation hide list still decide what a role can open.
export const MAIN_MENU: Record<string, string[]> = {
  sales_engineer:   ["home", "intake", "quotes", "so", "opps", "leads", "customers", "spares", "shipments", "ask"],
  sales_manager:    ["home", "approvals", "sales-ops", "opps", "quotes", "so", "customers", "cost", "spares", "ask"],
  procurement:      ["home", "spo", "supplier-rfq", "inventory-planning", "inventory-plans", "inventory-exceptions", "inventory-suppliers", "items", "shipments", "logistics"],
  finance:          ["home", "approvals", "invoices", "credit-notes", "einvoice", "eway-bills", "tally", "cost", "customers"],
  operator:         ["home", "so", "internal", "shipments", "delays", "eway-bills", "svc-visits", "amc", "car"],
  viewer:           ["home", "ask", "sales-ops", "quotes", "so", "customers", "shipments", "spares"],
  design_engineer:  ["home", "spares", "items", "items-import", "customers", "quotes", "so", "ask"],
  design_manager:   ["home", "spares", "items", "items-import", "approvals", "quotes", "so", "customers", "ask"],
  customer_support: ["home", "customers", "spares", "so", "shipments", "svc-visits", "amc", "car", "ask"],
  admin:            ["home", "approvals", "so", "quotes", "customers", "items", "audit", "security", "admin"],
};

// Splits a role's visible nav (already filtered by RBAC and the hide list)
// into its main items, in MAIN_MENU order, groups that stay open (Tools for
// admin), and the rest, still grouped, for More. A role with no main menu
// gets an empty `main`, and the caller shows the groups as before.
export const splitNav = (nav: NavGroup[], role: string): { main: NavItem[]; pinned: NavGroup[]; more: NavGroup[] } => {
  const byId = new Map(nav.flatMap((g) => g.items).map((i) => [i.id, i] as const));
  const main = (MAIN_MENU[role] || []).map((id) => byId.get(id)).filter((i): i is NavItem => !!i);
  const inMain = new Set(main.map((i) => i.id));
  const rest = nav.map((g) => ({ ...g, items: g.items.filter((i) => !inMain.has(i.id)) })).filter((g) => g.items.length > 0);
  const isPinned = (g: NavGroup) => role === "admin" && g.label === "Tools";
  return { main, pinned: rest.filter(isPinned), more: rest.filter((g) => !isPinned(g)) };
};

// Display tuples for each canonical RBAC role. The id MUST match the
// id stored by RBAC.setRole / read by RBAC.role(); the previous file
// used loose short ids ("engineer", "manager") which never matched the
// canonical ones ("sales_engineer", "sales_manager"), so the lookup
// in app.tsx fell back to `slice(0,3).toUpperCase()` for both sales_*
// roles, producing two "SAL" pills that the user could not tell apart.
export const ROLES: RoleEntry[] = [
  { id: "sales_engineer", label: "Sales Engineer", short: "ENG" },
  { id: "sales_manager",  label: "Sales Manager",  short: "MGR" },
  { id: "procurement",    label: "Procurement",    short: "PRO" },
  { id: "finance",        label: "Finance",        short: "FIN" },
  { id: "admin",          label: "Admin",          short: "ADM" },
  { id: "operator",       label: "Operator",       short: "OPS" },
  { id: "viewer",         label: "Viewer",         short: "VWR" },
  // Design team — uploads gun/spare data + drawings alongside sales.
  { id: "design_engineer", label: "Design Engineer", short: "DEN" },
  { id: "design_manager",  label: "Design Manager",  short: "DMG" },
  // Customer support — views + shares spare matrices with customers.
  { id: "customer_support", label: "Customer Support", short: "SUP" },
];

// Build a breadcrumb from a nav id by walking NAV.
export const crumbFor = (navId: string, navTree: NavGroup[] = NAV): string[] => {
  const group = navTree.find((g) => g.items.some((i) => i.id === navId));
  const item = group?.items.find((i) => i.id === navId);
  return group && item ? ["Anvil", group.label, item.label] : ["Anvil"];
};
