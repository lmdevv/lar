import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { Duration, Effect, Exit, FileSystem, Layer, Scope } from "effect";

import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as MediaTools from "./media-tools.ts";

const hasFfmpeg = await ffmpegAvailable();

/** A source path longer than the start of standard error the tools keep, of recognizable folders. */
const LONG_PATH = `/srv/media/${Array.from(
  { length: 12 },
  (_, index) => `private-folder-${String(index)}-${"x".repeat(170)}`,
).join("/")}/film.mkv`;

const ffmpegLayer = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({ FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg" })),
);

const GPU_UUID = "GPU-12345678-abcd-1234-5678-abcdef123456";

const toolsLayer = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({ FFPROBE_PATH: "/usr/bin/env", CUDA_DEVICE: GPU_UUID })),
);

// Node stands in for ffmpeg: `-e` runs a script with the arguments after `--`.
const nodeLayer = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({ FFMPEG_PATH: process.execPath })),
);

// Node stands in for ffprobe too.
const nodeProbeLayer = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({ FFPROBE_PATH: process.execPath })),
  Layer.provideMerge(NodeServices.layer),
);

/** A Node script that writes `first`, then `second` 30 seconds later, then exits with `code`. */
const writesTwice = (first: string, second: string, code: number) => [
  "-e",
  `process.stdout.write(${JSON.stringify(first)}); setTimeout(() => { process.stdout.write(${JSON.stringify(second)}); process.exit(${String(code)}); }, 30000);`,
];

/** Memory enough for Node to start, and for no large picture. */
const PHOTO_MEMORY_KIB = 1024 * 1024;

const hangingLayer = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({ FFMPEG_PATH: "sleep", PROBE_TIMEOUT_SECONDS: "1" })),
  Layer.provideMerge(NodeServices.layer),
);

const running = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const wanted = args.join("\0");
  const pids = (yield* fs.readDirectory("/proc")).filter((name) => /^\d+$/.test(name));

  const commands = yield* Effect.forEach(pids, (pid) =>
    fs.readFileString(`/proc/${pid}/cmdline`).pipe(Effect.orElseSucceed(() => "")),
  );

  return commands.some((cmdline) => cmdline.replace(/\0$/, "").endsWith(wanted));
});

