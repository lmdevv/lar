import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Clock, Context, Effect, Fiber, FileSystem, Layer, Path, Schedule } from "effect";
import { TestClock } from "effect/testing";

import { testConfigLayer } from "../testing/test-config.ts";
import * as ConvexCli from "./convex-cli.ts";

const ADMIN_KEY = "convex-self-hosted|secret";

// Stands in for the Convex CLI: `run <name> <json>` picks what it does.
const fakeCli = `import { writeFileSync } from "node:fs";
const [, name, json] = process.argv.slice(2);
const args = JSON.parse(json);
if (name === "environment") {
  process.stdout.write(JSON.stringify({ cwd: process.cwd(), names: Object.keys(process.env).sort() }) + "\\n");
} else if (name === "fail") {
  process.stderr.write("rejected " + process.env.CONVEX_SELF_HOSTED_ADMIN_KEY);
  process.exit(2);
} else {
  process.on("SIGTERM", () => writeFileSync(args.pidFile + ".term", "received"));
  writeFileSync(args.pidFile, String(process.pid));
  setInterval(() => {}, 60_000);
}
`;

/** The CLI layer over a backend folder holding the stand-in. */
const cliIn = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const backendDir = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "media-convex-cli-" }),
  );

  const bin = path.join(backendDir, "node_modules", "convex", "bin");

  yield* fs.makeDirectory(bin, { recursive: true });
  yield* fs.writeFileString(path.join(bin, "main.js"), fakeCli);

  const built = yield* Layer.build(
    ConvexCli.layer.pipe(
      Layer.provide(
        testConfigLayer({
          CONVEX_SELF_HOSTED_ADMIN_KEY: ADMIN_KEY,
          CONVEX_BACKEND_DIR: backendDir,
          CONVEX_URL: "http://127.0.0.1:3210",
        }),
      ),
    ),
  );

  return { cli: Context.get(built, ConvexCli.Service), backendDir };
});

const gone = (pid: number) =>
  FileSystem.FileSystem.use((fs) => fs.exists(`/proc/${String(pid)}`)).pipe(
    Effect.map((exists) => !exists),
  );

/** The text of `file` once it holds some. */
const onceWritten = (file: string) =>
  FileSystem.FileSystem.use((fs) => fs.readFileString(file)).pipe(
    Effect.filterOrFail(
      (text) => text !== "",
      () => `${file} is still empty`,
    ),
    Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 }),
  );

describe.skipIf(process.platform !== "linux")("Convex CLI", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("runs in the backend folder with only its URL and admin key", () =>
      Effect.gen(function* () {
        const { cli, backendDir } = yield* cliIn();

        assert.strictEqual(
          yield* cli.run("environment", {}),
          JSON.stringify({
            cwd: backendDir,
            names: ["CONVEX_SELF_HOSTED_ADMIN_KEY", "CONVEX_SELF_HOSTED_URL"],
          }),
        );
      }),
    );

    it.effect("reports a failed command's exit code and output with the admin key redacted", () =>
      Effect.gen(function* () {
        const { cli } = yield* cliIn();
        const error = yield* Effect.flip(cli.run("fail", {}));

        assert.strictEqual(
          error.message,
          "Convex CLI failed: run exited with 2: rejected <redacted>",
        );
      }),
    );

    it.effect(
      "a CLI that ignores SIGTERM is killed five seconds into the cancel",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const clock = yield* TestClock.make();
          const { cli, backendDir } = yield* cliIn();
          const pidFile = path.join(backendDir, "cli.pid");

          const run = yield* Effect.forkChild(
            cli.run("hang", { pidFile }).pipe(Effect.provideService(Clock.Clock, clock)),
          );

          const pid = Number(yield* onceWritten(pidFile));
          const cancel = yield* Effect.forkChild(Fiber.interrupt(run));

          yield* onceWritten(`${pidFile}.term`);

          yield* clock.adjust(4999);
          yield* Effect.sleep("200 millis");
          assert.isFalse(yield* gone(pid), "the CLI keeps its five seconds");

          yield* clock.adjust(1);
          yield* Fiber.join(cancel);
          assert.isTrue(yield* gone(pid), "the CLI is gone once cancelled");
        }),
      20_000,
    );
  });
});
