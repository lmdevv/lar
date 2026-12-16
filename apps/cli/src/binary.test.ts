import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";

import type { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ExitCode } from "./cli-errors";
import { withMediaService } from "./testing/media-service";
import {
  buildCli,
  makeTempDir,
  removeDir,
  runCli,
  runSdkScript,
  startCli,
} from "./testing/process";
import { stderrRecords } from "./testing/run-cli";

let home = "";

beforeAll(async () => {
  buildCli();
  home = await makeTempDir("lar-cli-binary-");
}, 60_000);

afterAll(() => removeDir(home));

const jwtExpiringAt = (epochSeconds: number): string =>
  [{ alg: "none" }, { exp: epochSeconds, sub: "user" }]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .concat("fake")
    .join(".");

const convexAnswer = (response: ServerResponse, value: Schema.Json): void => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ status: "success", value, logLines: [] }));
};

const convexRefusal = (response: ServerResponse): void => {
  const failure = { code: "expired", message: "Device code expired" };

  response.writeHead(560, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      status: "error",
      errorMessage: failure.message,
      errorData: failure,
      logLines: [],
    }),
  );
};

const RENEWED = jwtExpiringAt(4_102_444_800);

const sessionFile = (dir: string): string => join(dir, "lar", "sessions", "default.json");

const writeProfile = (dir: string, profile: Schema.Json): void => {
  mkdirSync(join(dir, "lar", "sessions"), { recursive: true });
  writeFileSync(sessionFile(dir), JSON.stringify(profile));
};

const afterFailedSave = (
  name: string,
  answer: (response: ServerResponse) => void,
  flags: ReadonlyArray<string> = [],
) => {
  const signedIn = join(home, name);

  return withMediaService(
    (request, response) => {
      request.resume().on("end", () => {
        if (request.url === "/api/action") {
          // A directory in the file's place: saving the renewed session fails.
          rmSync(sessionFile(signedIn));
          mkdirSync(sessionFile(signedIn));
          convexAnswer(response, { tokens: { token: RENEWED, refreshToken: "refresh-renewed" } });
        } else answer(response);
      });
    },
    (url) => {
      writeProfile(signedIn, {
        url,
        session: { token: jwtExpiringAt(1_000_000_000), refreshToken: "refresh-home" },
      });

      return runCli(["auth", "sessions", "current", ...flags], {
        XDG_CONFIG_HOME: signedIn,
        HOME: signedIn,
      });
    },
  );
};

const SESSION = {
  userId: "users:1",
  username: "ana",
  displayName: null,
  role: "owner",
  sessionId: "authSessions:1",
  kind: "password",
  scopes: ["account"],
  device: null,
  internet: false,
};

it("runs a media command from the SDK with the CLI profile and its separate media URL", async () => {
  const dir = join(home, "sdk");
  const seen: Array<string | undefined> = [];

  const result = await withMediaService(
    (request, response) => {
      seen.push(request.url, request.headers.authorization);
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end("[]");
    },
    (mediaUrl) => {
      writeProfile(dir, {
        url: "http://127.0.0.1:9",
        mediaUrl,
        session: { token: RENEWED, refreshToken: "refresh" },
      });

      return runSdkScript(
        `
        import { withLar } from "@lmdevv/lar/sdk";
        const sessions = await withLar(lar => lar.media.run("diagnostics.sessions", {}));
        console.log(JSON.stringify(sessions));
      `,
        { XDG_CONFIG_HOME: dir },
      );
    },
  );

  expect(result.trim()).toBe("[]");
  expect(seen).toEqual(["/api/diagnostics/sessions", `Bearer ${RENEWED}`]);
});

