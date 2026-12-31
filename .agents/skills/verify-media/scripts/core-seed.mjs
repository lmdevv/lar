#!/usr/bin/env node
//   core-seed.mjs wait --state <dir> --cli <lar.js> --container <name> --want <libraries>
//   core-seed.mjs seed --state <dir> --server <core convex url> --cli <lar.js> --browser <browser.mjs>
import { execFile, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const PASSWORD = "password123";

// Lucía is the owner that setup created, and her CLI signed in during `up`. The kid is a member
// the owner limits to PG.
export const PEOPLE = [
  { handle: "mateo", role: "admin", joins: "invite" },
  { handle: "aiko", role: "member", joins: "invite" },
  { handle: "sam", role: "member", joins: "invite" },
  { handle: "kids", role: "member", joins: "account" },
];

// Ratings the owner sets, since the demo films ship unrated and the kid's limits hide unrated
// titles. The Feature Test stays unrated.
export const RATINGS = {
  "Big Buck Bunny": ["G", 0],
  Caminandes: ["TV-Y", 0],
  "Cosmos Laundromat: First Cycle": ["PG", 7],
  "Elephants Dream": ["PG-13", 13],
  Sintel: ["PG-13", 13],
  "Tears of Steel": ["PG-13", 13],
  "Sol Levante": ["PG-13", 13],
  "Pioneer One": ["TV-14", 14],
};

// PG is a minimum viewer age of 7 on the core; unrated titles stay hidden from the kid.
export const KID_LIMITS = { maxMovieAge: 7, hideUnrated: true, hideExplicitMusic: true, libraries: null };

export const ALL_MOVIES = [
  "Big Buck Bunny",
  "Cosmos Laundromat: First Cycle",
  "Elephants Dream",
  "Sintel",
  "Sol Levante",
  "Tears of Steel",
  "[movies] Feature Test",
];
export const SHOWS = ["Caminandes", "Pioneer One"];
export const KID_SEES = ["Big Buck Bunny", "Caminandes", "Cosmos Laundromat: First Cycle"];

// Who each library is shared with, past Lucía, who made both and manages them. On the core a
// library is private until shared, admins included, so Mateo manages both; Movies is for Aiko and
// the kid; Shows is for everyone on the server.
export const GRANTS = [
  { library: "Movies", principal: "mateo", level: "manage" },
  { library: "Movies", principal: "aiko", level: "view" },
  { library: "Movies", principal: "kids", level: "view" },
  { library: "Shows", principal: "mateo", level: "manage" },
  { library: "Shows", principal: "household", level: "view" },
];

/**
 * The grant `core.permissions.grants.set` takes for one of GRANTS, given the libraries' ids by name
 * and the users' ids by username.
 */
export const grantArgs = (grant, libraries, users) => {
  const id = libraries.get(grant.library);
  if (id === undefined) throw new Error(`no library named ${grant.library}`);
  const principal =
    grant.principal === "household"
      ? { kind: "household" }
      : { kind: "user", userId: users.get(grant.principal) ?? missing(`user ${grant.principal}`) };
  return { resource: { type: "library", id }, principal, level: grant.level };
};

const missing = (what) => {
  throw new Error(`no ${what}`);
};

/**
 * The core jobs still open in the media service's log: claimed and never ended. The service logs
 * one JSON record per line. Order doesn't count, since Docker keeps the service's two output
 * streams apart.
 */
export const openJobs = (log) => {
  const claimed = new Set();
  const ended = new Set();
  for (const line of log.split("\n")) {
    const start = line.indexOf('{"message":"CoreJobs.');
    if (start < 0) continue;
    let record;
    try {
      record = JSON.parse(line.slice(start));
    } catch {
      continue;
    }
    const jobId = record.annotations?.jobId;
    if (typeof jobId !== "string") continue;
    if (record.message === "CoreJobs.claimed") claimed.add(jobId);
    else if (record.message === "CoreJobs.job_ended") ended.add(jobId);
  }
  return [...claimed].filter((jobId) => !ended.has(jobId));
};

/**
 * Which of the jobs the core lists still hold the wait up: the ones that run, and the queued ones no
 * worker took yet. A queued job with attempts behind it retries, at once or, when a metadata or
 * artwork provider asked for a pause, much later; one that retries at once soon runs again.
 */
export const pendingJobs = (listed) =>
  listed.filter((job) => job.status === "running" || (job.status === "queued" && job.attempts === 0)).map((job) => job.jobId);

/**
 * Where first scans stand: `failed <error>` when a scan failed, `done` when `want` libraries exist,
 * each scanned with nothing queued or running and no job open, else `busy <why>`.
 */
export const scanState = (libraries, jobs, want) => {
  const failed = libraries.find((library) => library.scan?.status === "failed");
  if (failed) return `failed ${failed.name}: ${failed.scan.error ?? "no error given"}`;
  if (libraries.length < want) return `busy ${libraries.length} of ${want} libraries`;
  const scanning = libraries.filter((library) => library.scan?.status !== "succeeded");
  if (scanning.length > 0) return `busy scanning ${scanning.map((library) => library.name).join(", ")}`;
  if (jobs.length > 0) return `busy ${jobs.length} jobs`;
  return "done";
};

/** The settings in the caller's shell that would point a CLI at another server or person. */
export const FOREIGN_SETTINGS = [
  "LAR_SERVER_URL",
  "LAR_PROFILE",
  "LAR_PASSWORD",
  "LAR_CORE_URL",
  "LAR_CORE_SIGN_IN_URL",
  "LAR_CORE_API_KEY",
  "LAR_CORE_ADMIN_KEY",
];

/** The environment for one person's CLI: their own config folder, and none of the caller's settings. */
export const cliEnv = (state, handle, env = process.env) => {
  const clean = { ...env, XDG_CONFIG_HOME: join(state, "cli", handle) };
  for (const name of FOREIGN_SETTINGS) delete clean[name];
  return clean;
};

/** A CLI command that failed, with its exit code (apps/cli/src/cli-errors.ts). */
export class CliError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// The exit codes that asking again can't change: a wrong command line (2), no sign-in (3), and no
// permission (4). Any other, such as a core that isn't answering yet, may pass.
const FINAL_CODES = new Set([2, 3, 4]);
export const isFinal = (error) => error instanceof CliError && FINAL_CODES.has(error.status);

const sorted = (names) => [...names].sort();
const same = (actual, expected) => JSON.stringify(sorted(actual)) === JSON.stringify(sorted(expected));

const runAsync = (cmd, args, { env, input, maxBuffer, timeout } = {}) =>
  new Promise((resolve, reject) => {
    if (input !== undefined) {
      const child = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }));
      child.stdin.end(input);
      return;
    }
    execFile(cmd, args, { encoding: "utf8", env, maxBuffer, timeout }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ status: 0, stdout, stderr });
        return;
      }
      if (typeof error.code === "number") {
        resolve({ status: error.code, stdout, stderr });
        return;
      }
      resolve({ status: 1, stdout, stderr: stderr || error.message });
    });
  });

