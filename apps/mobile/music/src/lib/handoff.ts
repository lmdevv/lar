import { createHandoff } from "@lar-media/mobile-core/handoff";
import type { Handoff } from "@lar-media/mobile-core/handoff";
import type { PlatformSdk } from "@lar-media/sdk/promise";

import type { DetailState } from "./detail-state";
import { preloadAlbum, preloadArtist, preloadPlaylist } from "./details";
import type { AlbumCard, ArtistCard, ArtistId, Playlist } from "@lar-media/music-core/models";

/** What an album's row or card draws, and so what its page can draw before its answer. */
export type AlbumLine = Pick<AlbumCard, "id" | "title" | "artist" | "credits" | "artUrl" | "year">;

/** What a row that opens an artist knows of them: a credit names them without their art. */
export type ArtistLine = Pick<ArtistCard, "id" | "name" | "artUrl" | "portraitUrl" | "coverUrl">;

/** The cards a press hands each kind of page, by the kind's open mark name. */
export interface PressedCards {
  readonly album: AlbumLine;
  readonly artist: ArtistLine;
  /** A playlist's row holds the record `music.playlists.list` answered, which can be stale. */
  readonly playlist: Playlist;
}

/** A kind of page a pressed row opens. */
export type PressedKind = keyof PressedCards;

/**
 * One handoff per kind of page (`@lar-media/mobile-core/handoff`), so an album's id is never looked up
 * on an artist's page or a playlist's.
 */
export type MusicHandoffs = {
  readonly [Kind in PressedKind]: Handoff<PressedCards[Kind]["id"], PressedCards[Kind]>;
};

/** Handoffs that start each page's first queries on `music` as the finger goes down. */
export const createMusicHandoffs = (music: PlatformSdk["music"]): MusicHandoffs => ({
  album: createHandoff((card: AlbumLine) => preloadAlbum(music, card.id)),
  artist: createHandoff((card: ArtistLine) => preloadArtist(music, card.id)),
  playlist: createHandoff((card: Playlist) => preloadPlaylist(music, card.id)),
});

/** What a record's page draws: its answer, a failure, or while it loads, the card a press handed it. */
export type PageContent<Card, Detail> =
  | Exclude<DetailState<Detail>, { readonly kind: "loading" }>
  | { readonly kind: "loading"; readonly card: Card | null };

/**
 * What the page of record `id` draws from the card a press handed it and its own query's state.
 * Identity rule: the card and the answer are each drawn only when they carry `id`, so a page never
 * draws another record's card or a late answer for another. A failure comes from the page's own
 * query, which the SDK keys by `id`, so it ends the page whatever the card says.
 *
 * @param idOf - The record id an answer carries.
 */
export const pageContent = <Id, Card extends { readonly id: Id }, Detail>(
  id: Id,
  card: Card | null,
  state: DetailState<Detail>,
  idOf: (detail: Detail) => Id,
): PageContent<Card, Detail> => {
  if (state.kind === "ready" && idOf(state.detail) === id) return state;

  if (state.kind === "unavailable" || state.kind === "failed") return state;

  return { kind: "loading", card: card !== null && card.id === id ? card : null };
};

/** The card for artist `id` a credit draws, before the artist's page has their art. */
export const creditedArtist = (id: ArtistId, name: string): ArtistLine => ({
  id,
  name,
  artUrl: null,
  portraitUrl: null,
  coverUrl: null,
});
