import { describe, it, expect } from "vitest";
import { NAV, ROLES, MAIN_MENU, crumbFor, splitNav } from "./nav";
import { RBAC, setRole, type Role } from "./rbac";

describe("NAV", () => {
  it("has the canonical 10 sidebar groups", () => {
    // Bet 7 (May 2026) added a Sustainability group between Finance
    // and Data for BRSR Core value-chain reporting. Role menus
    // (docs/ROLE_MENUS.md) replaced Quality with Tools, at the end.
    expect(NAV.map((g) => g.label)).toEqual([
      "Workflows", "Sales", "Procurement", "Service",
      "Finance", "Sustainability",
      "Data", "Comms & Security", "Admin", "Tools",
    ]);
  });
  it("exposes 52 unique nav ids", () => {
    // 38 base + 2 from Bet 7 (brsr-supplier, brsr-buyer-dashboard)
    // + 1 from Bet 6 (treds) + 1 from Bet 2 (marketplace under Quality)
    // + 1 Quotes (Workflows) + 3 finance orphans now surfaced
    // (eway-bills, credit-notes, recurring-invoices)
    // + 3 other orphans (customer-duplicates, pipeline-kanban, voice)
    // + 1 Wave 4.1 extraction-review (under Quality)
    // + 1 P4 logistics freight-bidding (under Procurement)
    // + 1 sales-ops cockpit (under Sales)
    // + 1 GenAI copilot "Ask Anvil" (under Workflows)
    // + 1 moat Bet 1 demand-story (under Procurement).
    const ids = NAV.flatMap((g) => g.items.map((i) => i.id));
    expect(ids.length).toBe(56);
    expect(new Set(ids).size).toBe(56);
  });
  it("each item has id + label + icon", () => {
    for (const group of NAV) {
      for (const item of group.items) {
        expect(item.id).toBeTruthy();
        expect(item.label).toBeTruthy();
        expect(item.icon).toBeTruthy();
      }
    }
  });
});

describe("ROLES", () => {
  it("ships the canonical role display tuples", () => {
    // ids match the canonical RBAC role identifiers used by both the
    // frontend matrix and the backend requirePermission sets. The old
    // short tuples ("engineer", "manager", "approver") let two roles
    // collapse onto the same "SAL" badge in the header pill.
    expect(ROLES.map((r) => r.id)).toEqual([
      "sales_engineer", "sales_manager", "procurement", "finance", "admin", "operator", "viewer",
      "design_engineer", "design_manager", "customer_support",
    ]);
    for (const r of ROLES) expect(r.short.length).toBeLessThanOrEqual(3);
    // Short labels must be unique so the user can tell roles apart.
    const shorts = ROLES.map((r) => r.short);
    expect(new Set(shorts).size).toBe(shorts.length);
  });
});

describe("crumbFor", () => {
  it("returns Anvil + group + item label for known nav id", () => {
    expect(crumbFor("home")).toEqual(["Anvil", "Workflows", "My Day"]);
    expect(crumbFor("amc")).toEqual(["Anvil", "Service", "AMC Schedule"]);
    expect(crumbFor("admin")).toEqual(["Anvil", "Admin", "Admin Center"]);
  });
  it("falls back to ['Anvil'] for unknown id", () => {
    expect(crumbFor("nope")).toEqual(["Anvil"]);
  });
});

describe("MAIN_MENU (docs/ROLE_MENUS.md)", () => {
  const navIds = new Set(NAV.flatMap((g) => g.items.map((i) => i.id)));

  it("gives every role at most 10 known items, none twice", () => {
    for (const r of ROLES) {
      const ids = MAIN_MENU[r.id];
      expect(ids, r.id).toBeTruthy();
      expect(ids.length, r.id).toBeLessThanOrEqual(10);
      expect(new Set(ids).size, r.id).toBe(ids.length);
      for (const id of ids) expect(navIds.has(id), r.id + " " + id).toBe(true);
    }
  });

  it("lists only items the role can open", () => {
    for (const r of ROLES) {
      setRole(r.id as Role);
      for (const id of MAIN_MENU[r.id]) expect(RBAC.canRead(id), r.id + " " + id).toBe(true);
    }
    setRole("admin");
  });
});

describe("splitNav", () => {
  const ids = (items: Array<{ id: string }>) => items.map((i) => i.id);

  it("puts the main items first, in MAIN_MENU order, and the rest under More", () => {
    const { main, pinned, more } = splitNav(NAV, "finance");
    expect(ids(main)).toEqual(MAIN_MENU.finance);
    expect(pinned).toEqual([]);
    const moreIds = more.flatMap((g) => ids(g.items));
    for (const id of MAIN_MENU.finance) expect(moreIds).not.toContain(id);
    expect(moreIds.length + main.length).toBe(NAV.flatMap((g) => g.items).length);
  });

  it("skips a main item the role cannot see, such as one the hide list removed", () => {
    const nav = NAV.map((g) => ({ ...g, items: g.items.filter((i) => i.id !== "invoices") }));
    expect(ids(splitNav(nav, "finance").main)).not.toContain("invoices");
  });

  it("keeps Tools open for admin only", () => {
    expect(splitNav(NAV, "admin").pinned.map((g) => g.label)).toEqual(["Tools"]);
    expect(splitNav(NAV, "sales_engineer").more.map((g) => g.label)).toContain("Tools");
  });

  it("gives a role with no main menu every group, as before", () => {
    const { main, more } = splitNav(NAV, "no_such_role");
    expect(main).toEqual([]);
    expect(more.map((g) => g.label)).toEqual(NAV.map((g) => g.label));
  });
});
