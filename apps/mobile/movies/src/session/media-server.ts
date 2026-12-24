import type { MediaServer } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";

import { mediaServerOf } from "@lar-media/movies-core/media-server";

import { useServer } from "./connection";

/** The media server's own routes as the signed-in person, under the platform's refusal rule. */
export const useMediaServer = (): MediaServer => mediaServerOf(usePlatform(), useServer().mediaUrl);
