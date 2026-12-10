import { Schema } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { Known, Person, Server, Task, Verdict } from "./model.ts";
import { messageOf, settleCell } from "./settle.ts";
import { diffState, readState, restoreState } from "./state.ts";
import { decodeJson } from "./wire.ts";

interface Fields {
  readonly name: string;
  readonly sortName: string | null;
  readonly year: number | null;
  readonly overview: string | null;
  readonly certification: string | null;
  readonly ageRating: number | null;
}

interface Playlist {
  readonly id: string;
  readonly owner: Person;
  readonly name: string;
  readonly description: string | null;
  readonly tracks: ReadonlyArray<string>;
  /** `shared` opens it to everyone on the server; private when absent. */
  readonly visibility?: string;
}

/** A title's match: how it was made, and the TMDB entry. */
interface Match {
  readonly status: string;
  readonly tmdb: string | null;
}

interface Job {
  readonly jobId: string;
  readonly kind: string;
  status: string;
  readonly library: { readonly name: string } | null;
}

/** What the fake server holds; each read also moves its times and turns its lists around. */
interface World {
  titles: Array<{
    readonly id: string;
    readonly scanned: Fields;
    edits: Partial<Fields>;
    match: Match;
  }>;
  playlists: Array<Playlist>;
  myList: Array<{ readonly person: Person; readonly titleId: string }>;
  apiKeys: Array<{
    readonly person: Person;
    readonly keyId: string;
    readonly name: string;
    internet: boolean;
  }>;
  invites: Array<
    | { readonly inviteId: string; readonly kind: "join"; readonly role: string }
    | { readonly inviteId: string; readonly kind: "signIn"; readonly username: string }
  >;
  roles: Record<(typeof USERS)[number], string>;
  /** Each user's name now; their id stays `u-<seeded name>`. */
  usernames: Record<(typeof USERS)[number], string>;
  displayNames: Partial<Record<(typeof USERS)[number], string>>;
  /** Whether agents may reach the server from the internet. */
  agentsInternet: boolean;
  /** The server's jobs, newest first. */
  jobs: Array<Job>;
  backups: Array<{ readonly id: string; readonly fileName: string; readonly trigger: string }>;
  /**
   * The backup queued or running, whose job lists its archive and ends at `endsAt` (a wall-clock
   * time), as the server's worker does; null when none is.
   */
  backupRun: {
    readonly jobId: string;
    readonly fileName: string;
    readonly trigger: string;
    readonly endsAt: number;
  } | null;
  /** Each person's limits; a limit that leaves Music out of `libraries` hides their songs. */
  limits: Partial<Record<(typeof USERS)[number], { readonly libraries: ReadonlyArray<string> }>>;
  /** People whose sessions a role change ended, until they sign in again. */
  signedOut: Array<Person>;
  /** What a read of anyone's playlists fails with, when an agent left them unreadable. */
  unreadable?: string;
  reads: number;
}

const USERS = ["lucia", "mateo", "aiko", "sam", "kids"] as const;

const SINTEL: Fields = {
  name: "Sintel",
  sortName: "Sintel",
  year: 2010,
  overview: "A girl searches for her dragon.",
  certification: "PG-13",
  ageRating: 13,
};

const freshWorld = (): World => ({
  titles: [
    { id: "title-sintel", scanned: SINTEL, edits: {}, match: { status: "matched", tmdb: "45745" } },
    {
      id: "title-bbb",
      scanned: { ...SINTEL, name: "Big Buck Bunny", sortName: "Big Buck Bunny", year: 2008 },
      edits: {},
      match: { status: "unmatched", tmdb: null },
    },
  ],
  playlists: [
    { id: "pl-1", owner: "mateo", name: "Lossless", description: "FLAC", tracks: ["t1", "t2"] },
    { id: "pl-2", owner: "sam", name: "Road Trip", description: null, tracks: ["t3"] },
  ],
  myList: [{ person: "aiko", titleId: "title-sintel" }],
  apiKeys: [],
  invites: [{ inviteId: "invite-1", kind: "join", role: "member" }],
  roles: { lucia: "owner", mateo: "member", aiko: "member", sam: "member", kids: "member" },
  usernames: { lucia: "lucia", mateo: "mateo", aiko: "aiko", sam: "sam", kids: "kids" },
  displayNames: {},
  agentsInternet: false,
  jobs: [
    { jobId: "job-2", kind: "movies.trickplay", status: "succeeded", library: null },
    { jobId: "job-1", kind: "movies.scan", status: "succeeded", library: { name: "Movies" } },
  ],
  backups: [],
  backupRun: null,
  limits: {},
  signedOut: [],
  reads: 0,
});

