import { once } from "node:events";
import { createServer } from "node:http";

import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { NotFound } from "@lar-media/contracts/errors";
import type { DirectoryStation } from "@lar-media/contracts/models/radio-directory";
import { Effect, Layer, Option, Predicate, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as CoreWiring from "../src/core/core-wiring.ts";
import * as Outbound from "../src/http/outbound.ts";
import * as MediaConfig from "../src/media-config.ts";
import * as Source from "../src/music/radio/source.ts";
import { localUpstream } from "../src/music/radio/testing.ts";
import * as Catalog from "../src/music/radio-directory/catalog.ts";
import * as Directory from "../src/music/radio-directory/provider.ts";
import * as Observability from "../src/observability.ts";

const origin = "http://station.test";

const aurora = {
  name: "Aurora FM",
  stationuuid: "72a3fb48-1956-4d44-8398-4154ec6f2288",
  streamUrl: `${origin}/live`,
  homepageUrl: null,
  faviconUrl: `${origin}/logo.png`,
  country: "United States",
  countryCode: "US",
  language: "English",
  tags: ["ambient"],
  codec: "MP3",
  bitrate: 128,
  isHls: false,
} satisfies DirectoryStation;

const stations = [
  aurora,
  {
    ...aurora,
    name: "Offline FM",
    faviconUrl: null,
    stationuuid: "3a2faa1f-db44-4b51-9b14-e240c856027d",
    streamUrl: `${origin}/offline`,
  },
];

const directory = Layer.succeed(Directory.Service, {
  search: (args) => Effect.succeed(Catalog.search(stations, args)),
  facets: (args) => Effect.succeed(Catalog.facets(stations, args)),
  resolve: (id) => {
    const station = stations.find((row) => row.stationuuid === id);

    return station === undefined
      ? Effect.fail(new NotFound({ message: "Station is absent from the directory" }))
      : Effect.succeed(station);
  },
  reportClick: () => Effect.void,
});

const tone = Effect.fnUntraced(function* (ffmpeg: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  // 25 MP3 frames at 1,152 samples each and 48 kHz give one 600 ms block.
  const handle = yield* spawner.spawn(
    ChildProcess.make(
      ffmpeg,
      [
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000",
        "-frames:a",
        "25",
        "-b:a",
        "128k",
        "-write_xing",
        "0",
        "-id3v2_version",
        "0",
        "-f",
        "mp3",
        "pipe:1",
      ],
      { stdin: "ignore", stderr: "inherit" },
    ),
  );

  const audio = Buffer.concat(yield* Stream.runCollect(handle.stdout));

  if ((yield* handle.exitCode) !== 0 || audio.length === 0)
    return yield* Effect.die("Could not generate MP3 audio");

  return audio;
});

const startStation = async (audio: Buffer) => {
  const metadata = Buffer.alloc(1 + 2 * 16);
  metadata[0] = 2;
  metadata.write("StreamTitle='Night Lights';", 1);
  const block = Buffer.concat([audio, metadata]);

  const server = createServer((request, response) => {
    if (request.url === "/logo.png") {
      const logo = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAAUUlEQVR42mMQCWsYEMQwavGoxYPP4j3/n8PRqMVD22JcFoxaTKKDRrLF1LJg0FmMJj5q8ajFoxaPWjxaSYxEi4d+02e0XT1yLR7tH49aTAABAFjqDRmUBWwKAAAAAElFTkSuQmCC",
        "base64",
      );

      return response.writeHead(200, { "content-type": "image/png" }).end(logo);
    }

    if (request.url === "/aurora.m3u")
      return response.writeHead(200, { "content-type": "audio/x-mpegurl" }).end("#EXTM3U\n/live\n");

    if (request.url === "/aurora.pls")
      return response
        .writeHead(200, { "content-type": "audio/x-scpls" })
        .end("[playlist]\nFile1=/live\n");

    if (request.url !== "/live") return response.writeHead(404).end();

    const icy = request.headers["icy-metadata"] === "1";

    if (icy) response.setHeader("icy-metaint", audio.length);
    response.writeHead(200, { "content-type": "audio/mpeg" });
    const send = () => response.write(icy ? block : audio);
    send();
    const timer = setInterval(send, 600);

    return response.on("close", () => clearInterval(timer));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  return server;
};

const upstream = (port: number) =>
  Layer.effect(
    Source.Service,
    Effect.map(Source.Service, (source) => ({
      validate: source.validate,
      open: (url, mode) => {
        if (
          ![
            aurora.streamUrl,
            aurora.faviconUrl,
            `${origin}/offline`,
            `${origin}/aurora.m3u`,
            `${origin}/aurora.pls`,
          ].includes(url)
        )
          return Effect.fail(new Source.RadioError({ reason: "blocked" }));

        return source.open(`${origin}:${String(port)}${new URL(url).pathname}`, mode);
      },
    })),
  ).pipe(Layer.provide(localUpstream));

Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* MediaConfig.Service;
    const audio = yield* tone(config.ffmpegPath);

    const station = yield* Effect.acquireRelease(
      Effect.promise(() => startStation(audio)),
      (server) =>
        Effect.sync(() => {
          server.close();
          server.closeAllConnections();
        }),
    );

    const address = station.address();

    if (address === null || Predicate.isString(address)) return yield* Effect.die("Expected TCP");

    return CoreWiring.layer(
      {
        coreUrl: Option.getOrThrow(config.convexUrl),
        serviceKey: Option.getOrThrow(config.mediaServiceApiKey),
        ticketKeys: Option.getOrThrow(config.mediaTicketKeys),
      },
      Layer.merge(directory, upstream(address.port)),
    );
  }),
).pipe(
  Layer.provide(Observability.layer),
  Layer.provide(MediaConfig.layer),
  Layer.provide(Layer.mergeAll(NodeServices.layer, Outbound.layer)),
  Layer.launch,
  NodeRuntime.runMain,
);
