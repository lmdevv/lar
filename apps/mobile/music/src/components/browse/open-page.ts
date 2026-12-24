import { router } from "expo-router";
import type { Href } from "expo-router";

import type { AlbumCard, ArtistCard } from "@lar-media/music-core/models";
import { pressedOpen } from "@/lib/app-events";
import type { PressedCards, PressedKind } from "@/lib/handoff";

/** A press that opens a screen, whose touch times the open (`@/lib/app-events`). */
export type Press = { readonly nativeEvent: unknown };

/** The page of each kind a press opens, as a link to it. */
type Pages = { readonly [Kind in PressedKind]: (id: PressedCards[Kind]["id"]) => Href };

const PAGES: Pages = {
  album: (id) => ({ pathname: "/album/[id]", params: { id } }),
  artist: (id) => ({ pathname: "/artist/[id]", params: { id } }),
  playlist: (id) => ({ pathname: "/playlist/[id]", params: { id } }),
};

/**
 * Opens the page of `kind` for record `id` in the current tab's stack. With the `press` that asked
 * for it, times the open from its touch until the page's content is in view; a menu, which has no
 * touch, times nothing. It navigates as the row's preview does, so a second press while that page
 * is already on top opens no second copy of it.
 */
export const openPage = <Kind extends PressedKind>(
  kind: Kind,
  id: PressedCards[Kind]["id"],
  press?: Press,
): void => {
  if (press !== undefined) pressedOpen(kind, id, press);
  router.navigate(pageHref(kind, id));
};

/** Opens an album in the current tab's stack; see `openPage`. */
export const openAlbum = (album: Pick<AlbumCard, "id">, press?: Press): void =>
  openPage("album", album.id, press);

/** Opens an artist in the current tab's stack; see `openPage`. */
export const openArtist = (artist: Pick<ArtistCard, "id">, press?: Press): void =>
  openPage("artist", artist.id, press);

/** The link to the page of `kind` for record `id`, as a row's preview opens it. */
export const pageHref = <Kind extends PressedKind>(
  kind: Kind,
  id: PressedCards[Kind]["id"],
): Href => PAGES[kind](id);