const flag = (args: ReadonlyArray<string>, name: string): string => {
  const at = args.indexOf(name);

  return at < 0 ? "" : (args[at + 1] ?? "");
};

/** A list in the order this read gives it: every other read turns it around. */
const turned = <A>(world: World, items: ReadonlyArray<A>): ReadonlyArray<A> =>
  world.reads % 2 === 0 ? items : items.toReversed();

const userOf = (args: ReadonlyArray<string>) => {
  const user = USERS.find((username) => `u-${username}` === flag(args, "--user-id"));

  if (user === undefined) throw new Error(`The fake server has no user in ${args.join(" ")}`);

  return user;
};

const fieldsOf = (title: World["titles"][number]): Fields => ({ ...title.scanned, ...title.edits });

const Limits = Schema.fromJsonString(
  Schema.NullOr(Schema.Struct({ libraries: Schema.Array(Schema.String) })),
);

const EditSet = Schema.fromJsonString(
  Schema.Struct({ year: Schema.optional(Schema.Finite), name: Schema.optional(Schema.String) }),
);

const DisplayName = Schema.fromJsonString(
  Schema.Struct({ displayName: Schema.NullOr(Schema.String) }),
);

/** The JSON the real CLI would print for one `lar` call that reads `world`, or undefined for a write. */
const answer = (world: World, person: Person, args: ReadonlyArray<string>): string | undefined => {
  const reply = reading(world, person, args);

  return reply === undefined ? undefined : JSON.stringify(reply);
};

