import { join } from "node:path";

import * as FakeConvex from "@lar-media/sdk/testing/fake-convex";
import { jwtExpiringAt, Reply } from "@lar-media/sdk/testing/fake-convex";
import { Effect } from "effect";
import { afterAll, describe, expect, it } from "vitest";

import packageJson from "../package.json" with { type: "json" };
import { ExitCode } from "./cli-errors";
import { writePrivateFile } from "./files";
import { makeTempDir, removeDir } from "./testing/process";
import type { CliRun } from "./testing/run-cli";
import { runInProcess, stderrRecords } from "./testing/run-cli";

const home = await makeTempDir("lar-release-test-");

afterAll(() => removeDir(home));

let homes = 0;

const CLI = packageJson.version;

const [major = 0, minor = 0, patch = 0] = CLI.split(/[.-]/u).map(Number);

/** A newer minor release than this CLI's. */
const NEWER_MINOR = `${String(major)}.${String(minor + 1)}.0`;

/** An older minor release than this CLI's. */
const OLDER_MINOR = `${String(major)}.${String(minor - 1)}.0`;

/** Another patch of this CLI's minor release. */
const NEXT_PATCH = `${String(major)}.${String(minor)}.${String(patch + 1)}`;

const serverAt = (version: string): Reply =>
  Reply.Success({ value: { name: "Lar", version, hasOwner: true } });

const SEARCH = ["movies", "titles", "search", "alien"];

/**
 * Runs `argv` signed in to a fake core whose `core.server.info` answers with `info`, and whose
 * title search answers `search`.
 */
const runAgainst = (
  argv: ReadonlyArray<string>,
  info: Reply | Effect.Effect<Reply>,
  search: Reply = Reply.Success({ value: [] }),
): Promise<CliRun> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* FakeConvex.make;

        homes += 1;
        const dir = join(home, String(homes));

        yield* Effect.promise(() =>
          writePrivateFile(
            join(dir, "lar", "sessions", "default.json"),
            JSON.stringify({
              url: fake.url,
              session: {
                token: jwtExpiringAt(Date.now() + 3_600_000, "user-1|session-1"),
                refreshToken: "refresh-1",
              },
            }),
          ),
        );
        yield* fake.handle("core/server:info", () =>
          Effect.isEffect(info) ? info : Effect.succeed(info),
        );
        yield* fake.reply("movies/titles:search", search);

        return yield* Effect.promise(() => runInProcess(argv, { XDG_CONFIG_HOME: dir, HOME: dir }));
      }),
    ),
  );

describe("the server's release", () => {
  it("asks to update the CLI when the server runs a newer minor release, after the output", async () => {
    const run = await runAgainst(SEARCH, serverAt(NEWER_MINOR));

    expect(run).toStrictEqual({
      code: ExitCode.ok,
      stdout: "[]",
      stderr: JSON.stringify({
        warning: {
          code: "update_cli",
          message: `The server runs Lar ${NEWER_MINOR} and this CLI ${CLI}. Update the CLI.`,
        },
      }),
    });
  });

  it("asks to update the server when it runs an older minor release, in a sentence with --human", async () => {
    const run = await runAgainst(["--human", ...SEARCH], serverAt(OLDER_MINOR));

    expect([run.code, run.stderr]).toStrictEqual([
      ExitCode.ok,
      `lar: The server runs Lar ${OLDER_MINOR} and this CLI ${CLI}. Update Lar on the server.`,
    ]);
  });

  it("says nothing while the server runs the same minor release", async () => {
    const runs = await Promise.all([
      runAgainst(SEARCH, serverAt(NEXT_PATCH)),
      runAgainst(SEARCH, serverAt(CLI)),
    ]);

    expect(runs.map(({ code, stderr }) => [code, stderr])).toStrictEqual([
      [ExitCode.ok, ""],
      [ExitCode.ok, ""],
    ]);
  });

  it("says nothing when the release can't be read, and keeps the command's exit code", async () => {
    const runs = await Promise.all([
      runAgainst(SEARCH, Reply.Crash({ message: "boom" })),
      runAgainst(SEARCH, Reply.Drop()),
      runAgainst(SEARCH, serverAt("latest")),
    ]);

    expect(runs.map(({ code, stdout, stderr }) => [code, stdout, stderr])).toStrictEqual([
      [ExitCode.ok, "[]", ""],
      [ExitCode.ok, "[]", ""],
      [ExitCode.ok, "[]", ""],
    ]);
  });

  it("follows a failed command's error with the warning, keeping its exit code", async () => {
    const run = await runAgainst(
      SEARCH,
      serverAt(NEWER_MINOR),
      Reply.Failure({ code: "not_found", message: "No such title" }),
    );

    expect(run.code).toBe(ExitCode.notFound);
    expect(stderrRecords(run.stderr)).toMatchObject([
      { error: { code: "not_found" } },
      { warning: { code: "update_cli" } },
    ]);
  });

  it("waits at most a second for the release once the command ends", async () => {
    const started = Date.now();

    const run = await runAgainst(
      SEARCH,
      Effect.as(Effect.sleep("10 seconds"), serverAt(NEWER_MINOR)),
    );

    expect([run.code, run.stdout, run.stderr]).toStrictEqual([ExitCode.ok, "[]", ""]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
