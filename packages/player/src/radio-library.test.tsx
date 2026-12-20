import { createPlatform } from "@lar-media/sdk/promise";
import { PlatformClientProvider } from "@lar-media/sdk/react";
import { Brand } from "effect";
import { act, useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, onTestFinished, vi } from "vitest";

import {
  RadioProvider,
  RadioTransport,
  type SavedStation,
  useBroadcast,
  useRadioLibrary,
  useRadioSession,
  useStationArtwork,
} from "./radio";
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

const mount = async (reply: (request: Request) => Promise<Response>, rows?: ReactNode) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const ticket = {
    stationId: "preview",
    ticket: "test",
    streamPath: "/audio",
    metadataPath: "/metadata",
    expiresAt: 100,
  };

  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const request = new Request(url, options);

    if (url.startsWith("https://media.example/")) return reply(request);

    const play = (await request.text()).includes("music/radio:play");

    return Response.json({ status: "success", value: play ? ticket : null });
  });

  const platform = createPlatform({
    url: "https://platform.example",
    signInUrl: "https://signin.example",
    connection: "http",
  });

  const covers: Array<string | null> = [];
  let open: ReturnType<typeof useRadioSession>["open"];

  const run = setup({
    jumpRevisions: [2],
    radio: (id) => open(id),
  });

  const { controller } = run;
  controller.sync(queueOf([entry("a", "1"), entry("b", "2")], "1", { revision: 1 }));
  await controller.togglePlay();
  let search: ReturnType<typeof useRadioLibrary>;
  let player: ReturnType<typeof useRadioLibrary>;
  let live: ReturnType<typeof useBroadcast>;

  function Controls() {
    const session = useRadioSession();
    const page = useRadioLibrary();
    const bar = useRadioLibrary();
    const shown = useBroadcast();
    useLayoutEffect(() => {
      open = session.open;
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
        {rows}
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
            start: (_, initial, _volume, report) => {
              covers.push(initial.artUrl);
              report("playing");

              return {
                title: (_text, details) => covers.push(details?.artUrl ?? null),
                close: () => {},
                setVolume: () => {},
              };
            },
          }}
        >
          <Player />
        </RadioProvider>
      </PlatformClientProvider>,
    );
  });

  return {
    rows: () => app.toJSON(),
    covers,
    controller,
    search: () => search,
    player: () => player,
    live: () => live,
  };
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
    if (request.url.endsWith("/artwork")) return Response.json(null);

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
    if (request.url.endsWith("/artwork")) return Response.json(null);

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

const logo =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

it("starts the preview immediately and refreshes the live player and device with Lar artwork", async () => {
  const pending = Promise.withResolvers<Response>();
  const requests: string[] = [];

  const client = await mount(async (request) => {
    if (request.url.endsWith("/preview")) return Response.json({ stationId: "preview" });

    if (request.url.endsWith("/save")) return Response.json({ stationId: "saved" });
    requests.push(await request.text());

    return pending.promise;
  });

  await act(async () => {
    await client.search().preview({ ...station, faviconUrl: "https://station.example/private" });
  });
  expect(client.live()?.status).toBe("playing");
  expect(client.covers).toEqual([null]);
  await act(async () => {
    pending.resolve(Response.json(logo));
  });
  expect(client.live()?.station.artUrl).toBe(logo);
  expect(client.covers).toEqual([null, logo]);
  await act(async () => {
    await client.player().savePreview();
  });
  expect(client.live()?.station).toMatchObject({ id: "saved", artUrl: logo });
  expect(client.covers).toEqual([null, logo, logo]);
  expect(requests).toEqual([JSON.stringify({ stationuuid: station.stationuuid })]);
});

function Row({
  id,
  custom = null,
}: {
  readonly id: string | null;
  readonly custom?: string | null;
}) {
  return useStationArtwork(id, custom) ?? "placeholder";
}

const saved = {
  id: Brand.nominal<SavedStation["id"]>()("saved"),
  ownerId: Brand.nominal<SavedStation["ownerId"]>()("owner"),
  stationuuid: station.stationuuid,
  name: station.name,
  artUrl: null,
  shared: false,
  canEdit: true,
  favorite: false,
  lastPlayedAt: null,
} satisfies SavedStation;

const manual = { ...saved, id: "manual", stationuuid: null, preview: false };

const stationIds = (count: number) =>
  Array.from({ length: count }, (_, i) => "860eb9e6-0124-40bb-b5c5-" + String(i).padStart(12, "0"));

it.each([true, false])(
  "keeps the device logo during a rename with the row visible: %s",
  async (visible) => {
    const lookup = vi.fn(async () => Response.json(logo));
    const client = await mount(lookup, visible && <Row id={saved.stationuuid} />);

    await act(async () => client.player().tune(saved));
    await act(async () => {
      await expect.poll(() => client.covers.at(-1)).toBe(logo);
    });
    expect(client.live()?.station.artUrl).toBe(logo);
    const before = client.covers.length;
    await act(async () => {
      expect(await client.player().submit(saved, "Renamed", "")).toBe(true);
    });
    expect(client.live()?.station).toMatchObject({ name: "Renamed", artUrl: logo });
    expect(client.covers.slice(before)).toEqual([logo]);
    expect(lookup).toHaveBeenCalledTimes(1);
  },
);

