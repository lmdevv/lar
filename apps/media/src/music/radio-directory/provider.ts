import { Internal, NotFound } from "@lar-media/contracts/errors";
import {
  type DirectoryFacets,
  type DirectorySearch,
  DirectoryStation,
} from "@lar-media/contracts/models/radio-directory";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Random,
  Ref,
  Schema,
  Scope,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as GuardedClient from "../../http/guarded-client.ts";
import * as MediaConfig from "../../media-config.ts";
import { RELEASE } from "../../release.ts";
import * as Catalog from "./catalog.ts";
import { servers } from "./network.ts";
import { etagOf, readStations, type Snapshot, snapshotStore } from "./snapshot.ts";

/** Directory lookups are read-only. Report clicks only when playback starts. */
export interface RadioDirectoryProvider {
  readonly search: (
    args: DirectorySearch,
  ) => Effect.Effect<ReadonlyArray<DirectoryStation>, Internal>;
  readonly facets: (
    args: DirectoryFacets,
  ) => Effect.Effect<ReadonlyArray<{ readonly value: string; readonly count: number }>, Internal>;
  readonly resolve: (stationuuid: string) => Effect.Effect<DirectoryStation, Internal | NotFound>;
  readonly reportClick: (stationuuid: string) => Effect.Effect<void>;
}

/** The directory configured for the household. */
export class Service extends Context.Service<Service, RadioDirectoryProvider>()(
  "@lar-media/server/RadioDirectory",
) {}

const DAY = Duration.toMillis(Duration.days(1));

const HOUR = Duration.toMillis(Duration.hours(1));

const MIN_CACHE = Duration.toMillis(Duration.minutes(10));

const COLD_WAIT_MS = Duration.toMillis(Duration.seconds(3));

const MIRROR_TIMEOUT = Duration.minutes(5);

const SYNC_TIMEOUT = Duration.minutes(10);

const catalogPath =
  "/json/stations/search?hidebroken=true&order=clickcount&reverse=true&limit=100000";

const headers = {
  "user-agent": `Lar/${RELEASE}`,
  "accept-encoding": "gzip",
  accept: "application/json",
};

const unavailable = () =>
  new Internal({ message: "Radio Browser is unavailable and no cached directory is available" });

interface ColdLoad {
  readonly startedAt: number;
  readonly stations: ReadonlyArray<DirectoryStation>;
}