describe("the lar binary", () => {
  it("rejects an empty secret on stdin before connecting", async () => {
    const run = await runCli(
      ["admin", "reset-password", "ana"],
      {
        XDG_CONFIG_HOME: home,
        HOME: home,
        LAR_CORE_URL: "http://127.0.0.1:9",
        LAR_CORE_ADMIN_KEY: "admin-key",
      },
      " \n",
    );

    expect(run.code, run.stderr).toBe(ExitCode.usage);
    expect(run.stderr).toContain("on stdin is empty");
  });

  it(
    "runs a command whose only secret is optional without waiting on an open stdin",
    { timeout: 20_000 },
    async () => {
      const signedIn = join(home, "open-stdin");
      const enrolled = { deviceId: "devices:1", device: "dv_1.secret", joinSequence: 1 };

      mkdirSync(join(signedIn, "lar", "sessions"), { recursive: true });

      const run = await withMediaService(
        (request, response) => {
          request.resume().on("end", () => {
            convexAnswer(response, enrolled);
          });
        },
        async (url) => {
          writeFileSync(
            join(signedIn, "lar", "sessions", "default.json"),
            JSON.stringify({
              url,
              session: { token: RENEWED, refreshToken: "refresh-1" },
            }),
          );

          const running = startCli(
            ["auth", "registry", "enroll", "--name", "Laptop"],
            { XDG_CONFIG_HOME: signedIn, HOME: signedIn, LAR_CORE_URL: url },
            null,
          );

          const timedOut = setTimeout(() => running.child.kill(), 10_000);

          try {
            return await running.done;
          } finally {
            clearTimeout(timedOut);
          }
        },
      );

      expect(run.code, run.stderr).toBe(ExitCode.ok);
      expect(JSON.parse(run.stdout)).toStrictEqual(enrolled);
    },
  );

  it("rejects a secret variable that is set but empty, without reading stdin", async () => {
    const env = { XDG_CONFIG_HOME: home, HOME: home };

    const runs = await Promise.all([
      runCli(
        ["admin", "reset-password", "ana"],
        {
          ...env,
          LAR_CORE_URL: "http://127.0.0.1:9",
          LAR_CORE_ADMIN_KEY: "admin-key",
          LAR_ARG_PASSWORD: "",
        },
        "password\n",
      ),
      runCli(
        ["auth", "login", "--server", "http://127.0.0.1:9", "--username", "ana"],
        { ...env, LAR_PASSWORD: " " },
        "password\n",
      ),
    ]);

    for (const run of runs) {
      expect(run.code, run.stderr).toBe(ExitCode.usage);
      expect(run.stderr).toContain("is set but empty");
    }
  });

  it("ends quietly when the reader of its output stops early, as `lar logs | head` does", async () => {
    const signedIn = join(home, "signed-in");

    const record = {
      message: "Stream.started",
      level: "INFO",
      timestamp: "2026-10-21T20:01:02.123Z",
      annotations: {},
      spans: {},
    };

    writeProfile(signedIn, {
      url: "http://127.0.0.1:9",
      session: { token: RENEWED, refreshToken: "refresh-home" },
    });

    const runs = await withMediaService(
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            records: Array.from({ length: 5000 }, () => record),
            truncated: false,
            unavailableSince: null,
          }),
        );
      },
      (mediaUrl) =>
        Promise.all(
          [[], ["--human"]].map((format) => {
            const running = startCli(["logs", "--limit", "5000", ...format], {
              XDG_CONFIG_HOME: signedIn,
              HOME: signedIn,
              LAR_SERVER_URL: mediaUrl,
            });

            running.child.stdout.once("data", () => running.child.stdout.destroy());

            return running.done;
          }),
        ),
    );

    for (const run of runs) {
      expect(run.stderr).not.toContain("EPIPE");
      expect(run.code, run.stderr).toBe(ExitCode.ok);
    }
  });

  it("takes an import source's credentials as JSON from the environment or stdin, never the command line", async () => {
    const signedIn = join(home, "importer");
    const sent: Array<unknown> = [];

    writeProfile(signedIn, {
      url: "http://127.0.0.1:9",
      session: { token: RENEWED, refreshToken: "refresh-home" },
    });

    const runs = await withMediaService(
      (request, response) => {
        let body = "";

        request.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        request.on("end", () => {
          sent.push(JSON.parse(body));
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ status: "failed", reason: "unreachable", message: "No answer" }),
          );
        });
      },
      (mediaUrl) => {
        const env = { XDG_CONFIG_HOME: signedIn, HOME: signedIn, LAR_SERVER_URL: mediaUrl };
        const connect = ["call", "media.imports.connect", "--source", "jellyfin"];
        const url = ["--url", "http://nas.local:8096"];

        return Promise.all([
          runCli([...connect, ...url], {
            ...env,
            LAR_ARG_CREDENTIALS: '{"kind":"token","token":"tok-1"}',
          }),
          runCli([...connect, ...url], env, '{"kind":"token","token":"tok-stdin"}'),
          runCli(
            [
              ...connect,
              "--json",
              '{"url":"http://nas.local:8096","credentials":{"kind":"token","token":"tok-2"}}',
            ],
            env,
          ),
          runCli([...connect, ...url, "--credentials", '{"kind":"token","token":"tok-3"}'], env),
          runCli([...connect, ...url], { ...env, LAR_ARG_CREDENTIALS: "tok-4" }),
        ]);
      },
    );

    const [fromEnvironment, fromStdin, inJson, asFlag, notJson] = runs;

    expect([fromEnvironment.code, fromStdin.code], fromEnvironment.stderr).toEqual([
      ExitCode.ok,
      ExitCode.ok,
    ]);
    expect(sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ credentials: { kind: "token", token: "tok-1" } }),
        expect.objectContaining({ credentials: { kind: "token", token: "tok-stdin" } }),
      ]),
    );
    expect(sent).toHaveLength(2);
    expect([inJson.code, asFlag.code, notJson.code]).toEqual([
      ExitCode.usage,
      ExitCode.usage,
      ExitCode.usage,
    ]);
    expect(inJson.stderr).toContain("Pass credentials in LAR_ARG_CREDENTIALS or on stdin");
    expect(notJson.stderr).toContain("is not JSON");
  });

  it("keeps a secret's character whole when stdin splits it across two chunks", async () => {
    const signedIn = join(home, "chunked");
    const sent: Array<unknown> = [];

    writeProfile(signedIn, {
      url: "http://127.0.0.1:9",
      session: { token: RENEWED, refreshToken: "refresh-home" },
    });

    const run = await withMediaService(
      (request, response) => {
        let body = "";

        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          sent.push(JSON.parse(body));
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ status: "failed", reason: "unreachable", message: "No answer" }),
          );
        });
      },
      async (mediaUrl) => {
        const running = startCli(
          [
            "call",
            "media.imports.connect",
            "--source",
            "jellyfin",
            "--url",
            "http://nas.local:8096",
          ],
          { XDG_CONFIG_HOME: signedIn, HOME: signedIn, LAR_SERVER_URL: mediaUrl },
          null,
        );

        const bytes = Buffer.from('{"kind":"token","token":"tok-é"}', "utf8");
        const middle = bytes.indexOf(0xc3) + 1;

        running.child.stdin.write(bytes.subarray(0, middle));
        await new Promise((resolve) => setTimeout(resolve, 200));
        running.child.stdin.end(bytes.subarray(middle));

        return running.done;
      },
    );

    expect(run.code, run.stderr).toBe(ExitCode.ok);
    expect(sent).toStrictEqual([
      expect.objectContaining({ credentials: { kind: "token", token: "tok-é" } }),
    ]);
  });

  it("keeps stdout pure JSON when the SDK warns, printing the warning on stderr as NDJSON", async () => {
    const run = await afterFailedSave("warns", (response) => convexAnswer(response, SESSION));

    expect(run.code, run.stderr).toBe(ExitCode.ok);
    expect(JSON.parse(run.stdout)).toStrictEqual(SESSION);
    expect(stderrRecords(run.stderr)).toMatchObject([
      { level: "WARN", message: "Auth.tokenStorageFailed", annotations: { operation: "save" } },
    ]);
    expect(run.stderr).not.toContain(RENEWED);
    expect(run.stderr).not.toContain("refresh-renewed");
  });

  it("keeps stderr NDJSON when the SDK warns before the command fails", async () => {
    const run = await afterFailedSave("warns-then-fails", convexRefusal);

    expect(run.code, run.stderr).toBe(ExitCode.expired);
    expect(run.stdout).toBe("");
    expect(stderrRecords(run.stderr)).toMatchObject([
      { level: "WARN", message: "Auth.tokenStorageFailed" },
      { error: { code: "expired", message: "Device code expired" } },
    ]);
  });

  it("prints the warning and the failure as text with --human", async () => {
    const run = await afterFailedSave("warns-for-people", convexRefusal, ["--human"]);

    expect(run.code, run.stderr).toBe(ExitCode.expired);
    expect(run.stderr).toMatch(/WARN\s+Auth\.tokenStorageFailed operation=save/u);
    expect(run.stderr).toContain("lar: Device code expired");
  });
});