async function main() {
  const { values: flags, positionals } = parseArgs({
    strict: true,
    allowPositionals: true,
    options: {
      state: { type: "string" },
      server: { type: "string" },
      cli: { type: "string" },
      browser: { type: "string" },
      container: { type: "string" },
      want: { type: "string" },
    },
  });
  const run = (handle, args, input) => runAsync("node", [flags.cli, ...args], { env: cliEnv(flags.state, handle), input });
  const media = async (handle, ...args) => {
    const result = await run(handle, args);
    if (result.status !== 0) {
      throw new CliError(`${handle}: lar ${args.join(" ")} exited ${result.status}: ${result.stderr.trim()}`, result.status);
    }
    return JSON.parse(result.stdout || "null");
  };
  const json = (handle, args, value) => media(handle, ...args, "--json", JSON.stringify(value));
  const fail = (message) => {
    throw new Error(`seed check failed: ${message}`);
  };

  if (positionals[0] === "wait") return waitForScans();
  if (positionals[0] === "seed") return seed();
  throw new Error("usage: core-seed.mjs wait|seed --state <dir> ...");

  // Waits until the first scans are really done: `want` libraries, each scanned, and no core job
  // open, including the metadata and scrub-thumbnail jobs a scan queues. The core lists the jobs
  // that wait or run, and the service's log adds one it still works on after the core let it go.
  // The quiet must hold for three checks in a row, since a scan's follow-up jobs appear just as it
  // finishes.
  async function jobsThat(status) {
    const all = [];
    let cursor;
    for (;;) {
      const args = ["admin", "jobs", "list", "--status", status, "--limit", "100"];
      if (cursor !== undefined) args.push("--cursor", cursor);
      const reply = await media("lucia", ...args);
      all.push(...(reply.page ?? []));
      if (reply.isDone !== false || !reply.continueCursor || reply.continueCursor === cursor) return all;
      cursor = reply.continueCursor;
    }
  }

  async function waitForScans() {
    let quiet = 0;
    let now = "busy";
    let said = "";
    for (;;) {
      try {
        const listedPage = await media("lucia", "auth", "libraries", "list");
        const libraries = await Promise.all(
          listedPage.page.map((library) => media("lucia", "auth", "libraries", "get", "--library-id", library.libraryId)),
        );
        // Read Docker logs after library details so follow-up jobs claimed during those reads are visible.
        // The service logs to both streams, and Docker keeps them apart.
        const logs = await runAsync("docker", ["logs", flags.container], { maxBuffer: 1 << 28, timeout: 15_000 });
        if (logs.status !== 0) throw new Error(`docker logs exited ${logs.status}`);
        const listed = await Promise.all(["queued", "running"].map(jobsThat));
        const open = new Set([...pendingJobs(listed.flat()), ...openJobs(`${logs.stdout}\n${logs.stderr}`)]);
        now = scanState(libraries, [...open], Number(flags.want));
      } catch (error) {
        if (isFinal(error)) throw error;
        now = `busy (${error.message.split("\n")[0]})`;
      }
      if (now.startsWith("failed")) throw new Error(`a first scan ${now}`);
      quiet = now === "done" ? quiet + 1 : 0;
      if (quiet >= 3) return;
      if (now !== said) process.stderr.write(`first scans: ${now}\n`);
      said = now;
      await sleep(2000);
    }
  }

  async function seed() {
    const browser = async (...args) => {
      const result = await runAsync("node", [flags.browser, ...args, "--state", flags.state]);
      if (result.status !== 0) throw new Error(`browser ${args.join(" ")} exited ${result.status}: ${result.stderr.trim()}`);
      return result.stdout.trim();
    };
    const login = async (handle) => {
      mkdirSync(join(flags.state, "cli", handle), { recursive: true });
      const result = await run(handle, ["auth", "login", "--server", flags.server, "--username", handle], PASSWORD);
      if (result.status !== 0) fail(`${handle} could not sign the CLI in: ${result.stderr.trim()}`);
    };
    const titlesFor = async (handle) => (await media(handle, "movies", "titles", "list", "--limit", "100")).page;

    const titles = new Map((await titlesFor("lucia")).map((title) => [title.name, title]));
    const id = (name) => titles.get(name)?.id ?? fail(`the library has no "${name}"; is this the demo library?`);

    const ratingsDone = Promise.all(
      Object.entries(RATINGS).map(([name, [certification, ageRating]]) =>
        json("lucia", ["movies", "metadata", "edit"], { titleId: id(name), set: { certification, ageRating } }),
      ),
    );
    // Attach a no-op rejection handler while the browser loop runs so a background failure never
    // triggers an unhandledRejection crash before `Promise.all` reports it.
    ratingsDone.catch(() => {});

    // Overlap each person's CLI login with the next person's browser sign-up.
    const logins = [];
    try {
      for (const person of PEOPLE) {
        if (person.joins === "invite") {
          const code = await browser("invite", "--invite-role", person.role);
          // One flag word: a code can start with a dash, which parseArgs refuses as a separate value.
          await browser("join", "--page", person.handle, `--code=${code}`, "--username", person.handle);
          await browser("close-page", "--page", person.handle);
        } else {
          await browser("create-account", "--username", person.handle, "--invite-role", person.role);
        }
        const pendingLogin = login(person.handle);
        pendingLogin.catch(() => {});
        logins.push(pendingLogin);
      }
      await Promise.all([ratingsDone, ...logins]);
    } catch (error) {
      await Promise.allSettled([ratingsDone, ...logins]);
      throw error;
    }

    const [usersPage, librariesPage] = await Promise.all([
      media("lucia", "admin", "users", "list", "--limit", "100"),
      media("lucia", "auth", "libraries", "list"),
    ]);
    const users = new Map(usersPage.page.map((user) => [user.username, user.userId]));
    const libraries = new Map(librariesPage.page.map((library) => [library.name, library.libraryId]));
    const kid = users.get("kids") ?? fail("no kid user");

    // Serialize grants per library and kid settings sequentially to avoid Convex write conflicts.
    const grantsByLibrary = new Map();
    for (const grant of GRANTS) {
      const group = grantsByLibrary.get(grant.library) ?? [];
      group.push(grant);
      grantsByLibrary.set(grant.library, group);
    }
    await Promise.all([
      ...[...grantsByLibrary.values()].map(async (group) => {
        for (const grant of group) {
          await json("lucia", ["auth", "grants", "set"], grantArgs(grant, libraries, users));
        }
      }),
      (async () => {
        await json("lucia", ["admin", "restrictions", "set"], { userId: kid, restrictions: KID_LIMITS });
        await json("lucia", ["auth", "tiles", "set-listed"], { userId: kid, listed: true });
      })(),
    ]);

    // Preserve per-user insertion order for My List and Continue Watching so before/after
    // screenshots match deterministically.
    const [play, episodesPage] = await Promise.all([
      media("aiko", "movies", "play", "start", "--title-id", id("Elephants Dream")),
      media("aiko", "movies", "titles", "episodes", "--title-id", id("Pioneer One"), "--season-number", "1"),
      (async () => {
        for (const name of ["Sintel", "Tears of Steel", "Caminandes"]) {
          await media("aiko", "movies", "my-list", "add", "--title-id", id(name));
        }
      })(),
      media("mateo", "movies", "my-list", "add", "--title-id", id("Cosmos Laundromat: First Cycle")),
    ]);

    const duration = play.file.probe.durationMs;
    const half = Math.round(duration / 2);
    const watchedEpisodes = [...episodesPage.page].sort((a, b) => a.episodeNumber - b.episodeNumber).slice(0, 2);
    await json("aiko", ["movies", "play", "report"], {
      fileId: play.file.id,
      positionMs: half,
      durationMs: duration,
      event: "pause",
      playbackId: play.playbackId,
      startedAt: play.startedAt,
    });
    for (const episode of watchedEpisodes) {
      await media("aiko", "movies", "history", "mark-watched", "--title-id", id("Pioneer One"), "--episode-id", episode.id);
    }

    const seen = async (handle) => (await titlesFor(handle)).map((title) => title.name);
    const [luciaSeen, mateoSeen, aikoSeen, samSeen, kidsSeen, samSintel, samPlay, next] = await Promise.all([
      seen("lucia"),
      seen("mateo"),
      seen("aiko"),
      seen("sam"),
      seen("kids"),
      run("sam", ["movies", "titles", "get", "--title-id", id("Sintel")]),
      run("sam", ["movies", "play", "start", "--title-id", id("Sintel")]),
      media("aiko", "movies", "history", "continue-watching"),
    ]);

    for (const [handle, list] of [
      ["lucia", luciaSeen],
      ["mateo", mateoSeen],
      ["aiko", aikoSeen],
    ]) {
      if (!same(list, [...ALL_MOVIES, ...SHOWS])) fail(`${handle} sees ${list.join(", ")}`);
    }
    if (!same(samSeen, SHOWS)) fail(`Sam should see only Shows, but sees ${samSeen.join(", ")}`);
    if (samSintel.status !== 5) fail(`Sam opening Sintel should be notFound (exit 5), got ${samSintel.status}`);
    if (samPlay.status === 0) fail("Sam could start Sintel");
    if (!same(kidsSeen, KID_SEES)) fail(`the kid sees ${kidsSeen.join(", ")}`);

    const resume = next.find((item) => item.title.name === "Elephants Dream" && item.reason === "resume");
    const upNext = next.find((item) => item.title.name === "Pioneer One");
    if (!resume || !upNext || upNext.episode?.episodeNumber !== 3) {
      fail(`Aiko's Continue Watching is ${JSON.stringify(next.map((item) => [item.reason, item.title.name, item.episode?.episodeNumber]))}`);
    }

    writeFileSync(join(flags.state, "people"), `lucia\n${PEOPLE.map((person) => person.handle).join("\n")}\n`);
    console.log(
      [
        "seeded Mateo (admin), Aiko and Sam (members), and the kid user kids (PG, unrated hidden)",
        `Movies is shared with Mateo, Aiko, and kids; Sam sees ${samSeen.join(" and ")}; kids sees ${kidsSeen.join(", ")}`,
        `Aiko resumes Elephants Dream at ${Math.round(half / 1000)}s and Pioneer One at episode 3`,
      ].join("\n"),
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
