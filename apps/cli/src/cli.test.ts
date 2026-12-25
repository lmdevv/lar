import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { jwtExpiringAt } from "@lar-media/sdk/testing/fake-convex";
import { afterAll, describe, expect, it } from "vitest";

import packageJson from "../package.json" with { type: "json" };

import { ExitCode } from "./cli-errors";
import { coreEntries } from "./core/routes";
import { generatedCommands } from "./generated/commands";
import { withMediaService } from "./testing/media-service";
import type { CliRun } from "./testing/run-cli";
import { runInProcess, stderrRecords } from "./testing/run-cli";

const home = mkdtempSync(join(tmpdir(), "lar-cli-test-"));

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

const env = { XDG_CONFIG_HOME: home, HOME: home };

const lar = (...argv: ReadonlyArray<string>) => runInProcess(argv, env);

/** A home whose `home` profile holds a session for the core at `url`, as `lar auth login` saves it. */
const storedHome = (url: string) => {
  const dir = mkdtempSync(join(tmpdir(), "media-stored-home-"));
  const path = join(dir, "lar", "sessions", "home.json");

  const stored = `${JSON.stringify({
    url,
    session: {
      token: jwtExpiringAt(Date.now() + 3_600_000, "user-1|session-1"),
      refreshToken: "refresh-home",
    },
  })}\n`;

  mkdirSync(join(dir, "lar", "sessions"), { recursive: true });
  writeFileSync(path, stored);

  return { home: dir, path, stored };
};

