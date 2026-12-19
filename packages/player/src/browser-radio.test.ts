import { afterEach, expect, it, vi } from "vitest";
import { browserRadio } from "./browser-radio";

const station = { name: "Studio", id: "one", stationuuid: null, artUrl: null, preview: false };

class Element extends EventTarget {
  src = "";
  volume = 1;
  ended = false;
  error: { readonly code: number } | null = null;
  readonly actions: string[] = [];

  async play() {
    this.actions.push("play " + this.src);
  }

  pause() {
    this.actions.push("pause");
    this.dispatchEvent(new Event("pause"));
  }

  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }

  load() {
    this.actions.push("load");
  }
}

const browser = () => {
  const elements: Element[] = [];

  class Audio extends Element {
    constructor() {
      super();
      elements.push(this);
    }
  }

  const session = { metadata: null, playbackState: "none" };
  vi.stubGlobal("navigator", { mediaSession: session });
  vi.stubGlobal(
    "MediaMetadata",
    class {
      readonly title: string;
      readonly artist: string;

      constructor(data: MediaMetadataInit) {
        this.title = data.title ?? "";
        this.artist = data.artist ?? "";
      }
    },
  );
  vi.stubGlobal("MediaError", { MEDIA_ERR_SRC_NOT_SUPPORTED: 4 });
  vi.stubGlobal("Audio", Audio);

  return { elements, session, device: browserRadio() };
};

afterEach(() => vi.unstubAllGlobals());

it("primes inside the tap and releases audio, title and listeners together", () => {
  const { elements, session, device } = browser();
  const statuses: string[] = [];
  device.prime?.();
  const [audio] = elements;

  if (!audio) throw new Error("No audio in the gesture");
  expect(audio.actions).toEqual(["play ", "pause"]);
  const output = device.start("/live", station, 0.5, (status) => statuses.push(status));
  expect(elements).toHaveLength(1);
  expect(audio.actions.at(-1)).toBe("play /live");
  expect(audio.volume).toBe(0.5);
  expect(session.metadata).toMatchObject({ title: "Studio" });
  audio.dispatchEvent(new Event("waiting"));
  audio.dispatchEvent(new Event("playing"));
  expect(session.playbackState).toBe("playing");
  output.title("Night Lights");
  expect(session.metadata).toMatchObject({ title: "Night Lights", artist: "Studio" });
  output.title(null, { ...station, name: "Renamed" });
  expect(session.metadata).toMatchObject({ title: "Renamed" });
  output.setVolume(0.25);
  expect(audio.volume).toBe(0.25);
  output.close();
  expect(audio.src).toBe("");
  expect(audio.actions.at(-1)).toBe("load");
  expect(session.metadata).toBeNull();
  audio.dispatchEvent(new Event("error"));
  expect(statuses).toEqual(["buffering", "playing"]);
});

it("explains unsupported station formats when a browser cannot play HLS", () => {
  const { elements, device } = browser();
  const report = vi.fn();
  const output = device.start("/live", station, 1, report);
  const [audio] = elements;

  if (!audio) throw new Error("No live player");
  audio.error = { code: 4 };
  audio.dispatchEvent(new Event("error"));
  expect(report).toHaveBeenCalledWith(
    "error",
    "This browser can’t play the station’s stream format.",
  );
  output.close();
});