/** One shared snapshot for every directory operation, including searches during an outage. */
export const make = Effect.fn("RadioBrowser.make")(function* (
  discover: Effect.Effect<ReadonlyArray<string>>,
  dataDir: string,
  jitter: Effect.Effect<number> = Random.next,
) {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const disk = snapshotStore(dataDir);
  const scope = yield* Scope.Scope;
  const latest = yield* Ref.make<Snapshot | undefined>(undefined);
  const progress = yield* SubscriptionRef.make<ColdLoad | undefined>(undefined);

  const mirrors = yield* Effect.cachedWithTTL(
    discover.pipe(
      Effect.map((hosts) => [
        ...new Set([
          ...hosts.filter((host) => /^[a-z0-9-]+\.api\.radio-browser\.info$/u.test(host)),
          "all.api.radio-browser.info",
        ]),
      ]),
    ),
    "10 minutes",
  );

  const request = (host: string, path: string, etag: string | null) => {
    const get = HttpClientRequest.get(`https://${host}${path}`, { headers });

    return client
      .execute(etag === null ? get : HttpClientRequest.setHeader(get, "if-none-match", etag))
      .pipe(Effect.provideService(HttpClient.TracerDisabledWhen, () => true));
  };

  const refresh = Effect.fnUntraced(
    function* (
      host: string,
      previous: Snapshot | undefined,
      onProgress?: (stations: ReadonlyArray<DirectoryStation>) => Effect.Effect<void>,
    ) {
      const etag = previous?.host === host ? previous.etag : null;
      const response = yield* request(host, catalogPath, etag).pipe(Effect.timeout("8 seconds"));

      if (response.status === 304 && etag !== null && previous !== undefined) {
        return {
          ...previous,
          etag: etagOf(response) ?? etag,
          checkedAt: yield* Clock.currentTimeMillis,
        };
      }

      if (response.status !== 200) return yield* unavailable();

      const stations = yield* readStations(response, onProgress);

      return { host, stations, etag: etagOf(response), checkedAt: yield* Clock.currentTimeMillis };
    },
    Effect.scoped,
    Effect.timeout(MIRROR_TIMEOUT),
    Effect.mapError(unavailable),
  );

  // Spread full catalog downloads across 03:00–04:00 UTC, even on hosts with no listeners.
  const offset = 3 * HOUR + Math.floor((yield* jitter) * HOUR);
  const nextNight = (time: number) => (Math.floor((time - offset) / DAY) + 1) * DAY + offset;

  const load = Effect.gen(function* () {
    const previous = (yield* Ref.get(latest)) ?? Option.getOrUndefined(yield* disk.read);
    const now = yield* Clock.currentTimeMillis;

    if (previous !== undefined) {
      yield* Ref.set(latest, previous);
      const checked = previous.checkedAt;

      if (checked <= now && now < checked + DAY && now < nextNight(checked + MIN_CACHE)) {
        return { stations: previous.stations, ttl: 0 };
      }
    }

    const fetchCatalog = Effect.gen(function* () {
      const hosts = yield* mirrors;
      const preferred = hosts.filter((host) => host === previous?.host);

      const candidates = new Set([
        ...preferred,
        ...hosts.filter((host) => host !== previous?.host).slice(0, 2 - preferred.length),
        "all.api.radio-browser.info",
      ]);

      const publish =
        previous === undefined
          ? (stations: ReadonlyArray<DirectoryStation>) =>
              SubscriptionRef.set(progress, { startedAt: now, stations })
          : undefined;

      if (previous === undefined) {
        yield* SubscriptionRef.set(progress, { startedAt: now, stations: [] });
      }

      const result = yield* Effect.firstSuccessOf(
        [...candidates].map((host) =>
          refresh(host, previous, publish).pipe(
            Effect.onError(() =>
              previous === undefined
                ? SubscriptionRef.set(progress, { startedAt: now, stations: [] })
                : Effect.void,
            ),
          ),
        ),
      ).pipe(Effect.timeout(SYNC_TIMEOUT), Effect.option);

      if (Option.isNone(result)) {
        if (previous === undefined) return yield* unavailable();

        return { stations: previous.stations, ttl: 60_000 };
      }

      yield* disk.write(result.value);
      yield* Ref.set(latest, result.value);

      return { stations: result.value.stations, ttl: 0 };
    });

    return yield* previous === undefined
      ? fetchCatalog.pipe(Effect.ensuring(SubscriptionRef.set(progress, undefined)))
      : fetchCatalog;
  });

  // The snapshot owns freshness. Share in-flight work and only cache the retry delay.
  const sync = yield* Effect.cachedWithTTL(load, (exit) =>
    Exit.isSuccess(exit) ? exit.value.ttl : 30_000,
  );

  yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.sleep(nextNight(now) - now);
    yield* Effect.ignore(sync);
  }).pipe(Effect.forever, Effect.forkScoped);

  const readCatalog = <A>(
    selectFull: (stations: ReadonlyArray<DirectoryStation>) => A,
    selectPartial: (stations: ReadonlyArray<DirectoryStation>) => Option.Option<A>,
    waitForPromptWindow: boolean,
  ): Effect.Effect<A, Internal> =>
    Effect.gen(function* () {
      const warm = yield* Ref.get(latest);
      const refreshFiber = yield* Effect.forkIn(sync, scope);

      if (warm !== undefined) {
        const ready = yield* Fiber.join(refreshFiber).pipe(Effect.timeoutOption("1 second"));

        return selectFull(Option.isSome(ready) ? ready.value.stations : warm.stations);
      }

      const active = yield* SubscriptionRef.get(progress);

      if (active !== undefined && active.stations.length > 0) {
        const now = yield* Clock.currentTimeMillis;

        if (!waitForPromptWindow || now - active.startedAt >= COLD_WAIT_MS) {
          const immediate = selectPartial(active.stations);

          if (Option.isSome(immediate)) return immediate.value;
        }
      }

      const quick = yield* Fiber.join(refreshFiber).pipe(Effect.timeoutOption("1 second"));

      if (Option.isSome(quick)) return selectFull(quick.value.stations);

      const stale = yield* Ref.get(latest);

      if (stale !== undefined) return selectFull(stale.stations);

      const fromPartial: Effect.Effect<A> = Effect.gen(function* () {
        if (waitForPromptWindow) {
          const state = yield* SubscriptionRef.get(progress);
          const now = yield* Clock.currentTimeMillis;

          const remaining =
            state !== undefined ? state.startedAt + COLD_WAIT_MS - now : COLD_WAIT_MS - 1_000;

          if (remaining > 0) yield* Effect.sleep(remaining);
        }

        const found = yield* SubscriptionRef.changes(progress).pipe(
          Stream.map((state) =>
            state !== undefined && state.stations.length > 0
              ? selectPartial(state.stations)
              : Option.none<A>(),
          ),
          Stream.filter(Option.isSome),
          Stream.map((match) => match.value),
          Stream.runHead,
        );

        return Option.isSome(found) ? found.value : yield* Effect.never;
      });

      return yield* Effect.raceFirst(
        Fiber.join(refreshFiber).pipe(Effect.map((snapshot) => selectFull(snapshot.stations))),
        fromPartial,
      );
    });

  const completeCatalog = Effect.gen(function* () {
    const refreshFiber = yield* Effect.forkIn(sync, scope);
    const ready = yield* Fiber.join(refreshFiber).pipe(Effect.timeoutOption("1 second"));

    if (Option.isSome(ready)) return ready.value.stations;
    const stale = yield* Ref.get(latest);

    return stale?.stations ?? (yield* Fiber.join(refreshFiber)).stations;
  });

  return Service.of({
    search: Effect.fn("RadioDirectory.search")(function* (args) {
      const paginated = args.offset !== undefined || args.limit !== undefined;
      const minMatches = paginated ? (args.limit ?? 50) : 1;

      return yield* readCatalog(
        (stations) => Catalog.search(stations, args),
        (stations) => {
          const matches = Catalog.search(stations, args);

          return matches.length >= minMatches ? Option.some(matches) : Option.none();
        },
        true,
      );
    }),
    facets: Effect.fn("RadioDirectory.facets")(function* (args) {
      return Catalog.facets(yield* completeCatalog, args);
    }),
    resolve: Effect.fn("RadioDirectory.resolve")(function* (stationuuid) {
      const id = stationuuid.toLowerCase();

      const match = yield* readCatalog(
        (stations) => Option.fromUndefinedOr(stations.find((row) => row.stationuuid === id)),
        (stations) =>
          Option.map(
            Option.fromUndefinedOr(stations.find((row) => row.stationuuid === id)),
            Option.some,
          ),
        false,
      );

      if (Option.isNone(match))
        return yield* new NotFound({ message: "Station is absent from the directory" });

      return match.value;
    }),
    reportClick: Effect.fn("RadioDirectory.reportClick")(function* (stationuuid) {
      if (!Schema.is(DirectoryStation.fields.stationuuid)(stationuuid)) return;
      const [host] = yield* mirrors;

      if (host !== undefined)
        yield* request(host, `/json/url/${stationuuid}`, null).pipe(
          Effect.scoped,
          Effect.timeout("3 seconds"),
          Effect.ignore,
        );
    }),
  });
});

/** Radio Browser over HTTPS with guarded DNS and a persistent local snapshot. */
export const layer: Layer.Layer<Service, never, MediaConfig.Service> = Layer.effect(
  Service,
  Effect.flatMap(MediaConfig.Service, (config) => make(servers, config.dataDir)),
).pipe(Layer.provide(GuardedClient.layer));