describe("the lar command", () => {
  it("prints help and the version", async () => {
    const help = await lar("--help");

    expect(help.code).toBe(ExitCode.ok);
    expect(help.stdout).toContain("Usage: lar <group> <command> [flags]");
    expect((await lar("--version")).stdout).toBe(packageJson.version);
  });

  it("answers --help for every command and the troubleshooting ones", async () => {
    const runs = await Promise.all([
      ...coreEntries.map((entry) => lar(...entry.command.path.split(" "), "--help")),
      lar("logs", "--help"),
      lar("diagnostics", "playback", "--help"),
      lar("diagnostics", "sessions", "--help"),
      lar("diagnostics", "device", "--help"),
      lar("diagnostics"),
    ]);

    for (const run of runs) {
      expect(run.code, run.stderr).toBe(ExitCode.ok);
      expect(run.stdout).toContain("Usage: lar");
    }
  });

  it("reports unknown commands as usage errors with suggestions", async () => {
    const [close, flag, typo, unknown] = await Promise.all([
      lar("mov"),
      lar("--json"),
      lar("diagnostics", "sesions"),
      lar("search", "Sintel"),
    ]);

    expect(unknown.code).toBe(ExitCode.usage);
    expect(JSON.parse(unknown.stderr)).toStrictEqual({
      error: { code: "usage", message: 'Unknown command "search Sintel"' },
    });

    expect(close.code).toBe(ExitCode.usage);
    expect(close.stderr).toContain("did you mean movies");
    expect(JSON.parse(flag.stderr)).toStrictEqual({
      error: { code: "usage", message: 'Unknown command "--json"' },
    });
    expect(typo.code).toBe(ExitCode.usage);
    expect(typo.stderr).toContain('Unknown command \\"diagnostics sesions\\"');
  });

  it("names the groups that hold a command typed without its group", async () => {
    const cases = {
      "titles list": "lar movies titles list",
      "titles get Sintel": "lar movies titles get",
      history: "lar movies history, lar music history",
    };

    const runs = await Promise.all(
      Object.entries(cases).map(async ([typed, meant]) => ({
        typed,
        meant,
        run: await lar(...typed.split(" ")),
      })),
    );

    for (const { typed, meant, run } of runs) {
      expect(run.code, typed).toBe(ExitCode.usage);
      expect(JSON.parse(run.stderr), typed).toStrictEqual({
        error: { code: "usage", message: `Unknown command "${typed}"; did you mean ${meant}?` },
      });
    }

    const human = await lar("--human", "titles", "list");

    expect(human.stderr).toContain("Run lar movies titles list --help.");
  });

  it("accepts camelCase words", async () => {
    const run = await lar("movies", "myList", "add", "--help");

    expect(run.code, run.stderr).toBe(ExitCode.ok);
    expect(run.stdout).toContain("Command movies.myList.add");
  });

  it("refuses a blank --version or --burn-subtitle, a wild --max-height, or an unknown --client, offline", async () => {
    const runs = await Promise.all([
      lar("movies", "stream", "Alien", "--version", ""),
      lar("movies", "stream", "Alien", "--version", "   "),
      lar("movies", "stream", "Alien", "--max-height", "9000"),
      lar("movies", "stream"),
      lar("movies", "stream", "Alien", "--burn-subtitle", " "),
      lar("movies", "stream", "Alien", "--client", "television"),
    ]);

    const [blank, , height, missing, subtitle, client] = runs;

    for (const run of runs) expect(run.code, run.stderr).toBe(ExitCode.usage);
    expect(blank.stderr).toContain("--version expects a version name or its number");
    expect(height.stderr).toContain("--max-height expects lines");
    expect(missing.stderr).toContain("needs a title name or ID");
    expect(subtitle.stderr).toContain("--burn-subtitle expects a subtitle track's ID");
    expect(client.stderr).toContain("--client expects desktop, hdr, sdr, hevc-hdr, or h264");
  });

  it("asks again for a printed stream as a stalled player on Auto, with no title or sign-in", async () => {
    const requests: Array<{ readonly url: string | undefined; readonly body: unknown }> = [];

    const answer = {
      mode: "transcode-software",
      url: "http://media.test/media/hls/BBBBBBBBBBBBBBBBBBBBBB/1/index.m3u8?ticket=ticket-1",
      streamId: "BBBBBBBBBBBBBBBBBBBBBB",
      generation: 1,
      startSeconds: 42,
      durationSeconds: 600,
      video: { codec: "h264", width: 1280, height: 720, dynamicRange: "sdr" },
      subtitles: [],
      expiresAt: Date.now() + 3_600_000,
      connection: { limit: 7_840_000, estimate: 11_200_000 },
    };

    await withMediaService(
      (request, response) => {
        let body = "";

        request.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        request.on("end", () => {
          requests.push({ url: request.url, body: JSON.parse(body) });
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(answer));
        });
      },
      async (url) => {
        const stream = `${url}/media/hls/AAAAAAAAAAAAAAAAAAAAAA/1/index.m3u8?ticket=ticket-1`;
        const run = await lar("movies", "stream", "--stalled", stream, "--from", "42", "--human");

        expect(run.code, run.stderr).toBe(ExitCode.ok);
        expect(requests).toMatchObject([
          {
            url: "/api/playback/negotiate",
            body: { token: "ticket-1", startSeconds: 42, connection: { stalled: true } },
          },
        ]);
        expect(run.stdout).toContain("(transcode-software, H.264, from 0:42)");
        expect(run.stdout).toContain("connection: within 7.8 Mb/s, estimated 11.2 Mb/s");
        expect(run.stdout).toContain(answer.url);
      },
    );

    const unusable = await lar("movies", "stream", "--stalled", "not a url");

    expect(unusable.code).toBe(ExitCode.usage);
    expect(unusable.stderr).toContain("--stalled expects a stream URL");
  });

  it("asks to sign in with lar auth login before calling the server", async () => {
    const runs = await Promise.all([
      lar("movies", "titles", "list"),
      lar("movies", "stream", "Alien"),
      lar("logs"),
    ]);

    for (const run of runs) {
      expect(run.code).toBe(ExitCode.unauthenticated);
      expect(JSON.parse(run.stderr)).toMatchObject({ error: { code: "not_logged_in" } });
      expect(run.stderr).toContain("lar auth login");
    }
  });

  it("takes a bare --json as JSON output, and --json with an object as the arguments", async () => {
    const [bare, beforeFlag, withHuman, args] = await Promise.all([
      lar("movies", "titles", "list", "--json"),
      lar("movies", "titles", "list", "--json", "--limit", "5"),
      lar("movies", "titles", "list", "--json", "--human"),
      lar("movies", "titles", "search", "--json", '{"query":"alien"}'),
    ]);

    for (const run of [bare, beforeFlag, args]) {
      expect(JSON.parse(run.stderr)).toMatchObject({ error: { code: "not_logged_in" } });
    }

    expect(withHuman.code).toBe(ExitCode.usage);
  });

  it("rejects an unreadable profile file with a config error", async () => {
    const bad = mkdtempSync(join(tmpdir(), "media-bad-config-"));

    mkdirSync(join(bad, "lar", "sessions"), { recursive: true });
    writeFileSync(join(bad, "lar", "sessions", "default.json"), "{not json");
    const run = await runInProcess(["movies", "titles", "list"], { XDG_CONFIG_HOME: bad });

    rmSync(bad, { recursive: true, force: true });
    expect(run.code).toBe(ExitCode.failed);
    expect(JSON.parse(run.stderr)).toMatchObject({ error: { code: "config_error" } });
  });

  it("reads the profile from --profile, then LAR_PROFILE, then default", async () => {
    const { home: stored, path } = storedHome("http://127.0.0.1:9");
    const before = readFileSync(path, "utf8");

    const runs = await Promise.all([
      runInProcess(["auth", "logout", "--profile", "home"], { XDG_CONFIG_HOME: stored }),
      runInProcess(["auth", "logout"], { XDG_CONFIG_HOME: stored, LAR_PROFILE: "other" }),
      runInProcess(["auth", "logout"], { XDG_CONFIG_HOME: stored }),
    ]);

    const after = readFileSync(path, "utf8");

    rmSync(stored, { recursive: true, force: true });
    const [flag, fromEnv, fallback] = runs;

    expect(JSON.parse(flag.stdout)).toMatchObject({ profile: "home", signedOut: true });
    expect(JSON.parse(fromEnv.stdout)).toMatchObject({ profile: "other", signedOut: false });
    expect(JSON.parse(fallback.stdout)).toMatchObject({ profile: "default", signedOut: false });
    expect(JSON.parse(before)).toHaveProperty("session");
    expect(JSON.parse(after)).toStrictEqual({ url: "http://127.0.0.1:9" });
  });

  it("lists every command as JSON with argument schemas", async () => {
    const run = await lar("commands");

    for (const command of generatedCommands) {
      expect(run.stdout).toContain(`"name": "${command.name}"`);
    }

    expect(run.stdout).toContain('"command": "lar movies stream"');
  });
});

