import { AppEvent } from "@lar-media/contracts/diagnostics";
import type { AppEventsRequest } from "@lar-media/contracts/diagnostics";
import { act, useEffect } from "react";
import { create } from "react-test-renderer";
import { expect, it, onTestFinished, vi } from "vitest";

import { createAppEvents } from "./app-events";
import type { AppEvents } from "./app-events";
import { ReportRenderErrors, useErrorRoute } from "./app-events-react";
import { ConnectionProvider, useConnection } from "./connection";
import { memoryKeychain } from "./keychain";
import type { Keychains } from "./keychains";
import { writeConnection } from "./records";

const TV_MOVIES = {
  platform: "tvos",
  app: "movies",
  release: "0.9.0",
  development: false,
  scriptUrl: null,
  processStartedAt: null,
  startedInBackground: false,
  monotonicNow: () => 1000,
  wallNow: () => 1_700_000_000_000,
} as const;

function ErrorRoute({ events, route }: { readonly events: AppEvents; readonly route: string }) {
  useErrorRoute(events, route);

  return null;
}

function Screen({ route }: { readonly route: string }) {
  if (route === "/title/[titleId]") throw new TypeError("first render");

  return null;
}

const Fallback = () => null;

/** An app's root layout: the route named above the boundary, and the screens inside it. */
function App({ events, route }: { readonly events: AppEvents; readonly route: string }) {
  return (
    <>
      <ErrorRoute events={events} route={route} />
      <ReportRenderErrors events={events} fallback={Fallback}>
        <Screen route={route} />
      </ReportRenderErrors>
    </>
  );
}

it("names the screen whose first render failed, not the one before it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const silenced = vi.spyOn(console, "error").mockImplementation(() => undefined);

  onTestFinished(() => {
    silenced.mockRestore();
    vi.unstubAllGlobals();
  });

  const sent: Array<AppEventsRequest> = [];
  const waiting: Array<() => void> = [];

  const events = createAppEvents({
    ...TV_MOVIES,
    crashes: { read: () => null, write: () => undefined },
    schedule: (_ms, run) => {
      waiting.push(run);

      return () => undefined;
    },
  });

  events.attach({ server: "https://media.example", account: "u_aiko" }, async (request) => {
    sent.push(request);

    return "sent";
  });

  const app = await act(async () => create(<App events={events} route="/(tabs)" />));

  await act(async () => app.update(<App events={events} route="/title/[titleId]" />));

  for (const run of waiting) run();

  const errors = sent
    .flatMap((request) => request.events.map(({ event }) => event))
    .filter(AppEvent.guards.ErrorCaught);

  expect(errors.map(({ kind, errorClass, route }) => ({ kind, errorClass, route }))).toEqual([
    { kind: "render", errorClass: "TypeError", route: "/title/[titleId]" },
  ]);
});

/** Leaves the server once `leaving`, as "Change server" does. */
function Leaver({ leaving }: { readonly leaving: boolean }) {
  const { disconnect } = useConnection();

  useEffect(() => {
    if (leaving) disconnect();
  }, [leaving, disconnect]);

  return null;
}

it("files nothing under an account once its server is left", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });

  let saved: string | null = null;

  const events = createAppEvents({
    ...TV_MOVIES,
    crashes: {
      read: () => saved,
      write: (text) => {
        saved = text;
      },
    },
    schedule: () => () => undefined,
  });

  const keychain = memoryKeychain();

  const keychains: Keychains = {
    own: keychain,
    shared: keychain,
    sharesWithApps: false,
    sessions: {
      getItem: async () => null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    },
  };

  writeConnection(keychain, {
    mediaUrl: "https://media.example",
    convexUrl: "https://media.example/convex",
    moviesUrl: "https://media.example/movies",
  });

  events.attach({ server: "https://media.example", account: "u_aiko" }, async () => "sent");

  const app = (leaving: boolean) => (
    <ConnectionProvider keychains={() => keychains} onDisconnect={events.signedOut}>
      <Leaver leaving={leaving} />
    </ConnectionProvider>
  );

  const shown = await act(async () => create(app(false)));

  events.caught(new TypeError("while connected"), "uncaught", true);
  expect(saved).toContain("u_aiko");

  await act(async () => shown.update(app(true)));
  events.caught(new TypeError("after leaving"), "uncaught", true);

  expect(saved).not.toContain("u_aiko");
});