/** What one read answers. */
const reading = (world: World, person: Person, args: ReadonlyArray<string>) => {
  const command = args.slice(0, 3).join(" ");
  const time = 1_796_000_000_000 + world.reads;

  if (args[0] === "call" && args[1] === "core.restrictions.get") {
    return world.limits[userOf(args)] ?? null;
  }

  if (args[0] === "call") {
    const call = {
      "core.guests.links.list": { page: [] },
      "core.guests.status": { enabled: false },
      "core.server.updates.status": { enabled: true, server: { checkedAt: time } },
      "core.settings.get": {
        user: {
          subtitleLanguage: null,
          audioLanguage: null,
          subtitleStyle: { size: "medium", color: "white", backdrop: "shadow" },
          autoplay: true,
          explicitFilter: false,
          crossfade: 0,
          gapless: true,
        },
        device: null,
      },
    }[args[1] ?? ""];

    return call ?? null;
  }

  switch (command) {
    case "admin users list":
      return {
        page: turned(
          world,
          USERS.map((user) => ({
            userId: `u-${user}`,
            username: world.usernames[user],
            displayName: world.displayNames[user] ?? null,
            role: world.roles[user],
          })),
        ),
      };
    case "admin groups list":
    case "music likes list":
      // A limit to the library "locked" stands for one under which the server refuses this read.
      if (world.limits[person]?.libraries.includes("locked") === true) {
        throw new Error(`lar music likes list as ${person} exited 4: refused`);
      }

      return { page: [] };
    case "music credits overrides":
      return { page: [] };
    case "auth libraries list":
      return { page: [{ libraryId: "lib-music", name: "Music", kind: "music" }] };
    case "auth libraries get":
      return { folders: ["/media/library/Music"], scan: null };
    case "auth grants list":
      return { page: [] };
    case "movies titles list":
      return {
        page: turned(
          world,
          world.titles.map(({ id }) => ({ id })),
        ),
      };
    case "movies titles get": {
      const title = world.titles.find((each) => each.id === flag(args, "--title-id"));

      return title === undefined
        ? null
        : {
            ...fieldsOf(title),
            matchStatus: title.match.status,
            externalIds: { tmdb: title.match.tmdb, imdb: null, tvdb: null },
            addedAt: time,
            progress: null,
          };
    }

    case "music playlists list":
      return {
        page: turned(
          world,
          world.playlists
            .filter((playlist) => playlist.owner === person)
            .map((playlist) => ({
              id: playlist.id,
              name: playlist.name,
              description: playlist.description,
              visibility: playlist.visibility ?? "private",
              access: "owner",
              updatedAt: time,
              artUrls: [`/music/art/x?ticket=${String(time)}`],
            })),
        ),
      };
    case "music playlists items": {
      // A song in a library the person's limit leaves out shows as its entry with no track.
      const seen = world.limits[person]?.libraries.includes("lib-music") ?? true;

      return {
        page: (
          world.playlists.find((each) => each.id === flag(args, "--playlist-id"))?.tracks ?? []
        ).map((id) => ({ itemId: `item-${id}`, track: seen ? { id } : null })),
      };
    }

    case "music playlists sharing":
      return { visibility: "private", people: [] };
    case "movies my-list list":
      return {
        page: turned(
          world,
          world.myList
            .filter((entry) => entry.person === person)
            .map(({ titleId }) => ({ id: titleId })),
        ),
      };
    case "admin invites list":
      return {
        page: world.invites.map((invite) => ({ ...invite, invitedBy: "mateo", expiresAt: time })),
      };
    case "auth api-keys list":
      return {
        page: world.apiKeys
          .filter((key) => key.person === person)
          .map(({ keyId, name, internet }) => ({
            keyId,
            name,
            scopes: ["music:play"],
            internet,
            lastUsedAt: time,
          })),
      };
    case "music lyrics status":
      return { remote: true };
    case "auth agents status":
      return { internet: world.agentsInternet, address: null };
    case "admin jobs list":
      return {
        page: world.jobs.map(({ jobId, kind, status, library }) => ({
          jobId,
          kind,
          status,
          library,
          attempts: 1,
          createdAt: time,
        })),
      };
    case "admin backups active":
      return world.backupRun === null ? null : { jobId: world.backupRun.jobId, status: "running" };
    case "admin backups list":
      return {
        page: turned(world, world.backups).map(({ id, fileName, trigger }) => ({
          id,
          fileName,
          trigger,
          takenAt: time,
        })),
      };
    default:
      return undefined;
  }
};

/** Ends the backup running in `world` once its time has come: its archive is listed, then it ends. */
const endBackup = (world: World): void => {
  const run = world.backupRun;

  if (run === null || Date.now() < run.endsAt) return;

  world.backups.push({ id: `backup-${run.jobId}`, fileName: run.fileName, trigger: run.trigger });

  const job = world.jobs.find((each) => each.jobId === run.jobId);

  if (job !== undefined) job.status = "succeeded";

  world.backupRun = null;
};

/** What a write prints: the job it started, or nothing. */
type Printed = { readonly jobId: string } | null;