const withSignedInMedia = (
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (signedIn: (...argv: ReadonlyArray<string>) => Promise<CliRun>) => Promise<void>,
) =>
  withMediaService(handler, async (mediaUrl) => {
    const { home: signedIn } = storedHome("http://127.0.0.1:9");

    try {
      await run((...argv) =>
        runInProcess(argv, {
          XDG_CONFIG_HOME: signedIn,
          LAR_PROFILE: "home",
          LAR_SERVER_URL: mediaUrl,
        }),
      );
    } finally {
      rmSync(signedIn, { recursive: true, force: true });
    }
  });

const hostile = "a\u001b[2Jb\u007fc\u0085d\u009be\u202ef\u2028g\u2066h\u200fi";

const REQUEST_ID = "4fad7a5c-9b6e-4c3d-8ebf-7a8b9cadbec5";

const hostileRecord = `${JSON.stringify({
  message: `Player.error ${hostile}`,
  level: "WARN",
  timestamp: "2026-10-21T20:01:02.123Z",
  annotations: { detail: hostile, [`key${hostile}`]: 1 },
  spans: {},
})}\n`;

const timeline = {
  sessionId: `session${hostile}`,
  app: "movies",
  firstSeenAt: Date.UTC(2026, 9, 21, 20),
  lastSeenAt: Date.UTC(2026, 9, 21, 20, 47),
  platform: "web",
  counts: {
    streams: 1,
    stalls: 0,
    stalledMs: 0,
    slowSegments: 0,
    failedRequests: 0,
    playerErrors: 1,
    recoveries: 0,
    slowFragments: 0,
    droppedFrames: 0,
  },
  drift: { status: "not-measured", reason: `No report ${hostile}` },
  missing: [`Gap ${hostile}`],
  truncated: false,
  entries: [
    {
      at: Date.UTC(2026, 9, 21, 20, 1),
      sessionId: `session${hostile}`,
      source: "player",
      kind: "player-error",
      level: "WARN",
      streamId: null,
      summary: `Player said ${hostile}`,
      details: { detail: hostile },
    },
  ],
};

