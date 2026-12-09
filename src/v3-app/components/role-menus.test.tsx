// Role menus (docs/ROLE_MENUS.md): the sidebar shows the role's main menu,
// then More; the phone tabs are the first four main items; search jumps to
// any item the role can open.

import React from "react";
import { describe, it, expect, beforeEach } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { Shell } from "./Shell";
import { MobileShell } from "./MobileShell";
import { CmdK } from "./CmdK";
import { Wrap, installBackend, installRbac } from "../test-utils";
import { NAV, MAIN_MENU, ROLES } from "../lib/nav";
import { RBAC } from "../lib/rbac";

const roleEntry = (id: string) => ROLES.find((r) => r.id === id)!;
const labelOf = (id: string) => NAV.flatMap((g) => g.items).find((i) => i.id === id)!.label;
const sideLabels = (c: HTMLElement) => Array.from(c.querySelectorAll(".app-side .nav-item .nav-label")).map((e) => e.textContent);

beforeEach(() => {
  installBackend();
  try { window.localStorage.removeItem("anvil:v3_nav_more"); } catch (_) { /* no storage */ }
});

describe("sidebar", () => {
  it("shows the main menu, then More, and opens More on click", () => {
    installRbac("sales_engineer");
    const { container, getByRole } = render(
      <Wrap><Shell route="home" role={roleEntry("sales_engineer")} nav={RBAC.filterNav(NAV)}>x</Shell></Wrap>,
    );
    expect(sideLabels(container)).toEqual([...MAIN_MENU.sales_engineer.map(labelOf), "More"]);

    fireEvent.click(getByRole("button", { name: "More" }));
    expect(sideLabels(container)).toContain("Purchase Orders");
    expect(sideLabels(container)).toContain("Less");
  });

  it("opens More when the current page is in it", async () => {
    installRbac("sales_engineer");
    const { container } = render(
      <Wrap><Shell route="spo" role={roleEntry("sales_engineer")} nav={RBAC.filterNav(NAV)}>x</Shell></Wrap>,
    );
    await waitFor(() => expect(sideLabels(container)).toContain("Purchase Orders"));
  });

  it("keeps Tools open for admin", () => {
    installRbac("admin");
    const { container } = render(
      <Wrap><Shell route="home" role={roleEntry("admin")} nav={RBAC.filterNav(NAV)}>x</Shell></Wrap>,
    );
    expect(sideLabels(container)).toContain("PO Formats");
    expect(sideLabels(container)).not.toContain("Invoices");
  });
});

describe("phone tabs", () => {
  const tabLabels = (c: HTMLElement) => Array.from(c.querySelectorAll(".app-mobile-tab-label")).map((e) => e.textContent);

  it("are the first four main items, then More", () => {
    installRbac("finance");
    const { container } = render(<MobileShell route="home" role={roleEntry("finance")} nav={RBAC.filterNav(NAV)} />);
    expect(tabLabels(container)).toEqual(["My Day", "Approve", "Invoices", "Credit Notes", "More"]);
  });

  it("fall back to the fixed four for a role with no main menu", () => {
    const { container } = render(<MobileShell route="home" role={{ id: "other", label: "Other", short: "OTH" }} nav={NAV} />);
    expect(tabLabels(container)).toEqual(["My Day", "Inbox", "Approve", "SOs", "More"]);
  });
});

describe("search", () => {
  it("lists the main menu, and finds an item under More by name", async () => {
    installRbac("sales_engineer");
    const { container, getByPlaceholderText } = render(
      <Wrap><CmdK open nav={RBAC.filterNav(NAV)} onClose={() => {}} onJump={() => {}} /></Wrap>,
    );
    await waitFor(() => expect(container.textContent).toContain("Spares Matrix"));
    expect(container.textContent).not.toContain("Purchase Orders");

    fireEvent.change(getByPlaceholderText(/jump to module/), { target: { value: "purchase" } });
    await waitFor(() => expect(container.textContent).toContain("Purchase Orders"));
  });
});