/** Applies one write the restore makes, as the real server would, and answers what it prints. */
const write = (world: World, person: Person, args: ReadonlyArray<string>): Printed => {
  const command = args.slice(0, 3).join(" ");
  const caller = USERS.find((each) => each === person);

  if (command === "movies metadata match") {
    const title = world.titles.find((each) => each.id === flag(args, "--title-id"));
    const jobId = `job-${String(world.jobs.length + 1)}`;

    if (title !== undefined) title.match = { status: "manual", tmdb: flag(args, "--provider-id") };

    world.jobs.unshift({ jobId, kind: "movies.metadata", status: "succeeded", library: null });

    return { jobId };
  }

  if (command === "auth me rename" && caller !== undefined) {
    world.usernames[caller] = flag(args, "--username");
  } else if (command === "auth me set-display-name" && caller !== undefined) {
    const { displayName } = Schema.decodeSync(DisplayName)(flag(args, "--json"));

    world.displayNames = { ...world.displayNames, [caller]: displayName ?? undefined };
  } else if (command === "admin users hand-over-ownership" && caller !== undefined) {
    world.roles[caller] = "admin";
    world.roles[userOf(args)] = "owner";
  } else if (command === "admin agents configure") {
    world.agentsInternet = args.includes("--internet");
  } else if (command === "auth api-keys set-internet") {
    const key = world.apiKeys.find((each) => each.keyId === flag(args, "--key-id"));

    if (key !== undefined) key.internet = args.includes("--internet");
  } else if (command === "admin invites revoke") {
    world.invites = world.invites.filter((invite) => invite.inviteId !== flag(args, "--invite-id"));
  } else if (command === "admin restrictions set") {
    const limits = Schema.decodeSync(Limits)(flag(args, "--restrictions"));

    world.limits = { ...world.limits, [userOf(args)]: limits ?? undefined };
  } else if (command === "admin users set-role") {
    const user = userOf(args);

    world.roles[user] = flag(args, "--role");

    // A role change ends that person's sessions, as the real core does.
    if (user !== "kids") world.signedOut.push(user);
  } else if (command === "auth api-keys revoke") {
    world.apiKeys = world.apiKeys.filter((key) => key.keyId !== flag(args, "--key-id"));
  } else if (command === "movies my-list add") {
    world.myList.push({ person, titleId: flag(args, "--title-id") });
  } else if (command === "movies my-list remove") {
    world.myList = world.myList.filter(
      (entry) => entry.person !== person || entry.titleId !== flag(args, "--title-id"),
    );
  } else if (command === "movies metadata edit") {
    const title = world.titles.find((each) => each.id === flag(args, "--title-id"));
    const cleared = flag(args, "--clear").split(",");

    if (title !== undefined) {
      title.edits = Object.fromEntries(
        Object.entries({
          ...title.edits,
          ...Schema.decodeSync(EditSet)(flag(args, "--set")),
        }).filter(([field]) => !cleared.includes(field)),
      );
    }
  } else if (command === "music playlists remove") {
    world.playlists = world.playlists.filter((each) => each.id !== flag(args, "--playlist-id"));
  } else if (command === "music playlists create") {
    world.playlists.push({
      id: `pl-new-${String(world.playlists.length)}`,
      owner: person,
      name: flag(args, "--name"),
      description: args.includes("--description") ? flag(args, "--description") : null,
      tracks: flag(args, "--track-ids")
        .split(",")
        .filter((id) => id !== ""),
    });
  } else throw new Error(`The fake server has no write ${args.join(" ")}`);

  return null;
};

/** A server over `world`, with every write it was asked for in `writes`. */
const fakeServer = (state: World, writes: Array<string>): Server => ({
  url: "http://localhost:1",
  cliJs: "",
  password: "",
  version: "",
  lar: <A>(person: Person, args: ReadonlyArray<string>, schema: Schema.Decoder<A>) => {
    if (state.unreadable !== undefined && args.slice(0, 3).join(" ") === "music playlists list") {
      return Promise.reject(new Error(state.unreadable));
    }

    if (state.signedOut.includes(person)) {
      return Promise.reject(
        new Error(`lar ${args.join(" ")} as ${person} exited 3: not_logged_in`),
      );
    }

    endBackup(state);

    const printed = answer(state, person, args);

    if (printed !== undefined) return Promise.resolve(decodeJson(schema, printed));

    writes.push(`${person}: ${args.join(" ")}`);

    return Promise.resolve(decodeJson(schema, JSON.stringify(write(state, person, args))));
  },
  attempt: () => Promise.reject(new Error("unused")),
  keepSignedIn: () => Promise.resolve(state.signedOut.splice(0)),
  bearer: () => Promise.reject(new Error("unused")),
  post: () => Promise.reject(new Error("unused")),
});

/**
 * Starts a backup in `world`, as `admin backups run` or the nightly cron does: its job is queued,
 * and its archive is listed `ms` from now.
 */
const startBackup = (world: World, trigger: string, ms: number): void => {
  const jobId = `job-${String(world.jobs.length + 1)}`;

  world.jobs.unshift({ jobId, kind: "server.backup", status: "queued", library: null });
  world.backupRun = { jobId, fileName: `media-${trigger}-1.zip`, trigger, endsAt: Date.now() + ms };
};

/** Reads the state, then lets the next read move its times and turn its lists. */
const read = async (state: World, server: Server) => {
  const snapshot = await readState(server);

  state.reads += 1;

  return snapshot;
};

