import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { BackupId } from "@lar-media/contracts/ids";
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Path,
  Schedule,
} from "effect";

import { testConfigLayer } from "../testing/test-config.ts";
import * as Backups from "./backups.ts";
import * as ConvexCli from "./convex-cli.ts";

// Stands in for the Convex CLI: notes what it is asked for, refuses the call that `refused` names,
// and holds an import until `finish` is there, as the real one waits for Convex, or until the test's
// folder is gone.
const fakeCli = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const [command, name] = process.argv.slice(2);
const call = command === "run" ? name : command;
appendFileSync("calls", call + "\\n");
if (existsSync("refused") && readFileSync("refused", "utf8") === call) {
  console.error("refused " + call);
  process.exit(1);
}
if (command === "import") {
  const ended = () => existsSync("finish") || !existsSync("calls");
  const wait = setInterval(() => ended() && clearInterval(wait), 20);
}
`;

const ARCHIVE = "media-manual-2026-01-02T03-00-00-000Z.zip";

/** What a restore asks of the Convex CLI, in order. */
const STEPS = ["import", "core/maintenance:settleRestoredJobs", "core/maintenance:endAllSessions"];

const BACKUP = BackupId.make("backup");

/** Backups in folders of their own, whose table names `ARCHIVE` once `found` lets it. */
const backupsIn = Effect.fnUntraced(function* (found: Effect.Effect<void> = Effect.void) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "media-backups-" });
  const backendDir = path.join(root, "backend");
  const backupDir = path.join(root, "backups");
  const bin = path.join(backendDir, "node_modules", "convex", "bin");
  const listed: Array<ReadonlyArray<string>> = [];

  yield* fs.makeDirectory(bin, { recursive: true });
  yield* fs.makeDirectory(backupDir);
  yield* fs.writeFileString(path.join(bin, "main.js"), fakeCli);
  yield* fs.writeFileString(path.join(backupDir, ARCHIVE), "an archive");

  const catalog = Layer.succeed(
    Backups.Catalog,
    Backups.Catalog.of({
      sync: (archives) =>
        Effect.sync(() => {
          listed.push(archives.map(({ fileName }) => fileName));
        }),
      fileOf: () => found.pipe(Effect.as({ fileName: ARCHIVE })),
    }),
  );

  const built = yield* Layer.build(
    Backups.layer.pipe(
      Layer.provide([ConvexCli.layer, catalog]),
      Layer.provide(
        testConfigLayer({
          BACKUP_DIR: backupDir,
          CONVEX_SELF_HOSTED_ADMIN_KEY: "convex-self-hosted|secret",
          CONVEX_BACKEND_DIR: backendDir,
          CONVEX_URL: "http://127.0.0.1:3210",
        }),
      ),
    ),
  );

  const calls = fs.readFileString(path.join(backendDir, "calls")).pipe(
    Effect.map((text) => text.trimEnd().split("\n")),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );

  return {
    backups: Context.get(built, Backups.Service),
    calls,
    listed,
    importing: calls.pipe(
      Effect.repeat({
        until: (made) => made.includes("import"),
        schedule: Schedule.spaced("20 millis"),
      }),
    ),
    finishImport: fs.writeFileString(path.join(backendDir, "finish"), ""),
    refuse: (call: string) => fs.writeFileString(path.join(backendDir, "refused"), call),
  };
});

describe("a restore", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("runs to its end once its import started, though whoever asked for it leaves", () =>
      Effect.gen(function* () {
        const { backups, calls, listed, importing, finishImport } = yield* backupsIn();
        const restoring = yield* Effect.forkChild(backups.restore(BACKUP));

        yield* importing;

        // Sent at once, where a fiber that interrupts it may not have run by the next line.
        restoring.interruptUnsafe();

        const second = yield* Effect.flip(backups.restore(BACKUP));

        assert.include(second.message, "Backup busy");
        assert.deepStrictEqual(yield* calls, ["import"]);

        yield* finishImport;
        yield* Fiber.await(restoring);

        assert.deepStrictEqual(yield* calls, STEPS);
        assert.deepStrictEqual(listed, [[ARCHIVE]]);
      }),
    );

    it.effect.each(STEPS)("says in the log why it failed at %s", (step) =>
      Effect.gen(function* () {
        const { backups, finishImport, refuse } = yield* backupsIn();
        const logged: Array<string> = [];

        const capture = Logger.map(Logger.formatJson, (line) => {
          logged.push(line);
        });

        const loggers = yield* Layer.build(Logger.layer([capture]));

        yield* finishImport;
        yield* refuse(step);
        yield* Effect.flip(backups.restore(BACKUP)).pipe(Effect.provideContext(loggers));

        assert.lengthOf(logged, 2);
        assert.include(logged[0], "Backups.restore_started");
        assert.include(logged[1], "Backups.restore_failed");
        assert.include(logged[1], `refused ${step}`);
        assert.include(logged[1], ARCHIVE);
      }),
    );

    it.effect("is given up by whoever leaves before its import", () =>
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();

        const { backups, calls } = yield* backupsIn(
          Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
        );

        const restoring = yield* Effect.forkChild(backups.restore(BACKUP));

        yield* Deferred.await(asked);
        yield* Fiber.interrupt(restoring);

        assert.deepStrictEqual(yield* calls, []);
      }),
    );
  });
});
