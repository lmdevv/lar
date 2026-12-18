import { Clock, Effect, PubSub, RcMap, Schedule, Scope, Stream, type Take } from "effect";

import { decoder } from "./icy.ts";
import { sniff } from "./sniff.ts";
import * as Source from "./source.ts";
import { RadioError } from "./source.ts";

interface Continuous {
  readonly kind: "continuous";
  readonly contentType: string;
  readonly body: Stream.Stream<Uint8Array, RadioError>;
}

interface Hls {
  readonly kind: "hls";
  readonly manifest: Source.Source;
}

/** A continuous audio or SSE response, or a root manifest for the HLS proxy to rewrite. */
export type Feed = Continuous | Hls;

/** A listener holds one reference until its request scope closes. */
export interface Interface {
  readonly listen: (
    stationId: string,
    url: string,
    mode: "stream" | "metadata" | "test",
  ) => Effect.Effect<Feed, RadioError, Scope.Scope>;
}

interface Station {
  readonly stationId: string;
  readonly url: string;
}

interface Broadcast {
  readonly kind: "broadcast";
  readonly audio: Continuous;
  readonly metadata: Continuous;
}

const FRAME_BYTES = 16 * 1024;

const retryable = (error: RadioError) => error.reason === "dead" || error.reason === "timeout";

const broadcast = Effect.fnUntraced(function* (
  source: Source.Interface,
  station: Station,
  retire: Effect.Effect<void>,
) {
  const connection = yield* Scope.fork(yield* Effect.scope);
  const first = yield* Scope.provide(source.open(station.url, "station"), connection);

  if (first.contentType === "application/vnd.apple.mpegurl") {
    return { kind: "hls", manifest: first } satisfies Hls;
  }

  if (first.contentType !== "audio/mpeg" && first.contentType !== "audio/aac") {
    return yield* new RadioError({ reason: "unsupported" });
  }

  // The ring holds at most 512 KiB. A listener falling behind skips to recent audio.
  const audio = yield* PubSub.sliding<Take.Take<Uint8Array, RadioError>>({
    capacity: 32,
    replay: 4,
  });

  const titles = yield* PubSub.sliding<Take.Take<string, RadioError>>({ capacity: 8, replay: 1 });
  let latest: string | undefined;

  const pump = Effect.fnUntraced(function* (upstream: Source.Source) {
    if (upstream.contentType !== first.contentType) {
      return yield* new RadioError({ reason: "unsupported" });
    }

    const decode = decoder(upstream.metaint);

    yield* Stream.runForEach(
      upstream.body,
      Effect.fnUntraced(function* (chunk) {
        const decoded = decode(chunk);

        for (const title of decoded.titles) {
          if (latest !== title) {
            latest = title;
            yield* PubSub.publish(titles, [title]);
          }
        }

        for (let offset = 0; offset < decoded.audio.length; offset += FRAME_BYTES) {
          // Copy the slice so even a tiny frame cannot retain a large network buffer.
          const frame = new Uint8Array(decoded.audio.subarray(offset, offset + FRAME_BYTES));

          yield* PubSub.publish(audio, [frame]);
        }
      }),
    );

    return yield* new RadioError({ reason: "dead" });
  });

  const reconnect = Effect.scoped(
    Effect.gen(function* () {
      const upstream = yield* source.open(station.url, "station");
      const started = yield* Clock.currentTimeMillis;
      const failure = yield* Effect.flip(pump(upstream));

      if (!retryable(failure) || (yield* Clock.currentTimeMillis) - started < 30_000) {
        return yield* failure;
      }

      return undefined;
    }),
  );

  yield* pump(first).pipe(
    Effect.onExit((exit) => Scope.close(connection, exit)),
    Effect.catchIf(retryable, () =>
      reconnect.pipe(
        Effect.retry({ schedule: Schedule.exponential("1 second"), times: 4, while: retryable }),
        Effect.delay("500 millis"),
        Effect.forever,
      ),
    ),
    // Draining listeners can still hold a reference after the retry budget runs out.
    Effect.tapError(() => retire),
    Effect.onExit((exit) => Effect.all([PubSub.end(audio, exit), PubSub.end(titles, exit)])),
    Effect.forkScoped,
  );

  const events = Stream.fromPubSubTake(titles).pipe(
    Stream.map((title) => `data: ${JSON.stringify({ title })}\n\n`),
    Stream.merge(Stream.tick("15 seconds").pipe(Stream.map(() => ": connected\n\n")), {
      haltStrategy: "left",
    }),
    Stream.encodeText,
  );

  return {
    kind: "broadcast",
    audio: {
      kind: "continuous",
      contentType: first.contentType,
      body: Stream.unwrap(
        Effect.gen(function* () {
          const { stream, playlist } = yield* sniff(Stream.fromPubSubTake(audio), null);

          if (playlist) return yield* new RadioError({ reason: "unsupported" });

          return stream;
        }),
      ),
    },
    metadata: { kind: "continuous", contentType: "text/event-stream", body: events },
  } satisfies Broadcast;
});

/** Share the station's current source until the last audio or metadata listener disconnects. */
export const make: Effect.Effect<Interface, never, Source.Service | Scope.Scope> = Effect.gen(
  function* () {
    const source = yield* Source.Service;

    const stations: RcMap.RcMap<Station, Broadcast | Hls, RadioError> = yield* RcMap.make({
      lookup: (station: Station) => broadcast(source, station, RcMap.invalidate(stations, station)),
    });

    const listen: Interface["listen"] = Effect.fn("RadioFeeds.listen")(
      function* (stationId, url, mode) {
        const feed = yield* RcMap.get(stations, { stationId, url });

        if (feed.kind === "hls") return feed;

        return mode === "metadata" ? feed.metadata : feed.audio;
      },
    );

    return { listen };
  },
);