const sessionList = [
  {
    sessionId: `session${hostile}`,
    userId: null,
    firstSeenAt: Date.UTC(2026, 9, 21, 20),
    lastSeenAt: Date.UTC(2026, 9, 21, 20, 47),
    platform: "web",
    warnings: 1,
  },
];

const deviceLines = {
  entries: [
    {
      at: Date.UTC(2026, 9, 21, 20, 1),
      deviceId: `device${hostile}`,
      platform: "web",
      playbackId: null,
      kind: "connect-request",
      level: "INFO",
      summary: `Connect request ${hostile}`,
      details: {},
    },
  ],
  truncated: false,
};

const retainedLog = (unavailableSince: number | null = null) => ({
  records: [JSON.parse(hostileRecord)],
  truncated: false,
  unavailableSince,
});

const diagnosticsService = (request: IncomingMessage, response: ServerResponse) => {
  const body = {
    "/api/diagnostics/playback": timeline,
    "/api/diagnostics/sessions": sessionList,
    "/api/diagnostics/device": deviceLines,
    "/api/diagnostics/logs": retainedLog(),
  };

  if (request.url === "/api/logs") {
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.end(hostileRecord);
  } else if (
    request.url === "/api/diagnostics/playback" ||
    request.url === "/api/diagnostics/sessions" ||
    request.url === "/api/diagnostics/device" ||
    request.url === "/api/diagnostics/logs"
  ) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body[request.url]));
  } else {
    response.writeHead(404).end();
  }
};