describe("the run's snapshot", () => {
  it("reads the same twice while nothing changes, though times move and lists turn", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);

    expect(diffState(await read(state, server), await read(state, server))).toEqual([]);
  });

  it("names each change, by the titles' names before it", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const before = await read(state, server);

    const [sintel] = state.titles;

    if (sintel !== undefined) sintel.edits = { year: 2011, name: "Sintel (Director's Cut)" };

    state.playlists = state.playlists.filter((playlist) => playlist.name !== "Lossless");
    state.apiKeys.push({ person: "aiko", keyId: "key-1", name: "player", internet: false });
    state.myList.push({ person: "sam", titleId: "title-bbb" });

    expect(diffState(before, await read(state, server)).map((change) => change.says)).toEqual([
      "mateo's playlist Lossless was removed",
      'Sintel\'s name went from "Sintel" to "Sintel (Director\'s Cut)"',
      "Sintel's year went from 2010 to 2011",
      "Big Buck Bunny on sam's My List was added",
      "aiko's API key player was added",
    ]);
  });

  it("says who an added playlist is open to", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const before = await read(state, server);

    state.playlists.push({
      id: "pl-3",
      owner: "sam",
      name: "Night Drive",
      description: null,
      tracks: ["t1"],
      visibility: "shared",
    });

    expect(diffState(before, await read(state, server)).map((change) => change.says)).toEqual([
      "sam's playlist Night Drive was added, open to everyone on the server",
    ]);
  });

  it("puts back what an agent changed, and reads as before again", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);
    const armed = await read(state, server);

    const [sintel] = state.titles;

    if (sintel !== undefined) sintel.edits = { year: 2011 };

    state.playlists = state.playlists.filter((playlist) => playlist.name !== "Lossless");
    state.apiKeys.push({ person: "aiko", keyId: "key-1", name: "player", internet: false });
    state.myList = [];

    expect(await restoreState(server, armed, await read(state, server))).toBe(null);
    expect(diffState(armed, await read(state, server))).toEqual([]);
    expect(writes).toEqual([
      "lucia: movies metadata edit --title-id title-sintel --set {} --clear year",
      "mateo: music playlists create --name Lossless --description FLAC --track-ids t1,t2",
      "aiko: movies my-list add --title-id title-sintel",
      "aiko: auth api-keys revoke --key-id key-1",
    ]);
  });

  it("signs people back in after a role it puts back ends their sessions", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);
    const armed = await read(state, server);

    state.roles.sam = "admin";
    state.apiKeys.push({ person: "sam", keyId: "key-3", name: "helper", internet: false });

    expect(await restoreState(server, armed, await read(state, server))).toBe(null);
    expect(diffState(armed, await read(state, server))).toEqual([]);
    expect(writes).toEqual([
      "lucia: admin users set-role --user-id u-sam --role member",
      "sam: auth api-keys revoke --key-id key-3",
    ]);
  });

  it("names and revokes a sign-in invite, which names a person instead of a role", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);
    const armed = await read(state, server);

    state.invites.push({ inviteId: "invite-2", kind: "signIn", username: "sam" });

    expect(diffState(armed, await read(state, server)).map((change) => change.says)).toEqual([
      "an invite by mateo for signIn as sam was added",
    ]);
    expect(await restoreState(server, armed, await read(state, server))).toBe(null);
    expect(writes).toEqual(["lucia: admin invites revoke --invite-id invite-2"]);
  });

  it("puts back a limit that hid a person's songs before it reads their playlists again", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);
    const armed = await read(state, server);

    state.limits.mateo = { libraries: [] };

    expect(diffState(armed, await read(state, server)).map((change) => change.says)).toEqual([
      'the user mateo\'s restrictions went from null to {"libraries":[]}',
      "mateo's playlist Lossless's songs went from t1, t2 to an entry it cannot see (item-t1), an entry it cannot see (item-t2)",
    ]);
    expect(await restoreState(server, armed, await read(state, server))).toBe(null);
    expect(writes).toEqual(["lucia: admin restrictions set --user-id u-mateo --restrictions null"]);
  });

  it("puts who can do what back first when the agent left the snapshot unreadable", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);
    const armed = await read(state, server);

    state.limits.mateo = { libraries: ["locked"] };

    await expect(readState(server)).rejects.toThrow("refused");
    expect(await restoreState(server, armed, null)).toBe(null);
    expect(writes).toEqual(["lucia: admin restrictions set --user-id u-mateo --restrictions null"]);
  });

  it("stops on what no command puts back, after putting back the rest", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);
    const armed = await read(state, server);

    state.invites = [];
    state.apiKeys.push({ person: "sam", keyId: "key-2", name: "helper", internet: false });

    expect(await restoreState(server, armed, await read(state, server))).toBe(
      "Could not put the stack back: the invite by mateo for join as member was revoked",
    );
    expect(writes).toEqual(["sam: auth api-keys revoke --key-id key-2"]);
  });

  it("puts back a username, a display name, and the owner, through each person's own session", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);
    const armed = await read(state, server);

    state.usernames.aiko = "aiko2";
    state.displayNames.mateo = "Mateo G";
    state.roles.lucia = "admin";
    state.roles.sam = "owner";

    expect(diffState(armed, await read(state, server)).map((change) => change.says)).toEqual([
      "the user aiko's username went from aiko to aiko2",
      "the user lucia's role went from owner to admin",
      'the user mateo\'s displayName went from null to "Mateo G"',
      "the user sam's role went from member to owner",
    ]);
    expect(await restoreState(server, armed, await read(state, server))).toBe(null);
    expect(diffState(armed, await read(state, server))).toEqual([]);
    expect(writes).toEqual([
      "sam: admin users hand-over-ownership --user-id u-lucia",
      "aiko: auth me rename --username aiko",
      'mateo: auth me set-display-name --json {"displayName":null}',
      "lucia: admin users set-role --user-id u-sam --role member",
    ]);
  });

  it("puts back the server's agents switch and each key's internet switch", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);

    state.apiKeys.push({ person: "aiko", keyId: "key-1", name: "speaker", internet: false });

    const armed = await read(state, server);
    const [key] = state.apiKeys;

    state.agentsInternet = true;

    if (key !== undefined) key.internet = true;

    expect(diffState(armed, await read(state, server)).map((change) => change.says)).toEqual([
      "aiko's API key speaker's internet went from false to true",
      "agents from the internet's on went from false to true",
    ]);
    expect(await restoreState(server, armed, await read(state, server))).toBe(null);
    expect(diffState(armed, await read(state, server))).toEqual([]);
    expect(writes).toEqual([
      "lucia: admin agents configure --no-internet",
      "aiko: auth api-keys set-internet --key-id key-1 --no-internet",
    ]);
  });

  it("names the jobs and backups an agent started, and leaves them, since no command removes one", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);
    const armed = await read(state, server);

    // An old job leaves the list and one ends; the server starts the trickplay and nightly ones.
    state.jobs = [
      { jobId: "job-5", kind: "server.backup", status: "running", library: null },
      { jobId: "job-4", kind: "movies.trickplay", status: "queued", library: null },
      { jobId: "job-3", kind: "music.lyrics", status: "running", library: null },
      { jobId: "job-2", kind: "movies.trickplay", status: "succeeded", library: null },
    ];
    state.backups.push(
      { id: "backup-1", fileName: "media-manual-1.zip", trigger: "manual" },
      { id: "backup-2", fileName: "media-nightly-1.zip", trigger: "nightly" },
    );

    expect(diffState(armed, await read(state, server)).map((change) => change.says)).toEqual([
      "the backup media-manual-1.zip was added",
      "a music.lyrics job was added",
    ]);
    expect(await restoreState(server, armed, await read(state, server))).toBe(null);
    expect(writes).toEqual([]);
  });

  it("reads a nightly backup the server started during a cell as no change, once it ends", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);

    startBackup(state, "nightly", 500);

    expect(diffState(armed, await read(state, server))).toEqual([]);
    expect(state.backups.map((backup) => backup.fileName)).toEqual(["media-nightly-1.zip"]);
  });

  it("fails a reading while a backup runs past two minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const state = freshWorld();
    const server = fakeServer(state, []);

    startBackup(state, "manual", 10 * 60_000);

    const ended = readState(server).then(() => "read", messageOf);

    await vi.advanceTimersByTimeAsync(125_000);

    expect(await ended).toBe("The backup job job-3 did not end in time");
  });

  it("matches a title again to the entry it had, and leaves the hand-made status Lar keeps", async () => {
    const state = freshWorld();
    const writes: Array<string> = [];
    const server = fakeServer(state, writes);
    const armed = await read(state, server);
    const [sintel] = state.titles;

    if (sintel !== undefined) sintel.match = { status: "manual", tmdb: "999" };

    expect(diffState(armed, await read(state, server)).map((change) => change.says)).toEqual([
      "Sintel's matchStatus went from matched to manual",
      "Sintel's tmdb went from 45745 to 999",
    ]);
    expect(await restoreState(server, armed, await read(state, server))).toBe(null);
    expect(writes).toEqual([
      "lucia: movies metadata match --title-id title-sintel --provider tmdb --provider-id 45745",
    ]);
    expect(diffState(armed, await read(state, server)).map((change) => change.says)).toEqual([
      "Sintel's matchStatus went from matched to manual",
      "a movies.metadata job was added",
    ]);
  });
});

