import { createHandoff } from "@lar-media/mobile-core/handoff";
import type { Handoff } from "@lar-media/mobile-core/handoff";

import type { TitleCard, TitleId } from "@lar-media/movies-core/catalog";

/**
 * What a press on a title hands that title's page (`@lar-media/mobile-core/handoff`): the row's card,
 * and `movies.titles.get` started as the finger goes down. The page's answer is the SDK's query
 * for the page's own id, which never answers with another id's result.
 */
export type TitleHandoff = Handoff<TitleId, TitleCard>;

/** The title page's query, `movies.titles.get`, as far as a handoff starts it. */
export interface TitleQuery {
  readonly preload: (args: { readonly titleId: TitleId }) => Promise<void>;
}

/** A handoff that preloads `titles` for each pressed title. */
export const createTitleHandoff = (titles: TitleQuery): TitleHandoff =>
  createHandoff<TitleId, TitleCard>((card) => void titles.preload({ titleId: card.id }));
