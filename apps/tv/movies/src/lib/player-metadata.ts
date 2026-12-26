import type { Episode } from "@lar-media/movies-core/catalog";
import { episodeLine } from "@lar-media/movies-core/player/next-episode";
import type { VideoMetadata } from "expo-video";

/** What is playing, as far as its name goes. */
export interface NamedPlay {
  readonly titleName: string;
  readonly episode: Pick<Episode, "seasonNumber" | "episodeNumber" | "name"> | null;
  /** The name of a trailer or another extra, which plays instead of the title itself. */
  readonly extraTitle: string | undefined;
}

/** The name the system player shows, with an episode on the line beside its show. */
export const playerMetadata = ({ titleName, episode, extraTitle }: NamedPlay): VideoMetadata =>
  episode === null
    ? { title: extraTitle ?? titleName }
    : { title: titleName, artist: episodeLine(episode) };
