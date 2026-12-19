import { createPlatform } from "@lar-media/sdk/promise";
import { PlatformClientProvider } from "@lar-media/sdk/react";
import { act, useLayoutEffect, useSyncExternalStore } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, onTestFinished, vi } from "vitest";

import { RadioProvider, RadioTransport, useBroadcast, useRadioLibrary } from "./radio";
import { entry, queueOf, setup } from "./testing/controller-harness";

const station = {
  stationuuid: "6a91e783-42a7-4097-8ddd-fe5c11dc857a",
  name: "Aurora FM",
  country: "United States",
  countryCode: "US",
  language: "English",
  codec: "MP3",
  bitrate: 128,
  tags: ["ambient"],
  isHls: false,
  homepageUrl: null,
  faviconUrl: null,
};

const mount = async (reply: (request: Request) => Promise<Response>) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", (url: string, options: RequestInit) =>
    url.startsWith("https://media.example/")
      ? reply(new Request(url, options))
      : Response.json({ status: "success", value: null }),
  );

  const platform = createPlatform({
    url: "https://platform.example",
    signInUrl: "https://signin.example",
    connection: "http",
  });

  const run = setup({
    jumpRevisions: [2],
    radio: () => ({ play: (_, report) => report("playing"), setVolume: () => {}, close: () => {} }),
  });

  const { controller } = run;
  controller.sync(queueOf([entry("a", "1"), entry("b", "2")], "1", { revision: 1 }));
  await controller.togglePlay();
  let search: ReturnType<typeof useRadioLibrary>;
  let player: ReturnType<typeof useRadioLibrary>;
  let live: ReturnType<typeof useBroadcast>;

  function Controls() {
    const page = useRadioLibrary();
    const bar = useRadioLibrary();
    const shown = useBroadcast();
    useLayoutEffect(() => {
      search = page;
      player = bar;
      live = shown;
    });

    return null;
  }

  function Player() {
    const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

    return (
      <RadioTransport
        value={{
          radio: state.radio,
          status: state.radio?.status ?? state.engineStatus,
          onListenerAction: (fn) => controller.onListenerAction(fn),
          tuneRadio: (id, paused) => controller.tuneRadio(id, paused),
          returnToQueue: () => controller.returnToQueue(),
          togglePlay: () => controller.togglePlay(),
        }}
      >
        <Controls />
      </RadioTransport>
    );
  }

  let app: ReactTestRenderer;
  onTestFinished(async () => {
    act(() => app.unmount());
    run.stop();
    await platform.dispose();
    vi.unstubAllGlobals();
  });
  await act(async () => {
    app = create(
      <PlatformClientProvider platform={platform}>
        <RadioProvider
          base="https://media.example"
          device={{
            fetch: async () => new Response(null, { status: 204 }),
            start: () => {
              throw new Error("Playback belongs to the test controller");
            },
          }}
        >
          <Player />
        </RadioProvider>
      </PlatformClientProvider>,
    );
  });

  return { controller, search: () => search, player: () => player, live: () => live };
};

it.each(["success", "failure"])("keeps only the newest search after a late %s", async (outcome) => {
  const old = Promise.withResolvers<Response>();

  const client = await mount(async (request) => {
    const body = await request.text();

    if (body === JSON.stringify({ query: "old" })) return old.promise;

    if (body === JSON.stringify({ genre: "ambient" })) return Response.json([station]);

    return new Response(null, { status: 500 });
  });

  const { search } = client.search();
  let before: Promise<boolean>;
  await act(async () => {
    before = search("old");
  });
  expect(client.search().searching).toBe(true);
  expect(client.player().busy).toBe(false);
  await act(async () => {
    await search("", " ambient ");
  });
  expect(client.search().search).toBe(search);
  expect(client.search().results).toEqual([station]);
  await act(async () => {
    old.resolve(outcome === "success" ? Response.json([]) : new Response(null, { status: 500 }));
    await before;
  });
  expect(client.search().searchError).toBeNull();
  expect(client.search().results).toEqual([station]);
  await act(async () => {
    await search("down");
  });
  expect(client.search().searchError).toContain("Radio Browser");
  expect(client.search().results).toBeNull();
  expect(client.search().error).toBeNull();
});

it("a delayed preview cannot replace a newly selected song", async () => {
  const pending = Promise.withResolvers<Response>();
  const client = await mount(() => pending.promise);
  let preview: Promise<boolean>;
  await act(async () => {
    preview = client.search().preview(station);
  });
  await act(async () => {
    await client.controller.jump("2");
  });
  await act(async () => {
    pending.resolve(Response.json({ stationId: "preview" }));
    expect(await preview).toBe(true);
  });
  expect(client.controller.getSnapshot()).toMatchObject({
    current: "2",
    radio: null,
    engineStatus: "playing",
  });
});

it("shares a pending save between the player and search, preserving a paused preview", async () => {
  const saving = Promise.withResolvers<Response>();
  const saves: string[] = [];

  const client = await mount(async (request) => {
    if (request.url.endsWith("/preview")) return Response.json({ stationId: "preview" });
    saves.push(await request.text());

    return saving.promise;
  });

  await act(async () => {
    expect(await client.search().preview(station)).toBe(true);
  });
  expect(client.live()?.station.preview).toBe(true);
  expect(client.live()?.canPause).toBe(true);
  let saved: Promise<boolean>;
  await act(async () => {
    saved = client.player().savePreview();
  });
  expect(client.search().busy).toBe(true);
  await act(async () => {
    expect(await client.search().save(station)).toBe(false);
    await client.controller.togglePlay();
  });
  await act(async () => {
    saving.resolve(Response.json({ stationId: "saved" }));
    expect(await saved).toBe(true);
  });
  await act(async () => {
    expect(await client.search().save(station)).toBe(false);
  });
  expect(saves).toEqual([JSON.stringify({ stationuuid: station.stationuuid })]);
  expect(client.live()).toMatchObject({
    status: "paused",
    canPause: false,
    station: { id: "saved", preview: false },
  });
  expect(client.search().busy).toBe(false);
});

it("keeps a failed save local to its caller and leaves the preview available for retry", async () => {
  let attempt = 0;

  const client = await mount(async (request) => {
    if (request.url.endsWith("/preview")) return Response.json({ stationId: "preview" });
    attempt += 1;

    return attempt === 1
      ? new Response(null, { status: 403 })
      : Response.json({ stationId: "saved" });
  });

  await act(async () => {
    expect(await client.search().preview(station)).toBe(true);
  });
  await act(async () => {
    expect(await client.player().savePreview()).toBe(false);
  });
  expect(client.live()?.station.preview).toBe(true);
  expect(client.live()?.canPause).toBe(true);
  expect(client.player().error).toContain("save");
  expect(client.search().error).toBeNull();
  expect(client.search().busy).toBe(false);
  await act(async () => {
    expect(await client.player().savePreview()).toBe(true);
  });
  expect(client.player().error).toBeNull();
  expect(client.live()).toMatchObject({
    status: "playing",
    station: { id: "saved", preview: false },
  });
  await act(async () => {
    expect(await client.player().savePreview()).toBe(false);
  });
  expect(attempt).toBe(2);
});
