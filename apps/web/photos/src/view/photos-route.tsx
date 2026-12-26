import type { PlatformSdk } from "@lar-media/sdk/promise";
import { sessionHolds } from "@lar-media/ui/lib/session-identity";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { Schema } from "effect";

import { preloadView } from "@/library/lists";
import type { ViewName } from "@/library/lists";
import { AppShell } from "@/shell/app-shell";
import { RouteErrorScreen } from "@/shell/states";

import { TITLES, WaitingPhotos, tabTitle } from "./screen-states";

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
const photoSearch = ({ photo }: { readonly photo?: unknown }): PhotoSearch => ({
  photo: isText(photo) ? photo : undefined,
});

/** What the routes of every photos screen share. */
export const photosRoute = (view: ViewName) => ({
  validateSearch: photoSearch,
  loader: async ({
    context: { platform },
  }: {
    readonly context: { readonly platform: PlatformSdk };
  }): Promise<void> => {
    // A person's tile on a shared device may see no photos, and asks for none.
    if (!(await sessionHolds(platform, "photos:read"))) return;

    void platform.photos.vault.get.preload();
    await preloadView(platform, view);
  },
  head: () => ({ meta: [{ title: tabTitle(view) }] }),
  pendingComponent: () => (
    <AppShell title={TITLES[view]}>
      <WaitingPhotos />
    </AppShell>
  ),
  errorComponent: (props: ErrorComponentProps) => (
    <AppShell title={TITLES[view]}>
      <RouteErrorScreen {...props} />
    </AppShell>
  ),
});
