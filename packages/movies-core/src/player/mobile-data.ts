import type { MobileData } from "../preferences";

/** The network as the player needs to know it; `unknown` when the system can't tell. */
export type Connection = "cellular" | "other" | "unknown";

/** What the player does on the current connection. */
export type MobileDataStep = "play" | "ask" | "wifiOnly" | "resume" | "checking";

/** The step on a changed connection, retaining a block while the network is unknown. */
export const mobileDataStep = (
  preference: MobileData,
  connection: Connection,
  previous: MobileDataStep = "checking",
): MobileDataStep => {
  if (preference === "allowStreaming") return "play";

  if (connection === "unknown") return previous === "checking" ? "play" : previous;

  if (connection === "other") {
    return previous === "wifiOnly" || previous === "resume" ? "resume" : "play";
  }

  return preference === "askFirst" ? "ask" : "wifiOnly";
};

/** The quality Ask First's data-saving choice plays at on mobile data. */
export const DATA_SAVER_QUALITY = "480p" as const;
