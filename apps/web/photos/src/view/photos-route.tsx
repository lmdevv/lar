import type { ViewName } from "@lar-media/photos-core/lists";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { sessionHolds } from "@lar-media/ui/lib/session-identity";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { Schema } from "effect";

import { preloadView } from "@/library/lists";
import { AppShell } from "@/shell/app-shell";
import { RouteErrorScreen } from "@/shell/states";

import { TITLES, WaitingPhotos } from "./screen-states";

/** What the address of a photos screen says besides which screen it is. */
interface PhotoSearch {
  readonly photo?: string | undefined;
}

const isText = Schema.is(Schema.String);

/**
 * `?photo=` names the photo open over the screen, so an open photo has an address of its own. A
 * value that is not text, as the router reads `?photo=123`, names none: undefined takes it out, where
 * one left out would stay as the address has it.
 */
export const photoSearch = ({ photo }: { readonly photo?: unknown }): PhotoSearch => ({
  photo: isText(photo) ? photo : undefined,
});

/** What a route's loader is given. */
interface Loading<Params> {
  readonly context: { readonly platform: PlatformSdk };
  readonly params: Params;
}

/**
 * What the route of every screen shares: it loads what lays the screen out, and draws the shell while
 * that is on its way and when it fails.
 *
 * @param title - The screen's name, over it and on its tab; the timeline is the app itself.
 * @param load - Loads what lays it out.
 */
export const screenRoute = <Params,>(
  title: string | undefined,
  load: (platform: PlatformSdk, params: Params) => Promise<void>,
) => ({
  loader: async ({ context: { platform }, params }: Loading<Params>): Promise<void> => {
    // A person's tile on a shared device may see no photos, and asks for none.
    if (!(await sessionHolds(platform, "photos:read"))) return;

    void platform.photos.vault.get.preload();
    await load(platform, params);
  },
  head: () => ({ meta: [{ title: title === undefined ? "Lar Photos" : `${title} · Lar Photos` }] }),
  pendingComponent: () => (
    <AppShell title={title}>
      <WaitingPhotos />
    </AppShell>
  ),
  errorComponent: (props: ErrorComponentProps) => (
    <AppShell title={title}>
      <RouteErrorScreen {...props} />
    </AppShell>
  ),
});

/** What the routes of a person's own photos share. */
export const photosRoute = (view: ViewName) => ({
  ...screenRoute(TITLES[view], async (platform) => {
    const { storage } = platform.photos.vault;

    // The line that says how much room the photos take lies over the timeline and moves nothing when
    // it comes. In the trash it is part of a row.
    if (view === "timeline") void storage.preload();

    await Promise.all([
      preloadView(platform, view),
      view === "trash" ? storage.preload() : undefined,
    ]);
  }),
  validateSearch: photoSearch,
});
