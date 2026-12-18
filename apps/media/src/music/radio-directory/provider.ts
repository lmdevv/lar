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
  Ref,
  Schema,
  Scope,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as DiskCache from "../../disk-cache.ts";
import { RELEASE } from "../../release.ts";
import * as Catalog from "./catalog.ts";
import { clientLayer, servers } from "./network.ts";
import { etagOf, parseSnapshot, readStations, type Snapshot } from "./snapshot.ts";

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

const KEY = "stations-v1";

const NAMESPACE = "radio-browser";

const catalogPath = "/json/stations/search?hidebroken=true&limit=100000";

const headers = {
  "user-agent": `Lar/${RELEASE}`,
  "accept-encoding": "gzip",
  accept: "application/json",
};

const unavailable = () =>
  new Internal({ message: "Radio Browser is unavailable and no cached directory is available" });

/** One shared snapshot for every directory operation, including searches during an outage. */
export const make = Effect.fn("RadioBrowser.make")(function* (
  discover: Effect.Effect<ReadonlyArray<string>>,
) {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const disk = yield* DiskCache.Service;
  const scope = yield* Scope.Scope;
  const latest = yield* Ref.make<Snapshot | undefined>(undefined);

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
    function* (host: string, previous: Snapshot | undefined) {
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

      const stations = yield* readStations(response);

      return { host, stations, etag: etagOf(response), checkedAt: yield* Clock.currentTimeMillis };
    },
    Effect.scoped,
    Effect.timeout("90 seconds"),
    Effect.mapError(unavailable),
  );

  const load = Effect.gen(function* () {
    const previous =
      (yield* Ref.get(latest)) ??
      Option.getOrUndefined(
        Option.flatMap(yield* disk.read(NAMESPACE, KEY, Duration.infinity), parseSnapshot),
      );

    const now = yield* Clock.currentTimeMillis;

    if (previous !== undefined) yield* Ref.set(latest, previous);

    if (previous !== undefined && previous.checkedAt <= now && previous.checkedAt + DAY > now) {
      return { stations: previous.stations, ttl: previous.checkedAt + DAY - now };
    }

    const hosts = yield* mirrors;
    const preferred = hosts.filter((host) => host === previous?.host);

    const candidates = new Set([
      ...preferred,
      ...hosts.filter((host) => host !== previous?.host).slice(0, 2 - preferred.length),
      "all.api.radio-browser.info",
    ]);

    const result = yield* Effect.firstSuccessOf(
      [...candidates].map((host) => refresh(host, previous)),
    ).pipe(Effect.timeout("2 minutes"), Effect.option);

    if (Option.isNone(result)) {
      if (previous === undefined) return yield* unavailable();

      return { stations: previous.stations, ttl: 60_000 };
    }

    yield* Ref.set(latest, result.value);
    yield* disk.write(NAMESPACE, KEY, JSON.stringify(result.value));

    return { stations: result.value.stations, ttl: DAY };
  });

  const sync = yield* Effect.cachedWithTTL(load, (exit) =>
    Exit.isSuccess(exit) ? exit.value.ttl : 30_000,
  );

  const catalog = Effect.gen(function* () {
    const refreshFiber = yield* Effect.forkIn(sync, scope);
    const ready = yield* Fiber.join(refreshFiber).pipe(Effect.timeoutOption("1 second"));

    if (Option.isSome(ready)) return ready.value.stations;
    const stale = yield* Ref.get(latest);

    return stale?.stations ?? (yield* Fiber.join(refreshFiber)).stations;
  });

  return Service.of({
    search: Effect.fn("RadioDirectory.search")(function* (args) {
      return Catalog.search(yield* catalog, args);
    }),
    facets: Effect.fn("RadioDirectory.facets")(function* (args) {
      return Catalog.facets(yield* catalog, args);
    }),
    resolve: Effect.fn("RadioDirectory.resolve")(function* (stationuuid) {
      const id = stationuuid.toLowerCase();
      const match = (yield* catalog).find((row) => row.stationuuid === id);

      if (match === undefined)
        return yield* new NotFound({ message: "Station is absent from the directory" });

      return match;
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

/** Radio Browser over HTTPS with guarded DNS and the install's disk cache. */
export const layer: Layer.Layer<Service, never, DiskCache.Service> = Layer.effect(
  Service,
  make(servers),
).pipe(Layer.provide(clientLayer));
