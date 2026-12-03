import type { StarlightRouteData } from "@astrojs/starlight/route-data";

type Sidebar = StarlightRouteData["sidebar"];

/** A page of the site, as the search list names it. */
export interface PageLink {
  readonly label: string;
  readonly href: string;
  /** The sidebar group the page sits in; undefined for a page at the top level. */
  readonly group: string | undefined;
}

const pagesUnder = (entries: Sidebar, group: string | undefined): ReadonlyArray<PageLink> =>
  entries.flatMap((entry) =>
    entry.type === "link"
      ? [{ label: entry.label, href: entry.href, group }]
      : pagesUnder(entry.entries, entry.label),
  );

/** Every page in the sidebar, in its order, each with the nearest group that holds it. */
export const pagesOf = (sidebar: Sidebar): ReadonlyArray<PageLink> =>
  pagesUnder(sidebar, undefined);
