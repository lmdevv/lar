import { HtmlAudioEngine } from "./html-audio-engine";
import { MseEngine } from "./mse-engine";
import type { EngineFactory } from "./playback-controller";

/** Browser audio with the gapless engine where supported. */
export const browserEngines = (): EngineFactory => ({
  mse: MseEngine.detectSupport(),
  create: (kind) => (kind === "mse" ? new MseEngine() : new HtmlAudioEngine()),
});