describe("media tools", () => {
  it("passes on only the variables the tools need", () => {
    assert.deepStrictEqual(
      MediaTools.toolEnvironment({
        PATH: "/usr/bin",
        LIBVA_DRIVERS_PATH: "/run/opengl-driver/lib/dri",
        FONTCONFIG_FILE: "/nix/store/fonts.conf",
        LAR_SERVICE_API_KEY: "mk_service_secret",
        CONVEX_SELF_HOSTED_ADMIN_KEY: "convex-self-hosted|secret",
        TZ: undefined,
      }),
      {
        PATH: "/usr/bin",
        LIBVA_DRIVERS_PATH: "/run/opengl-driver/lib/dri",
        FONTCONFIG_FILE: "/nix/store/fonts.conf",
      },
    );
  });

  layer(toolsLayer)((tools) => {
    tools.effect(
      "runs the tools without the service's credentials, and with Mesa's shader cache under the data folder",
      () =>
        Effect.gen(function* () {
          const service = yield* MediaTools.Service;
          const listed = yield* service.ffprobe([]);

          const names = listed
            .split("\n")
            .filter((line) => line.includes("="))
            .map((line) => line.slice(0, line.indexOf("=")));

          assert.include(names, "PATH");
          assert.include(listed.split("\n"), "CUDA_DEVICE_ORDER=PCI_BUS_ID");
          assert.include(listed.split("\n"), "CUDA_CACHE_PATH=/nonexistent/data/cuda-cache");
          assert.include(listed.split("\n"), `CUDA_VISIBLE_DEVICES=${GPU_UUID}`);
          assert.include(
            listed.split("\n"),
            "MESA_SHADER_CACHE_DIR=/nonexistent/data/mesa-shader-cache",
          );
          assert.notInclude(names, "LAR_SERVICE_API_KEY");
          assert.isTrue(names.every((name) => !name.includes("KEY") && !name.includes("SECRET")));
        }),
    );
  });

  layer(nodeLayer)((tools) => {
    tools.effect("hands a tool its arguments exactly as given", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;
        const args = ["-x", "a b", `it's "quoted"`, "--", "$HOME", "*", "", "-c"];

        const echoed = yield* service.ffmpeg([
          "-e",
          "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
          "--",
          ...args,
        ]);

        assert.strictEqual(echoed, JSON.stringify(args));
      }),
    );

    tools.effect("reports a failed tool's exit code and standard error", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;

        const failure = yield* service
          .ffmpeg([
            "-e",
            "process.stderr.write(`no decoder for ${process.argv[1]}`); process.exit(3)",
            "--",
            "/media/films/a b.mkv",
          ])
          .pipe(Effect.flip);

        assert.strictEqual(failure.exitCode, 3);
        assert.strictEqual(failure.stderr, "no decoder for <path>");
      }),
    );

    tools.effect("replaces a path that reaches standard error in pieces", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;

        const failure = yield* service
          .ffmpeg([
            "-e",
            [
              "const path = process.argv[1];",
              "process.stderr.write(`Error opening input file ${path.slice(0, 2000)}`);",
              "setTimeout(() => {",
              "  process.stderr.write(`${path.slice(2000)}.\\n`);",
              "  process.exit(1);",
              "}, 50);",
            ].join(" "),
            "--",
            LONG_PATH,
          ])
          .pipe(Effect.flip);

        assert.strictEqual(failure.stderrHead, "Error opening input file <path>.\n");
        assert.strictEqual(failure.stderr, "Error opening input file <path>.\n");
      }),
    );
  });

  describe.skipIf(!hasFfmpeg)("over ffmpeg", () => {
    layer(ffmpegLayer)((tools) => {
      tools.effect("keeps no part of a path longer than the start of standard error it keeps", () =>
        Effect.gen(function* () {
          const service = yield* MediaTools.Service;

          const failure = yield* service
            .ffmpeg(["-hide_banner", "-nostdin", "-i", LONG_PATH, "-f", "null", "-"])
            .pipe(Effect.flip);

          assert.isAbove(LONG_PATH.length, 2048);
          assert.include(failure.stderrHead, "<path>");

          for (const text of [failure.stderrHead, failure.stderr, failure.message]) {
            assert.notInclude(text, "private-folder");
            assert.notInclude(text, "xxxxxxxx");
          }
        }),
      );
    });
  });

  layer(nodeProbeLayer, { excludeTestServices: true })((tools) => {
    tools.effect("stops ffprobe once what it wrote is enough, and returns what it wrote", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;
        const args = writesTwice("one frame", "another", 0);
        const started = Date.now();

        const written = yield* service.ffprobeUntil(args, (stdout) => stdout.includes("frame"));

        assert.strictEqual(written, "one frame");
        assert.isBelow(Date.now() - started, 10_000);
        assert.isFalse(yield* running(args), "stopped");
      }),
    );

    tools.effect("returns all ffprobe wrote when it exits first, and fails as it does", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;

        const whole = yield* service.ffprobeUntil(
          [
            "-e",
            "process.stdout.write('header'); setTimeout(() => process.stdout.write(' end'), 50)",
          ],
          (stdout) => stdout.includes("frame"),
        );

        const failure = yield* service
          .ffprobeUntil(
            ["-e", "process.stderr.write('no such file'); process.exit(1)"],
            () => false,
          )
          .pipe(Effect.flip);

        assert.strictEqual(whole, "header end");
        assert.strictEqual(failure.exitCode, 1);
        assert.strictEqual(failure.stderr, "no such file");
      }),
    );

    tools.effect("returns what a photo run printed, in the folder it was given", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

        const printed = yield* service.photoTool(
          "ffprobe",
          ["-e", "process.stdout.write(process.cwd()); process.stderr.write('a warning')"],
          { timeout: Duration.seconds(30), memoryKib: PHOTO_MEMORY_KIB, folder },
        );

        assert.deepStrictEqual(printed, { stdout: folder, stderr: "a warning" });
      }),
    );

    tools.effect("ends a photo run that prints more than it may", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;

        const failure = yield* service
          .photoTool(
            "ffprobe",
            [
              "-e",
              "process.stdout.write('x'.repeat(5 * 1024 * 1024)); setTimeout(() => {}, 60000)",
            ],
            { timeout: Duration.seconds(30), memoryKib: PHOTO_MEMORY_KIB },
          )
          .pipe(Effect.flip);

        assert.include(failure.stderr, "printed more than");
      }),
    );

    tools.effect.skipIf(process.platform !== "linux")(
      "refuses a photo run more memory than it may have",
      () =>
        Effect.gen(function* () {
          const service = yield* MediaTools.Service;
          const allocate = ["-e", "process.stdout.write(String(Buffer.alloc(3e9).length))"];
          const timeout = Duration.seconds(30);

          const failure = yield* service
            .photoTool("ffprobe", allocate, { timeout, memoryKib: PHOTO_MEMORY_KIB })
            .pipe(Effect.flip);

          assert.notStrictEqual(failure.exitCode, 0);

          const { stdout } = yield* service.photoTool("ffprobe", allocate, {
            timeout,
            memoryKib: 4 * PHOTO_MEMORY_KIB,
          });

          assert.strictEqual(stdout, "3000000000");
        }),
    );
  });

  layer(hangingLayer, { excludeTestServices: true })((tools) => {
    tools.effect("kills a run that outlives its timeout", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;
        const marker = ["86399.25"];
        const exit = yield* service.ffmpeg(marker).pipe(Effect.exit);

        assert.isTrue(Exit.isFailure(exit));
        assert.include(String(exit), "timed out after 1 seconds");

        const shorter = yield* service
          .ffmpeg(["86399.5"], { timeout: Duration.millis(200) })
          .pipe(Effect.exit);

        assert.isTrue(Exit.isFailure(shorter));
        assert.isFalse(yield* running(marker));
      }),
    );

    tools.effect("closing a run's scope kills its tool and returns once it has exited", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;
        const marker = ["86398.75"];
        const scope = yield* Scope.make();

        yield* service.startFfmpeg(marker).pipe(Scope.provide(scope));
        assert.isTrue(yield* running(marker), "the run's tool is running");

        yield* Scope.close(scope, Exit.void);
        assert.isFalse(yield* running(marker), "the tool is gone when the close returns");
      }),
    );

    tools.effect("lets background work run past the probe timeout", () =>
      Effect.gen(function* () {
        const service = yield* MediaTools.Service;

        assert.isTrue(Exit.isSuccess(yield* service.ffmpegInBackground(["1.5"]).pipe(Effect.exit)));
      }),
    );
  });
});