const libraryIds = [saved.stationuuid];

function Library({ ids = libraryIds }: { readonly ids?: readonly string[] }) {
  return useBroadcast() ? null : ids.map((id) => <Row key={id} id={id} />);
}

it.each(["before", "after"])(
  "reuses a logo that finishes loading %s leaving Radio",
  async (when) => {
    const pending = Promise.withResolvers<Response>();
    const lookup = vi.fn(() => pending.promise);
    const client = await mount(lookup, <Library />);
    const finish = () => act(async () => pending.resolve(Response.json(logo)));

    if (when === "before") await finish();
    expect(client.rows()).toBe(when === "before" ? logo : "placeholder");
    await act(async () => client.player().tune(manual));
    expect(client.rows()).toBeNull();

    if (when === "after") await finish();
    act(() => client.controller.returnToQueue());
    expect(client.rows()).toBe(logo);
    expect(lookup).toHaveBeenCalledTimes(1);
  },
);

it("retries a failed logo lookup after leaving and reopening the station list", async () => {
  const lookup = vi.fn(async () => Response.json(logo));
  lookup.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const client = await mount(lookup, <Library />);
  expect(client.rows()).toBe("placeholder");
  await act(async () => client.player().tune(manual));
  await act(async () => client.controller.returnToQueue());
  expect(client.rows()).toBe(logo);
  expect(lookup).toHaveBeenCalledTimes(2);
});

it("evicts only the oldest idle logo when the station list exceeds the session cache", async () => {
  const ids = stationIds(129);

  const lookup = vi.fn(async (_request: Request) => Response.json(logo));
  const client = await mount(lookup, <Library ids={ids} />);
  expect(client.rows()).toEqual(ids.map(() => logo));
  await act(async () => client.player().tune(manual));
  lookup.mockClear();
  await act(async () => client.controller.returnToQueue());
  expect(client.rows()).toEqual(ids.map(() => logo));
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(await lookup.mock.calls[0]?.[0].json()).toEqual({ stationuuid: ids[0] });
});

it("shares an existing station’s logo across rows and playback without looking up manual or custom covers", async () => {
  const lookup = vi.fn(async (_request: Request) => Response.json(logo));

  const client = await mount(
    lookup,
    <>
      <Row id={null} />
      <Row id="860eb9e6-0124-40bb-b5c5-8a56c0098f00" custom={logo} />
      <Row id={station.stationuuid} />
      <Row id={station.stationuuid} />
    </>,
  );

  expect(client.rows()).toEqual(["placeholder", logo, logo, logo]);
  await act(async () => client.player().tune(saved));
  expect(client.live()?.station.artUrl).toBe(logo);
  expect(client.covers).toEqual([logo]);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(await lookup.mock.calls[0]?.[0].json()).toEqual({ stationuuid: station.stationuuid });
});

it("ignores a late logo when a different station is playing", async () => {
  const pending = Promise.withResolvers<Response>();
  const client = await mount(() => pending.promise);

  await act(async () => client.player().tune(saved));
  await act(async () => client.player().tune(manual));
  await act(async () => {
    pending.resolve(Response.json(logo));
  });
  expect(client.live()?.station).toMatchObject({ id: "manual", artUrl: null });
  expect(client.covers).toEqual([null, null]);
});

it.each([null, "https://station.example/private", "unavailable"])(
  "keeps a placeholder and playback for %s artwork",
  async (image) => {
    const client = await mount(
      async () =>
        image === "unavailable" ? new Response(null, { status: 503 }) : Response.json(image),
      <Row id={station.stationuuid} />,
    );

    await act(async () => client.player().tune(saved));
    expect(client.rows()).toBe("placeholder");
    expect(client.live()?.status).toBe("playing");
    expect(client.covers).toEqual([null]);
  },
);

it("prioritizes live artwork when a page of stations is waiting", async () => {
  const ids = stationIds(6);

  const pending = Promise.withResolvers<void>();
  const lookups: string[] = [];

  const client = await mount(
    async (request) => {
      lookups.push(await request.text());
      await pending.promise;

      return Response.json(logo);
    },
    ids.map((id) => <Row key={id} id={id} />),
  );

  await act(async () => client.player().tune(saved));
  expect(client.live()?.status).toBe("playing");
  expect(lookups).toHaveLength(4);
  await act(async () => pending.resolve());
  expect(lookups[4]).toBe(JSON.stringify({ stationuuid: saved.stationuuid }));
  expect(client.rows()).toEqual(ids.map(() => logo));
  expect(client.covers).toEqual([null, logo]);
});
