import { PlatformClientProvider } from "@lar-media/sdk/react";
import { createPlatform } from "@lar-media/sdk/promise";
import { ownClientFetch } from "@lar-media/sdk/testing/own-client";
import { useSyncExternalStore } from "react";
import { create } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { setup, entry, queueOf, settle } from "./testing/controller-harness";
import {
  RadioProvider,
  RadioTransport,
  useRadioSession,
  useRadioLibrary,
  useBroadcast,
} from "./radio";
import { FakeOutput } from "../../../apps/mobile/music/src/player/fake-output";
import { liveOutput } from "../../../apps/mobile/music/src/player/live-output";
import { startRadioService, writeMusicLibrary } from "../../../apps/web/music/e2e/media-service";
import { reachableStack, createPerson } from "../../../apps/web/music/e2e/people";
it("listens through the shared client, real service and phone output adapter", async () => {
  const stack = await reachableStack();
  if (!stack) throw Error("no stack");
  const { root } = await writeMusicLibrary(120);
  const media = await startRadioService(stack, root);
  const platform = createPlatform({
    url: stack.platformUrl,
    signInUrl: stack.signInUrl,
    signInFetch: ownClientFetch(),
    connection: "websocket",
  });
  let open, library, broadcast, app;
  const run = setup({ radio: (id) => open(id) });
  const { controller } = run;
  const audio = [];
  const native = liveOutput((url) => {
    const output = new FakeOutput(url, String(audio.length));
    audio.push(output);
    const abort = new AbortController();
    void fetch(url, { signal: abort.signal })
      .then(async (response) => {
        const packet = await response.body.getReader().read();
        if (response.ok && packet.value?.at(0) === 255) output.ready(true);
        else output.fail("station offline");
      })
      .catch(() => {
        if (!abort.signal.aborted) output.fail("unreachable");
      });
    return Object.assign(output, { unload: () => abort.abort() });
  });
  const device = { fetch, start: native.start };
  function Consumer() {
    library = useRadioLibrary();
    broadcast = useBroadcast();
    return null;
  }
  function Player() {
    open = useRadioSession().open;
    const { radio, engineStatus } = useSyncExternalStore(
      controller.subscribe,
      controller.getSnapshot,
    );
    const value = {
      onListenerAction: (cb) => controller.onListenerAction(cb),
      radio,
      status: radio?.status ?? engineStatus,
      tuneRadio: (...args) => controller.tuneRadio(...args),
      returnToQueue: () => controller.returnToQueue(),
      togglePlay: () => controller.togglePlay(),
    };
    return (
      <RadioTransport value={value}>
        <Consumer />
      </RadioTransport>
    );
  }
  const wait = async (assertion) => vi.waitFor(assertion, { timeout: 12000 });
  try {
    await platform.session.signInWithPassword(await createPerson(stack, "listener", "member"));
    controller.sync(queueOf([entry("a", "1"), entry("b", "2")], "1", { revision: 1 }));
    await controller.togglePlay();
    run.listen(185000);
    await settle();
    expect(run.history).toHaveLength(1);
    app = create(
      <PlatformClientProvider platform={platform}>
        <RadioProvider base={stack.mediaUrl} device={device}>
          <Player />
        </RadioProvider>
      </PlatformClientProvider>,
    );
    await wait(() => expect(library?.canManage).toBe(true));
    await library.search("Aurora");
    await wait(() => expect(library.results?.[0]?.name).toBe("Aurora FM"));
    const row = library.results[0];
    await library.preview(row);
    await wait(() => expect(broadcast?.title).toBe("Night Lights"));
    await wait(() => expect(broadcast?.status).toBe("playing"));
    expect(audio.at(-1).lockScreen.info.title).toBe("Night Lights");
    expect(await platform.music.radio.recent({})).toHaveLength(0);
    await library.save(row);
    await wait(() => expect(broadcast?.station.preview).toBe(false));
    await wait(() => expect(broadcast?.title).toBe("Night Lights"));
    await wait(() => expect(broadcast?.status).toBe("playing"));
    await wait(() => expect(library.recent).toHaveLength(1));
    await library.favorite(library.recent[0]);
    await wait(() => expect(library.recent[0].favorite).toBe(true));
    broadcast.leave();
    await wait(() => expect(broadcast).toBeNull());
    expect(controller.getSnapshot().engineStatus).toBe("paused");
    expect(controller.positionMs()).toBe(185000);
    expect(run.history).toHaveLength(1);
    expect(
      (await platform.music.history.list({ paginationOpts: { numItems: 10, cursor: null } })).page,
    ).toHaveLength(0);
    expect(await library.submit(null, "Playlist", "http://station.test/aurora.pls")).toBe(true);
    const saved = (
      await platform.music.radio.list({ paginationOpts: { numItems: 100, cursor: null } })
    ).page.find((s) => s.name === "Playlist");
    library.tune(saved);
    await wait(() => expect(broadcast?.title).toBe("Night Lights"));
    expect(await library.remove(saved)).toBe(true);
    await wait(() => expect(broadcast).toBeNull());
  } finally {
    app?.unmount();
    run.stop();
    native.release();
    await platform.dispose();
    await media.stop();
  }
}, 70000);