const hasControl = (text: string): boolean =>
  /[\p{Cc}\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(text.replaceAll("\n", ""));

describe("troubleshooting commands", () => {
  it("refuses flags they cannot read before connecting", async () => {
    const since = await lar("logs", "--since", "whenever");
    const follow = await lar("logs", "--follow", "--until", "1h");
    const level = await lar("logs", "--level", "loud");

    expect(since.code).toBe(ExitCode.usage);
    expect(since.stderr).toContain("--since expects a duration");
    expect(follow.stderr).toContain("drop --until");
    expect(level.stderr).toContain("--level must be");
  });

  it("refuses a window that ends before or when it starts, before connecting", async () => {
    const runs = await Promise.all([
      lar("logs", "--since", "1m", "--until", "2m"),
      lar("logs", "--since", "2026-10-21T14:00:00Z", "--until", "2026-10-21T14:00:00Z"),
      lar("diagnostics", "device", "--since", "1m", "--until", "2m"),
    ]);

    for (const run of runs) {
      expect(run.code).toBe(ExitCode.usage);
      expect(JSON.parse(run.stderr)).toMatchObject({ error: { code: "usage" } });
    }
  });

  it("refuses a device id that no device could have, before connecting", async () => {
    const run = await lar("diagnostics", "device", "--device-id", "My Phone");

    expect(run.code).toBe(ExitCode.usage);
    expect(run.stderr).toContain("--device-id expects a device id");
  });

  it("prints no control character a player sent, in logs or a playback timeline", async () => {
    await withSignedInMedia(diagnosticsService, async (signedIn) => {
      const logs = await signedIn("logs", "--human");
      const playback = await signedIn("diagnostics", "playback", "s1", "--human");
      const sessions = await signedIn("diagnostics", "sessions", "--human");
      const device = await signedIn("diagnostics", "device", "--human");

      for (const [name, run] of Object.entries({ logs, playback, sessions, device })) {
        expect(run.code, `${name}: ${run.stderr}`).toBe(ExitCode.ok);
        expect(hasControl(run.stdout), name).toBe(false);
        expect(run.stdout, name).toContain(
          String.raw`a\u001b[2Jb\u007fc\u0085d\u009be\u202ef\u2028g\u2066h\u200fi`,
        );
      }

      expect(logs.stdout).toContain(
        String.raw`detail="a\u001b[2Jb\u007fc\u0085d\u009be\u202ef\u2028g\u2066h\u200fi"`,
      );
    });
  });

  it("prints JSON by default in logs and diagnostics, as every command does", async () => {
    await withSignedInMedia(diagnosticsService, async (signedIn) => {
      const [logs, playback, sessions, device] = await Promise.all([
        signedIn("logs"),
        signedIn("diagnostics", "playback", "s1"),
        signedIn("diagnostics", "sessions"),
        signedIn("diagnostics", "device", "--device-id", "devicephone", "--since", "2h"),
      ]);

      expect(JSON.parse(logs.stdout)).toStrictEqual(retainedLog());
      expect(JSON.parse(playback.stdout)).toStrictEqual(timeline);
      expect(JSON.parse(sessions.stdout)).toStrictEqual(sessionList);
      expect(JSON.parse(device.stdout)).toStrictEqual(deviceLines);
    });
  });

  it("runs the media service's commands through lar call, as it runs a core command", async () => {
    const sent: Array<{ url: string | undefined; body: unknown }> = [];

    await withSignedInMedia(
      (request, response) => {
        let body = "";

        request.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        request.on("end", () => {
          sent.push({ url: request.url, body: JSON.parse(body) });
          diagnosticsService(request, response);
        });
      },
      async (signedIn) => {
        const [sessions, playback, logs] = await Promise.all([
          signedIn("call", "media.diagnostics.sessions"),
          signedIn("call", "media.diagnostics.playback", "--session-id", "s1"),
          signedIn("call", "media.diagnostics.logs", "--json", '{"level":"WARN","limit":5}'),
        ]);

        for (const run of [sessions, playback, logs])
          expect(run.code, run.stderr).toBe(ExitCode.ok);
        expect(JSON.parse(sessions.stdout)).toStrictEqual(sessionList);
        expect(JSON.parse(playback.stdout)).toStrictEqual(timeline);
        expect(JSON.parse(logs.stdout)).toStrictEqual(retainedLog());
      },
    );

    expect(sent.toSorted((a, b) => String(a.url).localeCompare(String(b.url)))).toStrictEqual([
      { url: "/api/diagnostics/logs", body: { level: "WARN", limit: 5 } },
      { url: "/api/diagnostics/playback", body: { sessionId: "s1" } },
      { url: "/api/diagnostics/sessions", body: {} },
    ]);
  });

  it("uploads an image larger than a command line from the path its flag gives", async () => {
    const image = Buffer.alloc(3 * 1024 * 1024, 7);
    const path = join(home, "portrait.jpg");

    const sent: Array<{ url: string | undefined; body: unknown }> = [];

    const answer = { artHash: "a".repeat(64), slot: "portrait" };

    const upload = [
      "call",
      "media.artistArtwork.upload",
      "--artist-id",
      "a1",
      "--slot",
      "portrait",
    ];

    writeFileSync(path, image);

    await withSignedInMedia(
      (request, response) => {
        const chunks: Array<Buffer> = [];

        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          sent.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(answer));
        });
      },
      async (signedIn) => {
        const run = await signedIn(...upload, "--image", path);

        expect(run.code, run.stderr).toBe(ExitCode.ok);
        expect(JSON.parse(run.stdout)).toStrictEqual(answer);
      },
    );

    expect(sent).toStrictEqual([
      {
        url: "/api/music/artists/artwork",
        body: { artistId: "a1", slot: "portrait", imageBase64: image.toString("base64") },
      },
    ]);

    const [missing, unreadable, help] = await Promise.all([
      lar(...upload),
      lar(...upload, "--image", join(home, "none.jpg")),
      lar("call", "media.artistArtwork.upload", "--help"),
    ]);

    expect(missing.code).toBe(ExitCode.usage);
    expect(missing.stderr).toContain("Missing --image");
    expect(unreadable.code).not.toBe(ExitCode.ok);
    expect(unreadable.stderr).toContain("Could not read --image");
    expect(help.stdout).toContain("--image <path>");
    expect(help.stdout).not.toContain("--image-base64");
  });

  it("refuses a media command's arguments before connecting, as it does a core command's", async () => {
    const run = await lar("call", "media.diagnostics.logs", "--json", '{"level":"loud"}');

    expect(run.code).toBe(ExitCode.usage);
    expect(stderrRecords(run.stderr)).toMatchObject([{ error: { code: "usage" } }]);
  });

  it("follows the log as one JSON record per line, or lines for people with --human", async () => {
    await withSignedInMedia(diagnosticsService, async (signedIn) => {
      const [json, human] = await Promise.all([
        signedIn("logs", "--follow"),
        signedIn("logs", "--follow", "--human"),
      ]);

      expect(json.stdout).toBe(hostileRecord.trim());
      expect(human.stdout).toMatch(
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.123 WARN  Player\.error/u,
      );
    });
  });

  it("takes --json and --human the same way in logs and diagnostics", async () => {
    await withSignedInMedia(diagnosticsService, async (signedIn) => {
      const logs = await signedIn("logs", "--json");
      const playback = await signedIn("diagnostics", "playback", "s1", "--json");
      const sessions = await signedIn("diagnostics", "sessions", "--json");

      expect(JSON.parse(logs.stdout)).toStrictEqual(retainedLog());
      expect(JSON.parse(playback.stdout)).toMatchObject({ sessionId: timeline.sessionId });
      expect(JSON.parse(sessions.stdout)).toMatchObject([{ warnings: 1 }]);

      const both = await Promise.all([
        signedIn("logs", "--json", "--human"),
        signedIn("diagnostics", "playback", "s1", "--json", "--human"),
        signedIn("diagnostics", "sessions", "--json", "--human"),
      ]);

      for (const run of both) expect(run.code, run.stderr).toBe(ExitCode.usage);
    });
  });

  it("says when the service cannot keep its log, instead of printing nothing", async () => {
    const since = Date.UTC(2026, 9, 21, 20);

    await withSignedInMedia(
      (request, response) => {
        if (request.url === "/api/diagnostics/logs") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ records: [], truncated: false, unavailableSince: since }));
        } else {
          response.writeHead(200, {
            "content-type": "application/x-ndjson",
            "x-media-log-unavailable-since": new Date(since).toISOString(),
          });
          response.end();
        }
      },
      async (signedIn) => {
        const [json, human, follow] = await Promise.all([
          signedIn("logs"),
          signedIn("logs", "--human"),
          signedIn("logs", "--follow"),
        ]);

        expect(json.code, json.stderr).toBe(ExitCode.ok);
        expect(JSON.parse(json.stdout)).toMatchObject({ records: [], unavailableSince: since });
        expect(human.code, human.stderr).toBe(ExitCode.ok);
        expect(human.stdout).toBe("");

        for (const run of [human, follow]) {
          expect(run.stderr).toContain(
            "The media service has not been able to write or read its retained log since",
          );
        }
      },
    );
  });

  it("fails as unavailable when the service ends a followed log", async () => {
    const ending = {
      "closes the response": (response: ServerResponse) => response.end(),
      "drops the connection": (response: ServerResponse) => response.socket?.destroy(),
    };

    await Promise.all(
      Object.entries(ending).map(([how, end]) =>
        withSignedInMedia(
          (_request, response) => {
            response.writeHead(200, { "content-type": "application/x-ndjson" });
            response.write(hostileRecord, () => setTimeout(() => end(response), 50));
          },
          async (signedIn) => {
            const run = await signedIn("logs", "--follow");

            expect(run.code, how).toBe(ExitCode.unavailable);
            expect(JSON.parse(run.stderr), how).toMatchObject({ error: { code: "unavailable" } });
            expect(run.stdout, how).toContain("Player.error");
          },
        ),
      ),
    );
  });

  it("prints the request ID of a failed media service answer, to find its log lines", async () => {
    await withSignedInMedia(
      (request, response) => {
        const refused = request.url === "/api/diagnostics/logs";

        response.writeHead(refused ? 403 : 500, {
          "content-type": "application/json",
          "x-request-id": REQUEST_ID,
        });
        response.end(
          refused
            ? JSON.stringify({ code: "forbidden", message: "Admins only" })
            : "<html>Internal error</html>",
        );
      },
      async (signedIn) => {
        const refused = await signedIn("logs");
        const garbled = await signedIn("diagnostics", "sessions");
        const human = await signedIn("logs", "--human");

        expect(refused.code).toBe(ExitCode.forbidden);
        expect(JSON.parse(refused.stderr)).toStrictEqual({
          error: { code: "forbidden", message: "Admins only", requestId: REQUEST_ID },
        });
        expect(JSON.parse(garbled.stderr)).toMatchObject({
          error: { code: "protocol_error", requestId: REQUEST_ID },
        });
        expect(human.stderr.split("\n")).toStrictEqual([
          "lar: Admins only",
          `Request ID: ${REQUEST_ID}`,
        ]);
      },
    );
  });

  it("prints debug logs on stderr only with --verbose, as NDJSON unless --human", async () => {
    await withSignedInMedia(
      (_request, response) => {
        response.writeHead(200, {
          "content-type": "application/json",
          "x-request-id": REQUEST_ID,
        });
        response.end(JSON.stringify(retainedLog()));
      },
      async (signedIn) => {
        const quiet = await signedIn("logs", "--json");
        const negated = await signedIn("--verbose", "logs", "--json", "--no-verbose");
        const verbose = await signedIn("--verbose", "logs", "--json");
        const trailing = await signedIn("logs", "--json", "--verbose");
        const human = await signedIn("logs", "--human", "--verbose");

        expect(quiet.stderr).toBe("");
        expect(negated.stderr).toBe("");

        for (const run of [verbose, trailing]) {
          expect(run.code, run.stderr).toBe(ExitCode.ok);
          expect(JSON.parse(run.stdout)).toStrictEqual(retainedLog());
          expect(stderrRecords(run.stderr)).toMatchObject([
            {
              message: "MediaHttp.response",
              level: "DEBUG",
              annotations: { operation: "diagnostics.logs", status: 200, requestId: REQUEST_ID },
            },
          ]);
        }

        expect(human.stderr).toMatch(
          new RegExp(
            `DEBUG MediaHttp\\.response operation=diagnostics\\.logs status=200 requestId=${REQUEST_ID}`,
            "u",
          ),
        );
      },
    );
  });

  it("refreshes once when the service refuses the session, then asks to sign in (D51)", async () => {
    const refreshes: Array<string> = [];

    await withMediaService(
      (request, response) => {
        let body = "";

        request.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        request.on("end", () => {
          response.writeHead(request.url === "/api/action" ? 200 : 401, {
            "content-type": "application/json",
          });

          if (request.url === "/api/action") {
            refreshes.push(body);
            response.end(
              JSON.stringify({ status: "success", value: { tokens: null }, logLines: [] }),
            );
          } else {
            response.end(
              JSON.stringify({ code: "unauthenticated", message: "This session has ended" }),
            );
          }
        });
      },
      async (url) => {
        const homes = [storedHome(url), storedHome(url)];

        const runs = await Promise.all(
          [["logs"], ["diagnostics", "sessions"]].map((argv, index) =>
            runInProcess(argv, {
              XDG_CONFIG_HOME: homes[index]?.home ?? "",
              LAR_PROFILE: "home",
            }),
          ),
        );

        expect(refreshes).toHaveLength(2);

        for (const refresh of refreshes) expect(refresh).toContain('"refreshToken":"refresh-home"');

        for (const run of runs) {
          expect(run.code, run.stderr).toBe(ExitCode.unauthenticated);
          expect(JSON.parse(run.stderr)).toMatchObject({ error: { code: "not_logged_in" } });
          expect(run.stderr).toContain("lar auth login");
        }

        for (const { home: signedIn, path } of homes) {
          expect(JSON.parse(readFileSync(path, "utf8"))).toStrictEqual({ url });
          rmSync(signedIn, { recursive: true, force: true });
        }
      },
    );
  });

  it("asks for a session ID and says where to find one", async () => {
    const run = await lar("diagnostics", "playback");

    expect(run.code).toBe(ExitCode.usage);
    expect(run.stderr).toContain("lar diagnostics sessions");
  });
});
