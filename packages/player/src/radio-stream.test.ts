import { Brand } from "effect";
import { expect, it, vi } from "vitest";

import type { RadioState } from "./playback-controller";
import { radioStream, type RadioDevice } from "./radio-stream";

const stationId = Brand.nominal<RadioState["stationId"]>()("studio");

const station = { id: stationId, name: "Studio", artUrl: null, stationuuid: null, preview: false };

const base = "https://lar.example";

const ticket = {
  stationId,
  ticket: "one+two",
  expiresAt: 100,
  streamPath: "/audio",
  metadataPath: "/title",
};

const listener = (response: Response, play = async () => ticket) => {
  const states: string[] = [];
  const titles: Array<string | null> = [];
  const failures: string[] = [];
  const urls: string[] = [];
  const closed: string[] = [];
  const gains: number[] = [];

  const device: RadioDevice = {
    fetch: async (url, { signal }) => {
      urls.push(url);
      signal.addEventListener("abort", () => closed.push("metadata"));

      return response;
    },
    start: (url, _station, volume, report) => {
      urls.push(url);
      gains.push(volume);
      report("playing");

      return {
        title: (title) => titles.push(title),
        setVolume: (value) => gains.push(value),
        close: () => closed.push("audio"),
      };
    },
  };

  const stream = radioStream({ play }, base, stationId, station, device, (_title, message) => {
    if (message !== null) failures.push(message);
  });

  stream.play(1, (state) => states.push(state));

  return { stream, states, titles, failures, urls, closed, gains };
};

it("opens only the signed paths, handles split UTF-8 events and clears a missing title", async () => {
  const bytes = new TextEncoder().encode(
    ': connected\n\ndata: {"title":"Café"}\n\ndata: broken\n\ndata: {"title":null}\n\n',
  );

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    },
  });

  const run = listener(new Response(body));
  run.stream.setVolume(0.25);
  await vi.waitFor(() => expect(run.titles).toEqual(["Café", null]));
  expect(run.urls.toSorted()).toEqual([
    base + "/audio?ticket=one%2Btwo",
    base + "/title?ticket=one%2Btwo",
  ]);
  expect(run.gains).toEqual([0.25]);
  run.stream.close();
  expect(run.closed.toSorted()).toEqual(["audio", "metadata"]);
});

it("does not start a station after leaving during ticket issuance", async () => {
  const pending = Promise.withResolvers<typeof ticket>();
  const run = listener(new Response(null), () => pending.promise);
  run.stream.close();
  pending.resolve(ticket);
  await pending.promise;
  expect(run.urls).toEqual([]);
  expect(run.states).toEqual([]);
});

it("reports geographic restrictions without exposing the ticket", async () => {
  const run = listener(new Response(null, { status: 451 }));
  await vi.waitFor(() => expect(run.states.at(-1)).toBe("error"));
  expect(run.failures).toEqual(["This station isn’t available in your server’s region."]);
  run.stream.close();
});

it("plays a live stream with no title feed", async () => {
  const run = listener(new Response(null, { status: 204 }));
  await vi.waitFor(() => expect(run.states).toEqual(["playing"]));
  expect(run.failures).toEqual([]);
  expect(run.titles).toEqual([]);
  run.stream.close();
});

it("shows the proxy's regional restriction when the audio player fails first", async () => {
  const headers = Promise.withResolvers<Response>();
  const messages: string[] = [];
  const states: string[] = [];

  const device: RadioDevice = {
    fetch: () => headers.promise,
    start: (_url, _station, _volume, report) => {
      report("error");
      report("paused");

      return { title: () => {}, setVolume: () => {}, close: () => {} };
    },
  };

  const stream = radioStream(
    { play: async () => ticket },
    base,
    stationId,
    station,
    device,
    (_, message) => {
      if (message !== null) messages.push(message);
    },
  );

  stream.play(1, (state) => states.push(state));
  await Promise.resolve();
  headers.resolve(new Response(null, { status: 451 }));
  await vi.waitFor(() => expect(states).toEqual(["error"]));
  expect(messages).toEqual(["This station isn’t available in your server’s region."]);
  stream.close();
});

it("clears a live track title before failing when playback breaks mid-stream", async () => {
  let reportAudio: ((status: RadioState["status"], message?: string) => void) | undefined;
  const titles: Array<string | null> = [];
  const states: string[] = [];
  let closed = false;

  const device: RadioDevice = {
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"title":"Night Lights"}\n\n'));
          },
        }),
      ),
    start: (_url, _station, _volume, report) => {
      reportAudio = report;
      report("playing");

      return {
        title: (title) => {
          if (!closed) titles.push(title);
        },
        setVolume: () => {},
        close: () => {
          closed = true;
        },
      };
    },
  };

  const stream = radioStream(
    { play: async () => ticket },
    base,
    stationId,
    station,
    device,
    () => {},
  );

  stream.play(1, (state) => {
    states.push(state);

    if (state === "error") stream.close();
  });

  await vi.waitFor(() => expect(titles).toEqual(["Night Lights"]));
  reportAudio?.("error");
  expect(states.at(-1)).toBe("error");
  expect(titles).toEqual(["Night Lights", null]);
});
