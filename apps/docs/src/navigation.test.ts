import { describe, expect, it } from "vitest";

import { pagesOf } from "./navigation";

const link = (label: string, href: string, isCurrent = false) =>
  ({ type: "link", label, href, isCurrent, badge: undefined, attrs: {} }) as const;

const group = (label: string, entries: ReadonlyArray<ReturnType<typeof link>>) => ({
  type: "group" as const,
  label,
  entries: [...entries],
  collapsed: false,
  badge: undefined,
});

const sidebar = [
  link("Quick start", "/quick-start/"),
  group("Installation", [
    link("Docker Compose", "/install/docker-compose/"),
    link("NixOS", "/install/nixos/", true),
  ]),
  group("Empty", []),
];

describe("pagesOf", () => {
  it("lists every page in order with the group that holds it", () => {
    expect(pagesOf(sidebar)).toEqual([
      { label: "Quick start", href: "/quick-start/", group: undefined },
      { label: "Docker Compose", href: "/install/docker-compose/", group: "Installation" },
      { label: "NixOS", href: "/install/nixos/", group: "Installation" },
    ]);
  });
});
