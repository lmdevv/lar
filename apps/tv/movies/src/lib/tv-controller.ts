import type {
  PlayerController,
  PlayerSnapshot,
} from "@lar-media/movies-core/player/playback-controller";
import type { VideoPlayer } from "expo-video";

/**
 * The controller over this app's own `expo-video`, which is built for react-native-tvos. The type
 * `movies-core` uses by default comes from another copy, built for the iPhone app's React Native.
 */
export type TvController = PlayerController<VideoPlayer>;

export type TvSnapshot = PlayerSnapshot<VideoPlayer>;
