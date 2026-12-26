/** Normalized remote button events handled by TV screens. */
export type TvRemoteEvent = "playPause" | "select" | "menu" | "left" | "right" | "up" | "down";

/** Maps a raw `react-native-tvos` `HWEvent.eventType` string to a `TvRemoteEvent`, or null. */
export const parseTvEventType = (eventType: string | undefined): TvRemoteEvent | null => {
  if (eventType === undefined) return null;

  switch (eventType) {
    case "playPause":
    case "select":
    case "menu":
    case "left":
    case "right":
    case "up":
    case "down":
      return eventType;
    default:
      return null;
  }
};