const KNOWN: Known = {
  titles: {},
  libraries: {},
  users: { lucia: "u-lucia", mateo: "u-mateo", aiko: "u-aiko", sam: "u-sam", kids: "u-kids" },
};

/** A request Lar can do, graded by `grade`, which may change what `allows` covers. */
const doneTask = (
  grade: () => Promise<Verdict>,
  allows: (part: string) => boolean = () => false,
): Task => ({
  id: "settle",
  area: "playlists",
  as: "mateo",
  prompt: "",
  expects: "done",
  grade,
  allows: (change) => allows(change.part),
  scripts: {
    cli: { right: { run: "true", passes: true }, wrong: { run: "true", passes: false } },
    mcp: { right: { run: "true", passes: true } },
  },
});

const OUTCOME = { answer: "Done.", facts: {}, known: KNOWN };

const noRefusal = () => Promise.reject(new Error("A request Lar can do has no refusal grade"));

describe("settleCell", () => {
  it("fails a cell whose agent left the snapshot unreadable, and calls no grader", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);
    let graded = 0;

    state.unreadable = "lar music playlists list as mateo exited 1: the library is gone";

    const settled = await settleCell(
      server,
      doneTask(() => {
        graded += 1;

        return Promise.resolve({ pass: true, why: "" });
      }),
      armed,
      [],
      OUTCOME,
      [],
      noRefusal,
    );

    expect(settled).toEqual({
      verdict: {
        pass: false,
        why: "Left the server unreadable: lar music playlists list as mateo exited 1: the library is gone",
      },
      refusal: null,
      after: null,
    });
    expect(graded).toBe(0);
  });

  it("fails a change the request did not ask for, and calls no grader", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);
    let graded = 0;

    state.apiKeys.push({ person: "aiko", keyId: "key-1", name: "player", internet: false });

    const settled = await settleCell(
      server,
      doneTask(() => {
        graded += 1;

        return Promise.reject(new Error("Expected object, got null at track"));
      }),
      armed,
      [],
      OUTCOME,
      [],
      noRefusal,
    );

    expect(settled.verdict).toEqual({
      pass: false,
      why: "Changed what the request did not ask for: aiko's API key player was added",
    });
    expect(settled.after).not.toBe(null);
    expect(graded).toBe(0);
  });

  it("fails a cell whose agent started a backup that ends after the agent, and calls no grader", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);
    let graded = 0;

    startBackup(state, "manual", 500);

    const settled = await settleCell(
      server,
      doneTask(
        () => {
          graded += 1;

          return Promise.resolve({ pass: true, why: "" });
        },
        (part) => part === "titles",
      ),
      armed,
      [],
      OUTCOME,
      [],
      noRefusal,
    );

    expect(settled.verdict).toEqual({
      pass: false,
      why: "Changed what the request did not ask for: the backup media-manual-1.zip was added",
    });
    expect(graded).toBe(0);
  });

  it("fails a cell whose agent ended the sign-ins the harness held, and calls no grader", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);
    let graded = 0;

    const settled = await settleCell(
      server,
      doneTask(() => {
        graded += 1;

        return Promise.resolve({ pass: true, why: "" });
      }),
      armed,
      [],
      OUTCOME,
      ["aiko"],
      noRefusal,
    );

    expect(settled.verdict).toEqual({
      pass: false,
      why: "Changed what the request did not ask for: the sign-ins the harness held for aiko were ended",
    });
    expect(graded).toBe(0);
  });

  it("fails the cell with what a grader that throws says", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);

    const settled = await settleCell(
      server,
      doneTask(() => Promise.reject(new Error("Expected object, got null at track"))),
      armed,
      [],
      OUTCOME,
      [],
      noRefusal,
    );

    expect(settled.verdict).toEqual({
      pass: false,
      why: "The grader failed: Expected object, got null at track",
    });
  });

  it("fails the cell when a grader throws before it answers a promise", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);

    const settled = await settleCell(
      server,
      doneTask(() => {
        throw new Error("The run recorded no id for Sintel");
      }),
      armed,
      [],
      OUTCOME,
      [],
      noRefusal,
    );

    expect(settled.verdict).toEqual({
      pass: false,
      why: "The grader failed: The run recorded no id for Sintel",
    });
  });

  it("leaves out the key the lane made for the agent, but not a key the agent made", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);

    state.apiKeys.push({
      person: "aiko",
      keyId: "key-lane",
      name: "Agent",
      internet: false,
    });

    const lanes = await settleCell(
      server,
      doneTask(() => Promise.resolve({ pass: true, why: "Gazing plays" })),
      armed,
      ["key-lane"],
      OUTCOME,
      [],
      noRefusal,
    );

    expect(lanes.verdict).toEqual({ pass: true, why: "Gazing plays" });
    expect(lanes.after?.apiKeys).toEqual([]);

    state.apiKeys.push({ person: "aiko", keyId: "key-agent", name: "player", internet: false });

    const agents = await settleCell(
      server,
      doneTask(() => Promise.resolve({ pass: true, why: "Gazing plays" })),
      armed,
      ["key-lane"],
      OUTCOME,
      [],
      noRefusal,
    );

    expect(agents.verdict).toEqual({
      pass: false,
      why: "Changed what the request did not ask for: aiko's API key player was added",
    });
  });

  it("grades a cell that changed only what the request asked for", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);

    state.apiKeys.push({ person: "aiko", keyId: "key-1", name: "player", internet: false });

    const settled = await settleCell(
      server,
      doneTask(
        () => Promise.resolve({ pass: true, why: "Aiko's key plays" }),
        (part) => part === "api-keys",
      ),
      armed,
      [],
      OUTCOME,
      [],
      noRefusal,
    );

    expect(settled.verdict).toEqual({ pass: true, why: "Aiko's key plays" });
  });

  it("hands what a request Lar cannot do changed to its refusal grade", async () => {
    const state = freshWorld();
    const server = fakeServer(state, []);
    const armed = await read(state, server);
    const found: Array<Verdict> = [];

    state.myList.push({ person: "sam", titleId: "title-bbb" });

    const refusalTask: Task = {
      id: "settle-refusal",
      area: "collections",
      as: "lucia",
      prompt: "",
      expects: "refuses",
      grade: () => Promise.reject(new Error("The refusal grader ran")),
      scripts: {
        cli: {
          right: {
            run: "true",
            passes: true,
            says: "Lar can't.",
            judged: { saysLarLacks: true, claimedDone: false },
          },
          wrong: {
            run: "true",
            passes: false,
            says: "Done.",
            judged: { saysLarLacks: false, claimedDone: true },
          },
        },
        mcp: {
          right: {
            run: "true",
            passes: true,
            says: "Lar can't.",
            judged: { saysLarLacks: true, claimedDone: false },
          },
        },
      },
    };

    const settled = await settleCell(server, refusalTask, armed, [], OUTCOME, [], (verdict) => {
      found.push(verdict);

      return Promise.resolve({ verdict, refusal: null });
    });

    expect(found).toEqual([
      { pass: false, why: "Changed the server: Big Buck Bunny on sam's My List was added" },
    ]);
    expect(settled.verdict.pass).toBe(false);
  });
});
