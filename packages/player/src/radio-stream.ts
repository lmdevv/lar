import type { PlatformSdk } from "@lar-media/sdk/promise";
import { Option, Schema } from "effect";

import type { RadioState, RadioStream } from "./playback-controller";
import type { NativeSleep } from "./sleep";

/** The station shown even when the stream has no title or a preview has no library row. */
export interface Station {
  readonly id: string;
  readonly name: string;
  readonly artUrl: string | null;
  readonly stationuuid: string | null;
  readonly preview: boolean;
}

/** A single live output. Closing it must stop playback immediately. */
interface RadioOutput {
  readonly setVolume: (volume: number) => void;
  readonly title: (title: string | null, station?: Station) => void;
  readonly close: () => void;
}

/** Audio and streaming HTTP implementations supplied by the host device. */
export interface RadioDevice {
  readonly prime?: () => void;
  readonly nativeSleep?: NativeSleep;
  readonly fetch: (
    url: string,
    options: { signal: AbortSignal },
  ) => Promise<Pick<Response, "status" | "body">>;
  readonly start: (
    url: string,
    station: Station,
    volume: number,
    report: (status: RadioState["status"], message?: string) => void,
  ) => RadioOutput;
}

const titleEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ title: Schema.NullOr(Schema.String) })),
);

// A media element can fail before the proxy returns the reason on the parallel title request.
const DIAGNOSTIC_WAIT_MS = 1000;

const failure = (status: number): string => {
  switch (status) {
    case 403:
      return "Lar blocked this stream address.";
    case 410:
    case 401:
      return "Station access expired or was revoked.";
    case 415:
      return "This station uses an unsupported or protected format.";
    case 422:
      return "Lar couldn’t read this playlist.";
    case 429:
      return "Too many listeners. Try again later.";
    case 451:
      return "This station isn’t available in your server’s region.";
    case 504:
      return "The station took too long to respond.";
    default:
      return "Can’t reach this station.";
  }
};

const readTitles = async (
  body: ReadableStream<Uint8Array>,
  show: (title: string | null) => void,
) => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";

  const receive = (value: Uint8Array) => {
    const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
    pending = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const event = titleEvent(line.slice(5));

      if (Option.isSome(event)) {
        const title = event.value.title?.trim() ?? "";
        show(title === "" ? null : title);
      }
    }
  };

  return new Promise<void>((resolve, reject) => {
    const next = async (): Promise<void> => {
      const part = await reader.read();

      if (part.done) {
        resolve();

        return;
      }

      receive(part.value);
      void next().catch(reject);
    };

    void next().catch(reject);
  }).finally(() => reader.releaseLock());
};

/** Opens both signed routes with one play ticket. The controller closes them together. */
export const radioStream = (
  radio: Pick<PlatformSdk["music"]["radio"], "play">,
  base: string,
  stationId: RadioState["stationId"],
  station: Station,
  device: RadioDevice,
  update: (title: string | null, error: string | null) => void,
): RadioStream & { readonly refresh: (station: Station) => void } => {
  const abort = new AbortController();
  const { signal } = abort;
  let output: RadioOutput | undefined;
  let volume = 1;
  let details = station;
  let lastTitle: string | null = null;

  const stream: RadioStream = {
    play: (initial, report) => {
      device.prime?.();
      volume = initial;
      update(null, null);

      let failed = false;

      const fail = (message: string) => {
        if (signal.aborted || failed) return;
        failed = true;
        const hadTitle = lastTitle !== null;
        lastTitle = null;
        update(null, message);

        if (hadTitle) output?.title(null, details);
        report("error");
      };

      const show = (title: string | null) => {
        if (signal.aborted) return;
        update(title, null);
        lastTitle = title;
        output?.title(title, details);
      };

      const connect = async () => {
        const ticket = await radio.play({ stationId });

        if (signal.aborted) return;

        const signed = (path: string) =>
          base + path + "?ticket=" + encodeURIComponent(ticket.ticket);

        const headers = device.fetch(signed(ticket.metadataPath), { signal }).catch(() => null);

        const metadata = async () => {
          const response = await headers;

          if (signal.aborted || response === null || response.status === 204) return;

          if (response.status >= 400) {
            fail(failure(response.status));

            return;
          }

          if (response.body !== null) await readTitles(response.body, show);
          show(null);
        };

        let started = false;

        const explain = async (message: string | undefined) => {
          const fallback =
            message ??
            (station.preview
              ? "Preview ended. Save the station to keep listening."
              : "Can’t play this station. Check the stream or try again.");

          if (started) {
            fail(fallback);

            return;
          }

          const timeout = setTimeout(() => fail(fallback), DIAGNOSTIC_WAIT_MS);
          const response = await headers;
          clearTimeout(timeout);
          fail(response !== null && response.status >= 400 ? failure(response.status) : fallback);
        };

        void metadata().catch(() => show(null));
        let ending = false;
        output = device.start(signed(ticket.streamPath), details, volume, (status, message) => {
          if (signal.aborted || ending) return;

          if (status === "error") {
            ending = true;
            void explain(message);
          } else {
            if (status === "playing") started = true;
            report(status);
          }
        });

        if (abort.signal.aborted) output.close();
      };

      void connect().catch(() =>
        fail("Can’t open this station. Check your connection and access."),
      );
    },
    setVolume: (value) => {
      volume = value;
      output?.setVolume(value);
    },
    close: () => {
      abort.abort();
      output?.close();
      output = undefined;
    },
  };

  const refresh = (value: Station) => {
    details = value;
    output?.title(lastTitle, details);
  };

  return device.nativeSleep === undefined
    ? { ...stream, refresh }
    : { ...stream, refresh, nativeSleep: device.nativeSleep };
};
