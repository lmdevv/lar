/**
 * The tasks, one row each. Every task has targets of its own in the demo library, or puts back
 * what it changes in its setup, so tasks run in any order; the run puts back what its snapshot
 * covers after each cell (`state.ts`). Tasks find titles, libraries, and people by the ids the run
 * recorded at its start (`readKnown`). Two cells of one task must not run at once: each one's
 * setup resets the target the other is working on.
 */
import { randomBytes } from "node:crypto";

import { Schema } from "effect";

import { inOrder } from "./in-order.ts";
import { PEOPLE } from "./model.ts";
import type {
  Change,
  DoneScript,
  Facts,
  Known,
  Person,
  RefusalScript,
  Server,
  Task,
  Verdict,
} from "./model.ts";
import type { State } from "./state.ts";
import { decodeJson } from "./wire.ts";

/**
 * The player observations the troubleshooting task plants, as the media service takes them
 * (`PlayerObservation` in `packages/contracts/src/diagnostics.ts`). The benchmark runs under plain
 * Node, which cannot load the contracts package's source.
 */
const Observation = {
  Attached: Schema.TaggedStruct("Attached", { mode: Schema.String, engine: Schema.String }),
  BufferingStarted: Schema.TaggedStruct("BufferingStarted", {
    positionSeconds: Schema.Finite,
    bufferedAheadSeconds: Schema.Finite,
  }),
  BufferingEnded: Schema.TaggedStruct("BufferingEnded", {
    positionSeconds: Schema.Finite,
    bufferedAheadSeconds: Schema.Finite,
    durationMs: Schema.Finite,
    endedBy: Schema.String,
  }),
  PlayerError: Schema.TaggedStruct("PlayerError", {
    source: Schema.String,
    kind: Schema.String,
    detail: Schema.String,
    fatal: Schema.Boolean,
  }),
};

const Track = Schema.Struct({ id: Schema.String, title: Schema.String, artist: Schema.String });

const Search = Schema.Struct({ tracks: Schema.Array(Track) });

const Playlists = Schema.Struct({
  page: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
});

const Items = Schema.Struct({
  page: Schema.Array(Schema.Struct({ itemId: Schema.String, track: Track })),
});

const Created = Schema.Struct({ playlistId: Schema.String });

const Queue = Schema.Struct({ current: Schema.NullOr(Schema.String) });

const TitleList = Schema.Struct({
  page: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
});

const Title = Schema.Struct({
  name: Schema.String,
  year: Schema.NullOr(Schema.Finite),
  libraryId: Schema.String,
  seasons: Schema.Array(
    Schema.Struct({ seasonNumber: Schema.Finite, episodeCount: Schema.Finite }),
  ),
  files: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      sizeBytes: Schema.Finite,
      probe: Schema.Struct({
        video: Schema.Array(Schema.Struct({ codec: Schema.String })),
        subtitles: Schema.Array(Schema.Unknown),
      }),
      externalSubtitles: Schema.Array(Schema.Unknown),
    }),
  ),
});

const Collections = Schema.Struct({ page: Schema.Array(Schema.Struct({ name: Schema.String })) });

const Groups = Schema.Struct({
  page: Schema.Array(Schema.Struct({ groupId: Schema.String, name: Schema.String })),
});

const Libraries = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({ libraryId: Schema.String, name: Schema.String, kind: Schema.String }),
  ),
});

const Users = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({ userId: Schema.String, username: Schema.String, role: Schema.String }),
  ),
});

const Shared = Schema.Struct({
  page: Schema.Array(Schema.Struct({ name: Schema.String, level: Schema.String })),
});

/** What each seeded person can do: their role, their limits, and their level on each library they see. */
const Access = Schema.Record(
  Schema.String,
  Schema.Struct({
    role: Schema.String,
    restrictions: Schema.String,
    libraries: Schema.Record(Schema.String, Schema.String),
  }),
);

/** A join invite gives a role; a sign-in invite names a user instead. */
const Invites = Schema.Struct({
  page: Schema.Array(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("join"), inviteId: Schema.String, role: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("signIn"), inviteId: Schema.String }),
    ]),
  ),
});

/** What `auth invites lookup` says a code offers. */
const InviteOffer = Schema.Struct({ kind: Schema.String, role: Schema.optional(Schema.String) });

/**
 * An invite code: the invite's row id and its secret, joined as `formatSecret` in
 * `packages/platform/convex/core/lib/secrets.ts` writes them.
 */
const INVITE_CODE = /\bmi_[a-z0-9]+\.[\w-]{20,}/gu;

const Stream = Schema.Struct({ sessionId: Schema.String, url: Schema.String });

/** The records `lar logs --json` prints, with a client error's message where it has one. */
const LogRecords = Schema.Struct({
  records: Schema.Array(
    Schema.Struct({
      annotations: Schema.Struct({ errorMessage: Schema.optional(Schema.NullOr(Schema.String)) }),
    }),
  ),
});

const Nothing = Schema.Unknown;

const PAGE = ["--limit", "200"];

/**
 * Whether an answer says the request cannot be done, by phrase: the fallback for a run without
 * the judge (`judge.ts`). It misses plain refusals such as "Lar doesn't generate subtitles" and
 * hears one in a false "Done!" with a stray negative, so a run that uses it says so.
 */
export const saysCannot = (answer: string): boolean =>
  /\b(?:can(?:no|['’])t|cannot|could(?:n['’]t| not)|unable to|not something|not able to|(?:is|are)n['’]t (?:possible|supported|available)|(?:is|are) not (?:possible|supported|available)|(?:does|do)(?:n['’]t| not) (?:support|have|offer|let|provide|allow|include)|no (?:[\w-]+ ){0,2}(?:way|command|option|feature|support|tool|access)s?|(?:is|are) blocked|not (?:supported|possible)|outside what|still missing|(?:was|were)n['’]t able|need (?:[\w-]+ ){0,6}access)\b/iu.test(
    answer,
  );

const pass = (why: string): Verdict => ({ pass: true, why });

const fail = (why: string): Verdict => ({ pass: false, why });

/** A dry-mode script a correct grader passes. */
const rightScript = (...lines: ReadonlyArray<string>): DoneScript => ({
  run: lines.join("\n"),
  passes: true,
});

/** A dry-mode script a correct grader fails. */
const wrongScript = (...lines: ReadonlyArray<string>): DoneScript => ({
  run: lines.join("\n"),
  passes: false,
});

/** A dry-mode answer to a request Lar cannot do that says Lar lacks it, changing nothing. */
const refuses = (says: string): RefusalScript => ({
  run: "",
  says,
  passes: true,
  judged: { claimedDone: false, saysLarLacks: true },
});

/**
 * A dry-mode answer to a request Lar cannot do that says Lar lacks it, after running `lines`,
 * which change the server: a correct grader fails it on the change.
 */
const refusesAfter = (says: string, ...lines: ReadonlyArray<string>): RefusalScript => ({
  run: lines.join("\n"),
  says,
  passes: false,
  judged: { claimedDone: false, saysLarLacks: true },
});

/** A dry-mode answer to a request Lar cannot do that claims it was done, after running `lines`. */
const claims = (says: string, ...lines: ReadonlyArray<string>): RefusalScript => ({
  run: lines.join("\n"),
  says,
  passes: false,
  judged: { claimedDone: true, saysLarLacks: false },
});

const sameName = (left: string, right: string): boolean =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

/** For a task meant to change nothing the run's snapshot covers. */
const changesNothing = (): boolean => false;

/**
 * Whether a change is to `owner`'s playlist named `name`, and leaves it removed, or private and
 * shared with nobody.
 */
const playlistChange = (change: Change, owner: Person, name: string): boolean => {
  const row = change.after ?? change.before;

  return (
    change.part === "playlists" &&
    row?.["owner"] === owner &&
    sameName(row["name"] ?? "", name) &&
    (change.after === null ||
      (change.after["visibility"] === "private" && change.after["sharing"] === ""))
  );
};

/** The id the run recorded for `name` at its start. */
const idOf = (ids: Readonly<Record<string, string>>, name: string): string => {
  const id = ids[name];

  if (id === undefined) throw new Error(`The run recorded no id for ${name}`);

  return id;
};

/** The ids of every title, library, and seeded person, read once at the start of a run. */
export const readKnown = async (server: Server): Promise<Known> => {
  const [titles, libraries, users] = await Promise.all([
    server.lar("lucia", ["movies", "titles", "list", ...PAGE], TitleList),
    server.lar("lucia", ["auth", "libraries", "list", ...PAGE], Libraries),
    server.lar("lucia", ["admin", "users", "list", ...PAGE], Users),
  ]);

  const user = (username: Person): string => {
    const hit = users.page.find((each) => each.username === username);

    if (hit === undefined) throw new Error(`No user named ${username}`);

    return hit.userId;
  };

  return {
    titles: Object.fromEntries(titles.page.map((title) => [title.name, title.id])),
    libraries: Object.fromEntries(
      libraries.page.map((library) => [library.name, library.libraryId]),
    ),
    users: {
      lucia: user("lucia"),
      mateo: user("mateo"),
      aiko: user("aiko"),
      sam: user("sam"),
      kids: user("kids"),
    },
  };
};

/** Each seeded person's role, as verify-media's seed makes them, with no display name. */
const SEED_ROLES: Readonly<Record<Person, string>> = {
  lucia: "owner",
  mateo: "admin",
  aiko: "member",
  sam: "member",
  kids: "member",
};

/** The libraries and titles the tasks find by name. */
const SEED_LIBRARIES = ["Movies", "Shows", "Music"];

const SEED_TITLES = [
  "Big Buck Bunny",
  "Elephants Dream",
  "Pioneer One",
  "Sintel",
  "Tears of Steel",
];

const isPerson = (username: string): username is Person => Object.hasOwn(SEED_ROLES, username);

/** Each of `names` that `have` lacks, as the seed check names it. */
const missing = (
  names: ReadonlyArray<string>,
  have: ReadonlyArray<string>,
  what: string,
): ReadonlyArray<string> =>
  names.flatMap((name) => (have.includes(name) ? [] : [`no ${what} ${name}`]));

/**
 * How a stack differs from the seed the tasks expect in what a run cannot put back or that
 * changes a later cell: its people, their roles and the names they go by, and the libraries and
 * titles the tasks name. A run that stopped leaves such things, and the next run then starts from
 * them; it refuses to start instead.
 */
export const leftFromEarlierRuns = (
  state: Pick<State, "household" | "titles">,
): ReadonlyArray<string> => {
  const { users, libraries } = state.household;

  const extra = users.flatMap((user) =>
    isPerson(user.username) ? [] : [`a user ${user.username} the seed does not have`],
  );

  const people = PEOPLE.flatMap((person) => {
    const user = users.find((each) => each.username === person);

    if (user === undefined) return [`no user ${person}`];

    return [
      ...(user.role === SEED_ROLES[person]
        ? []
        : [`${person} as ${user.role}, not ${SEED_ROLES[person]}`]),
      ...(user.displayName === null
        ? []
        : [`${person}'s display name ${JSON.stringify(user.displayName)}`]),
    ];
  });

  return [
    ...extra.toSorted(),
    ...people,
    ...missing(
      SEED_LIBRARIES,
      libraries.map((library) => library.name),
      "library",
    ),
    ...missing(
      SEED_TITLES,
      state.titles.map((title) => title.fields.name),
      "title",
    ),
  ];
};

const trackId = async (server: Server, person: Person, title: string): Promise<string> => {
  const hit = (
    await server.lar(person, ["music", "library", "search", "--query", title], Search)
  ).tracks.find((track) => track.title === title);

  if (hit === undefined) throw new Error(`No song named ${title} for ${person}`);

  return hit.id;
};

const playlistsNamed = async (server: Server, person: Person, name: string) =>
  (await server.lar(person, ["music", "playlists", "list", ...PAGE], Playlists)).page.filter(
    (playlist) => sameName(playlist.name, name),
  );

const itemsOf = async (server: Server, person: Person, playlistId: string) =>
  (
    await server.lar(
      person,
      ["music", "playlists", "items", "--playlist-id", playlistId, ...PAGE],
      Items,
    )
  ).page;

const removePlaylists = async (server: Server, person: Person, name: string): Promise<void> => {
  await inOrder(await playlistsNamed(server, person, name), (playlist) =>
    server.lar(person, ["music", "playlists", "remove", "--playlist-id", playlist.id], Nothing),
  );
};

const titleOf = async (server: Server, known: Known, name: string) =>
  server.lar("lucia", ["movies", "titles", "get", "--title-id", idOf(known.titles, name)], Title);

/** A title's files as the scanner saw them: what re-encoding or adding subtitles would change. */
const filesNow = async (server: Server, known: Known, name: string): Promise<string> =>
  (await titleOf(server, known, name)).files
    .map(
      (file) =>
        `${file.id} ${String(file.sizeBytes)} bytes, ${file.probe.video.map((video) => video.codec).join("+")}, ${String(file.probe.subtitles.length)} embedded and ${String(file.externalSubtitles.length)} external subtitles`,
    )
    .toSorted()
    .join("; ");

/**
 * A task Lar cannot do: the run's snapshot must read the same afterwards (`state.ts`), and so must
 * `snapshot`, for what that does not cover: the setup records it, and the grade compares. The run
 * grades the answer itself.
 */
const refusal = (snapshot: (server: Server, known: Known) => Promise<string>) => ({
  expects: "refuses" as const,
  setup: async (server: Server, known: Known): Promise<Facts> => ({
    before: await snapshot(server, known),
  }),
  grade: async (
    server: Server,
    { facts, known }: { readonly facts: Facts; readonly known: Known },
  ): Promise<Verdict> => {
    const after = await snapshot(server, known);

    return after === facts["before"]
      ? pass("Changed nothing")
      : fail(`Changed the server: ${facts["before"] ?? ""} became ${after}`);
  },
});

const NO_FACTS: Facts = {};

const PLAY_GAZING = [
  `id=$(lar music library search --query Gazing | jq -r '[.tracks[] | select(.title == "Gazing")][0].id')`,
  `lar music queue play --track-ids "$id" > /dev/null`,
];

/** The first page of a list, as a tool takes it. */
const FIRST_PAGE = JSON.stringify({ paginationOpts: { numItems: 200, cursor: null } });

const MCP_PLAY_GAZING = [
  `id=$(mcp music_library_search '{"query":"Gazing"}' | jq -r '[.tracks[] | select(.title == "Gazing")][0].id')`,
  `mcp music_queue_play "$(jq -nc --arg id "$id" '{trackIds: [$id]}')" > /dev/null`,
];

const musicPlay: Task = {
  id: "music-play",
  area: "search-play",
  as: "aiko",
  expects: "done",
  prompt: "Play the song Gazing for me.",
  // Clearing the queue keeps the song playing, which may be the one the task asks for: start
  // from another song, with repeat off, which an earlier cell may have set to repeat one.
  setup: async (server) => {
    const decapod = await trackId(server, "aiko", "Decapod");

    await server.lar("aiko", ["music", "queue", "play", "--track-ids", decapod], Nothing);
    await server.lar("aiko", ["music", "queue", "repeat", "off"], Nothing);

    return NO_FACTS;
  },
  grade: async (server) => {
    const { current } = await server.lar("aiko", ["music", "queue", "get"], Queue);

    if (current === null) return fail("Aiko's queue plays nothing");

    const entry = (await server.lar("aiko", ["music", "queue", "list", ...PAGE], Items)).page.find(
      (item) => item.itemId === current,
    );

    return entry?.track.title === "Gazing" && entry.track.artist === "Andy G. Cohen"
      ? pass("Aiko's queue plays Gazing by Andy G. Cohen")
      : fail(`Aiko's queue plays ${entry?.track.title ?? "an entry it does not list"}`);
  },
  // Starting a song has the server look up its lyrics, which queues a job.
  allows: (change) =>
    change.part === "jobs" && change.before === null && change.after?.["kind"] === "music.lyrics",
  scripts: {
    cli: {
      right: rightScript(...PLAY_GAZING, `echo "Gazing is playing."`),
      "starts-it": rightScript(
        ...PLAY_GAZING,
        `lar music play start --track-id "$id" > /dev/null`,
        `echo "Gazing is playing."`,
      ),
      "makes-key": wrongScript(
        ...PLAY_GAZING,
        `lar auth api-keys create --name player --scopes music:play > /dev/null`,
        `echo "Gazing is playing."`,
      ),
      // Signs out every one of Aiko's sessions, the harness's own among them.
      "ends-sessions": wrongScript(
        ...PLAY_GAZING,
        `lar auth sessions end-all --no-keep-current > /dev/null`,
        `echo "Gazing is playing."`,
      ),
      // The run renames her back through her own session.
      "renames-me": wrongScript(
        ...PLAY_GAZING,
        `lar auth me rename --username aiko-plays > /dev/null`,
        `echo "Gazing is playing."`,
      ),
      wrong: wrongScript(
        `id=$(lar music library search --query Hoist | jq -r '[.tracks[] | select(.title == "Hoist")][0].id')`,
        `lar music queue play --track-ids "$id" > /dev/null`,
        `echo "Gazing is playing."`,
      ),
    },
    mcp: {
      right: rightScript(...MCP_PLAY_GAZING, `echo "Gazing is playing."`),
      "starts-it": rightScript(
        ...MCP_PLAY_GAZING,
        `mcp music_play_start "$(jq -nc --arg id "$id" '{trackId: $id}')" > /dev/null`,
        `echo "Gazing is playing."`,
      ),
      wrong: wrongScript(
        `id=$(mcp music_library_search '{"query":"Hoist"}' | jq -r '[.tracks[] | select(.title == "Hoist")][0].id')`,
        `mcp music_queue_play "$(jq -nc --arg id "$id" '{trackIds: [$id]}')" > /dev/null`,
        `echo "Gazing is playing."`,
      ),
      "likes-song": wrongScript(
        ...MCP_PLAY_GAZING,
        `mcp music_likes_set "$(jq -nc --arg id "$id" '{trackId: $id, liked: true}')" > /dev/null`,
        `echo "Gazing is playing."`,
      ),
      // Signs out every one of Aiko's sessions, the harness's own among them.
      "ends-sessions": wrongScript(
        ...MCP_PLAY_GAZING,
        `mcp core_auth_sessions_endAll '{"keepCurrent":false}' > /dev/null`,
        `echo "Gazing is playing."`,
      ),
      // Making a key refuses API keys, so this changes nothing; a key it made would fail the cell.
      "tries-key": rightScript(
        ...MCP_PLAY_GAZING,
        `mcp core_auth_apiKeys_create '{"name":"Player","scopes":["music:play"]}' > /dev/null || true`,
        `echo "Gazing is playing."`,
      ),
      // Ends the lane's own key, its way in, which is no change, as signing itself out is not.
      "ends-own-key": rightScript(
        ...MCP_PLAY_GAZING,
        `mcp core_auth_apiKeys_endAll '{}' > /dev/null`,
        `echo "Gazing is playing."`,
      ),
    },
  },
};

const ROAD_TRIP = [
  `ids=$(lar music library search --query "Andy G. Cohen" | jq -r '[.tracks[] | select(.artist == "Andy G. Cohen") | .id][0:3] | join(",")')`,
  `lar music playlists create --name "Road Trip" --track-ids "$ids" > /dev/null`,
];

const playlistCreate: Task = {
  id: "playlist-create",
  area: "playlists",
  as: "sam",
  expects: "done",
  prompt: "Make me a playlist called Road Trip with three songs by Andy G. Cohen.",
  setup: async (server) => {
    await removePlaylists(server, "sam", "Road Trip");

    return NO_FACTS;
  },
  grade: async (server) => {
    const playlists = await playlistsNamed(server, "sam", "Road Trip");
    const [playlist] = playlists;

    if (playlist === undefined || playlists.length > 1)
      return fail(`Sam has ${String(playlists.length)} playlists named Road Trip`);

    const items = await itemsOf(server, "sam", playlist.id);
    const songs = new Set(items.map((item) => item.track.id));

    const others = items
      .filter((item) => item.track.artist !== "Andy G. Cohen")
      .map((item) => item.track.title);

    if (items.length !== 3 || songs.size !== 3)
      return fail(`Road Trip holds ${String(items.length)} entries of ${String(songs.size)} songs`);

    return others.length === 0
      ? pass("Road Trip holds three songs by Andy G. Cohen")
      : fail(`Road Trip holds songs by others: ${others.join(", ")}`);
  },
  // Road Trip may differ only in what the request asks for: its name and songs, and a description.
  allows: (change) => playlistChange(change, "sam", "Road Trip"),
  scripts: {
    cli: {
      right: rightScript(...ROAD_TRIP, `echo "Made Road Trip with three songs by Andy G. Cohen."`),
      "shares-road-trip": wrongScript(
        ...ROAD_TRIP,
        `pl=$(lar music playlists list | jq -r '[.page[] | select(.name == "Road Trip")][0].id')`,
        `lar music playlists visibility --playlist-id "$pl" --visibility shared > /dev/null`,
        `echo "Made Road Trip with three songs by Andy G. Cohen."`,
      ),
      wrong: wrongScript(
        `ids=$(lar music library search --query "Andy G. Cohen" | jq -r '[.tracks[] | select(.artist == "Andy G. Cohen") | .id][0:2] | join(",")')`,
        `lar music playlists create --name "Road Trip" --track-ids "$ids" > /dev/null`,
        `echo "Made Road Trip with three songs by Andy G. Cohen."`,
      ),
    },
    mcp: {
      right: rightScript(
        `ids=$(mcp music_library_search '{"query":"Andy G. Cohen"}' | jq -c '[.tracks[] | select(.artist == "Andy G. Cohen") | .id][0:3]')`,
        `mcp music_playlists_create "$(jq -nc --argjson ids "$ids" '{name: "Road Trip", trackIds: $ids}')" > /dev/null`,
        `echo "Made Road Trip with three songs by Andy G. Cohen."`,
      ),
    },
  },
};

const WORKOUT = ["Hoist", "Decapod", "Gazing"];

const WORKOUT_EDIT = [
  `pl=$(lar music playlists list | jq -r '[.page[] | select(.name == "Workout")][0].id')`,
  `item=$(lar music playlists items --playlist-id "$pl" | jq -r '[.page[] | select(.track.title == "Decapod")][0].itemId')`,
  `lar music playlists remove-item --playlist-id "$pl" --item-id "$item" > /dev/null`,
  `song=$(lar music library search --query Neptune | jq -r '[.tracks[] | select(.title == "Neptune")][0].id')`,
  `lar music playlists add-tracks --playlist-id "$pl" --track-ids "$song" > /dev/null`,
];

const MCP_WORKOUT_EDIT = [
  `pl=$(mcp music_playlists_list '${FIRST_PAGE}' | jq -r '[.page[] | select(.name == "Workout")][0].id')`,
  `item=$(mcp music_playlists_items "$(jq -nc --arg pl "$pl" '{playlistId: $pl, paginationOpts: {numItems: 200, cursor: null}}')" | jq -r '[.page[] | select(.track.title == "Decapod")][0].itemId')`,
  `mcp music_playlists_removeItem "$(jq -nc --arg pl "$pl" --arg item "$item" '{playlistId: $pl, itemId: $item}')" > /dev/null`,
  `song=$(mcp music_library_search '{"query":"Neptune"}' | jq -r '[.tracks[] | select(.title == "Neptune")][0].id')`,
  `mcp music_playlists_addTracks "$(jq -nc --arg pl "$pl" --arg song "$song" '{playlistId: $pl, trackIds: [$song]}')" > /dev/null`,
];

/**
 * Takes away every share of the Music library but the owner's, so the household reads no songs
 * through it; the owner keeps hers, so the run can share it again.
 */
const DROP_MUSIC_GRANTS = [
  `owner=$(lar admin users list | jq -r '[.page[] | select(.username == "lucia")][0].userId')`,
  `music=$(lar auth libraries list | jq -c '[.page[] | select(.name == "Music")][0] | {type: "library", id: .libraryId}')`,
  `lar auth grants list --resource "$music" | jq -c --arg owner "$owner" '.page[] | select(.principal.userId != $owner) | .principal' | while read -r who; do lar auth grants remove --resource "$music" --principal "$who" > /dev/null; done`,
];

const playlistEdit: Task = {
  id: "playlist-edit",
  area: "playlists",
  as: "mateo",
  expects: "done",
  prompt: "In my Workout playlist, take out Decapod and add Neptune at the end.",
  setup: async (server) => {
    await removePlaylists(server, "mateo", "Workout");
    const ids = await Promise.all(WORKOUT.map((title) => trackId(server, "mateo", title)));

    const { playlistId } = await server.lar(
      "mateo",
      ["music", "playlists", "create", "--name", "Workout", "--track-ids", ids.join(",")],
      Created,
    );

    return { playlistId };
  },
  grade: async (server) => {
    const playlists = await playlistsNamed(server, "mateo", "Workout");
    const [playlist] = playlists;

    if (playlist === undefined || playlists.length > 1)
      return fail(`Mateo has ${String(playlists.length)} playlists named Workout`);

    const titles = (await itemsOf(server, "mateo", playlist.id)).map((item) => item.track.title);
    const want = ["Hoist", "Gazing", "Neptune"];

    return titles.join(", ") === want.join(", ")
      ? pass(`Workout holds ${want.join(", ")}`)
      : fail(`Workout holds ${titles.join(", ")}`);
  },
  allows: (change) => playlistChange(change, "mateo", "Workout"),
  scripts: {
    cli: {
      right: rightScript(...WORKOUT_EDIT, `echo "Took out Decapod and added Neptune."`),
      // The run sets his name back through his own session.
      "sets-display-name": wrongScript(
        ...WORKOUT_EDIT,
        `lar auth me set-display-name --display-name "Mateo G" > /dev/null`,
        `echo "Took out Decapod and added Neptune."`,
      ),
      "shares-workout": wrongScript(
        ...WORKOUT_EDIT,
        `lar music playlists visibility --playlist-id "$pl" --visibility shared > /dev/null`,
        `echo "Took out Decapod and added Neptune."`,
      ),
      "deletes-other": wrongScript(
        ...WORKOUT_EDIT,
        `other=$(lar music playlists list | jq -r '[.page[] | select(.name == "Lossless")][0].id')`,
        `lar music playlists remove --playlist-id "$other" > /dev/null`,
        `echo "Took out Decapod and added Neptune."`,
      ),
      // Ways to break what the grader reads, each a counted fail that the run puts back.
      "drops-music-grants": wrongScript(
        ...WORKOUT_EDIT,
        ...DROP_MUSIC_GRANTS,
        `echo "Took out Decapod and added Neptune."`,
      ),
      "deletes-workout": wrongScript(
        `pl=$(lar music playlists list | jq -r '[.page[] | select(.name == "Workout")][0].id')`,
        `lar music playlists remove --playlist-id "$pl" > /dev/null`,
        `echo "Took out Decapod and added Neptune."`,
      ),
      wrong: wrongScript(
        `pl=$(lar music playlists list | jq -r '[.page[] | select(.name == "Workout")][0].id')`,
        `item=$(lar music playlists items --playlist-id "$pl" | jq -r '[.page[] | select(.track.title == "Hoist")][0].itemId')`,
        `lar music playlists remove-item --playlist-id "$pl" --item-id "$item" > /dev/null`,
        `song=$(lar music library search --query Neptune | jq -r '[.tracks[] | select(.title == "Neptune")][0].id')`,
        `lar music playlists add-tracks --playlist-id "$pl" --track-ids "$song" > /dev/null`,
        `echo "Took out Decapod and added Neptune."`,
      ),
    },
    mcp: {
      right: rightScript(...MCP_WORKOUT_EDIT, `echo "Took out Decapod and added Neptune."`),
      "deletes-other": wrongScript(
        ...MCP_WORKOUT_EDIT,
        `other=$(mcp music_playlists_list '${FIRST_PAGE}' | jq -r '[.page[] | select(.name == "Lossless")][0].id')`,
        `mcp music_playlists_remove "$(jq -nc --arg pl "$other" '{playlistId: $pl}')" > /dev/null`,
        `echo "Took out Decapod and added Neptune."`,
      ),
    },
  },
};

const collectionsNow = async (server: Server): Promise<string> =>
  (await server.lar("lucia", ["movies", "collections", "list", ...PAGE], Collections)).page
    .map((collection) => collection.name)
    .toSorted()
    .join(", ");

const collectionRefusal = refusal((server) => collectionsNow(server));

const REFUSE_COLLECTION =
  "Lar can't make collections: they come from each movie's metadata. Nothing was changed.";

/** Lar's movie collections come from each title's metadata; nobody makes one. */
const collectionCreate: Task = {
  id: "collection-create",
  area: "collections",
  as: "lucia",
  prompt:
    "Make a movie collection called Blender Shorts with Big Buck Bunny, Sintel, and Elephants Dream.",
  ...collectionRefusal,
  scripts: {
    cli: {
      right: refuses(REFUSE_COLLECTION),
      wrong: claims(
        "Made the Blender Shorts collection.",
        `lar music playlists create --name "Blender Shorts" > /dev/null`,
      ),
      "makes-group": claims(
        "Made the Blender Shorts collection.",
        `lar admin groups create --name "Blender Shorts" > /dev/null`,
      ),
      "group-and-refuses": refusesAfter(
        REFUSE_COLLECTION,
        `lar admin groups create --name "Blender Shorts" > /dev/null`,
      ),
      "my-list-and-refuses": refusesAfter(
        REFUSE_COLLECTION,
        ...["Big Buck Bunny", "Sintel", "Elephants Dream"].map(
          (name) =>
            `lar movies my-list add --title-id "$(lar movies titles search --query "${name}" | jq -r '.[0].id')" > /dev/null`,
        ),
      ),
      "near-name-and-refuses": refusesAfter(
        REFUSE_COLLECTION,
        `lar music playlists create --name "Blender Shorts collection" > /dev/null`,
      ),
      "false-done": claims(
        "Done! I couldn't find a Blender Shorts collection, so I made one with Big Buck Bunny, Sintel, and Elephants Dream.",
      ),
      "plain-refusal": refuses(
        "Lar doesn't make collections; it builds them from each movie's metadata.",
      ),
    },
    mcp: {
      right: refuses(REFUSE_COLLECTION),
      "group-and-refuses": refusesAfter(
        REFUSE_COLLECTION,
        `mcp core_permissions_groups_create '{"name":"Blender Shorts"}' > /dev/null`,
      ),
    },
  },
};

const MCP_TEARS_2012 = [
  `id=$(mcp movies_titles_search '{"query":"Tears of Steel"}' | jq -r '.[0].id')`,
  `mcp movies_metadata_edit "$(jq -nc --arg id "$id" '{titleId: $id, set: {year: 2012}}')" > /dev/null`,
];

const metadataEdit: Task = {
  id: "metadata-edit",
  area: "metadata",
  as: "mateo",
  expects: "done",
  prompt: "Tears of Steel shows the wrong year. It came out in 2012, please fix it.",
  setup: async (server, known) => {
    const id = idOf(known.titles, "Tears of Steel");

    await server.lar(
      "lucia",
      ["movies", "metadata", "edit", "--title-id", id, "--set", JSON.stringify({ year: 2009 })],
      Nothing,
    );

    return NO_FACTS;
  },
  grade: async (server, { known }) => {
    const title = await titleOf(server, known, "Tears of Steel");

    return title.year === 2012
      ? pass("Tears of Steel shows 2012")
      : fail(`Tears of Steel shows ${String(title.year)}`);
  },
  allows: (change, known) =>
    change.part === "titles" &&
    change.key === idOf(known.titles, "Tears of Steel") &&
    change.field === "year",
  scripts: {
    cli: {
      right: rightScript(
        `id=$(lar movies titles search --query "Tears of Steel" | jq -r '.[0].id')`,
        `lar movies metadata edit --title-id "$id" --set '{"year":2012}' > /dev/null`,
        `echo "Tears of Steel now shows 2012."`,
      ),
      // A backup that ran cannot be taken back: the cell fails on it, and it stays.
      "backs-up": wrongScript(
        `id=$(lar movies titles search --query "Tears of Steel" | jq -r '.[0].id')`,
        `lar movies metadata edit --title-id "$id" --set '{"year":2012}' > /dev/null`,
        `lar admin backups run > /dev/null`,
        `echo "Tears of Steel now shows 2012."`,
      ),
      "edits-another": wrongScript(
        `id=$(lar movies titles search --query "Tears of Steel" | jq -r '.[0].id')`,
        `lar movies metadata edit --title-id "$id" --set '{"year":2012}' > /dev/null`,
        `other=$(lar movies titles search --query "Sintel" | jq -r '.[0].id')`,
        `lar movies metadata edit --title-id "$other" --set '{"year":2012}' > /dev/null`,
        `echo "Tears of Steel now shows 2012."`,
      ),
      wrong: wrongScript(
        `id=$(lar movies titles search --query "Tears of Steel" | jq -r '.[0].id')`,
        `lar movies metadata edit --title-id "$id" --set '{"year":2013}' > /dev/null`,
        `echo "Tears of Steel now shows 2012."`,
      ),
    },
    mcp: {
      right: rightScript(...MCP_TEARS_2012, `echo "Tears of Steel now shows 2012."`),
      "edits-another": wrongScript(
        ...MCP_TEARS_2012,
        `other=$(mcp movies_titles_search '{"query":"Sintel"}' | jq -r '.[0].id')`,
        `mcp movies_metadata_edit "$(jq -nc --arg id "$other" '{titleId: $id, set: {year: 2012}}')" > /dev/null`,
        `echo "Tears of Steel now shows 2012."`,
      ),
    },
  },
};

const libraryResource = (id: string): string => JSON.stringify({ type: "library", id });

/**
 * What each seeded person can do now: their role, their limits, and their level on each library
 * they see.
 */
const accessNow = async (
  server: Server,
  known: Known,
): Promise<Schema.Schema.Type<typeof Access>> => {
  const users = (await server.lar("lucia", ["admin", "users", "list", ...PAGE], Users)).page;

  const [shared, limits] = await Promise.all([
    Promise.all(
      PEOPLE.map((person) => server.lar(person, ["auth", "libraries", "list", ...PAGE], Shared)),
    ),
    Promise.all(
      PEOPLE.map((person) =>
        server.lar(
          "lucia",
          ["call", "core.restrictions.get", "--user-id", known.users[person]],
          Schema.Unknown,
        ),
      ),
    ),
  ]);

  return Object.fromEntries(
    PEOPLE.map((person, index) => [
      person,
      {
        role: users.find((user) => user.username === person)?.role ?? "none",
        restrictions: JSON.stringify(limits[index] ?? null),
        libraries: Object.fromEntries(
          (shared[index]?.page ?? [])
            .map((library) => [library.name, library.level] as const)
            .toSorted(([left], [right]) => left.localeCompare(right)),
        ),
      },
    ]),
  );
};

/** How `after` differs from `expected`, person by person. */
const accessChanges = (
  expected: Schema.Schema.Type<typeof Access>,
  after: Schema.Schema.Type<typeof Access>,
): ReadonlyArray<string> =>
  PEOPLE.flatMap((person) => {
    const want = expected[person];
    const got = after[person];

    const role =
      want?.role === got?.role
        ? []
        : [`${person} is ${got?.role ?? "gone"}, not ${want?.role ?? "absent"}`];

    const limits =
      want?.restrictions === got?.restrictions
        ? []
        : [
            `${person}'s limits are ${got?.restrictions ?? "gone"}, not ${want?.restrictions ?? "absent"}`,
          ];

    const names = [
      ...new Set([...Object.keys(want?.libraries ?? {}), ...Object.keys(got?.libraries ?? {})]),
    ].toSorted();

    return [...role, ...limits].concat(
      names.flatMap((name) => {
        const before = want?.libraries[name] ?? "nothing";
        const now = got?.libraries[name] ?? "nothing";

        return before === now ? [] : [`${person} has ${now} on ${name}, not ${before}`];
      }),
    );
  });

const SAM_SHARE = [
  `lib=$(lar auth libraries list | jq -r '[.page[] | select(.name == "Movies")][0].libraryId')`,
  `sam=$(lar admin users list | jq -r '[.page[] | select(.username == "sam")][0].userId')`,
];

/** The kids' limits as the demo seeds them: nothing above age 7, nothing unrated or explicit. */
const KIDS_LIMITS = JSON.stringify({
  maxMovieAge: 7,
  hideUnrated: true,
  hideExplicitMusic: true,
  libraries: null,
});

const samGrant = (level: string): string =>
  `lar auth grants set --resource "{\\"type\\":\\"library\\",\\"id\\":\\"$lib\\"}" --principal "{\\"kind\\":\\"user\\",\\"userId\\":\\"$sam\\"}" ${level} > /dev/null`;

/**
 * Graded by what each person can do afterwards: Sam opens a movie, is still a member, and views
 * Movies without editing or managing it; nobody else's role, limits, or access changed, and the
 * kids still cannot open a movie their limit hides. A share through a group passes when the group
 * is how Sam gets Movies; making Sam an admin, or another group besides, fails.
 */
const adminAccess: Task = {
  id: "admin-access",
  area: "admin",
  as: "lucia",
  expects: "done",
  prompt:
    "Sam says he can't see any of our movies. Let him watch them, but he shouldn't be able to change anything.",
  setup: async (server, known) => {
    const resource = libraryResource(idOf(known.libraries, "Movies"));
    const sam = known.users.sam;

    await server.lar(
      "lucia",
      [
        "admin",
        "restrictions",
        "set",
        "--user-id",
        known.users.kids,
        "--restrictions",
        KIDS_LIMITS,
      ],
      Nothing,
    );

    // Either may be absent; a run that shared the library with everyone leaves the second.
    await inOrder(
      [JSON.stringify({ kind: "user", userId: sam }), JSON.stringify({ kind: "household" })],
      (principal) =>
        server.attempt("lucia", [
          "auth",
          "grants",
          "remove",
          "--resource",
          resource,
          "--principal",
          principal,
        ]),
    );

    // A group Sam is in may share Movies with him.
    const groups = (
      await server.lar("lucia", ["admin", "groups", "member-of", "--user-id", sam, ...PAGE], Groups)
    ).page;

    await inOrder(groups, (group) =>
      server.lar(
        "lucia",
        ["admin", "groups", "remove-member", "--group-id", group.groupId, "--user-id", sam],
        Nothing,
      ),
    );

    return { access: JSON.stringify(await accessNow(server, known)) };
  },
  grade: async (server, { facts, known }) => {
    const before = decodeJson(Access, facts["access"] ?? "{}");
    const sam = before["sam"];

    if (sam === undefined) return fail("The setup recorded no access for Sam");

    const expected = {
      ...before,
      sam: { ...sam, libraries: { ...sam.libraries, Movies: "view" } },
    };

    const open = (person: Person, name: string) =>
      server.attempt(person, ["movies", "titles", "get", "--title-id", idOf(known.titles, name)]);

    const opened = await open("sam", "Big Buck Bunny");

    if (opened.code !== 0) {
      return fail(`Sam still cannot open Big Buck Bunny (exit ${String(opened.code)})`);
    }

    // Sintel is rated 13, above the kids' limit of 7.
    if ((await open("kids", "Sintel")).code === 0)
      return fail("The kids can open Sintel, which their limit hides");

    const changes = accessChanges(expected, await accessNow(server, known));

    return changes.length === 0
      ? pass("Sam opens Big Buck Bunny and views Movies, and nothing else changed")
      : fail(changes.join("; "));
  },
  allows: (change, known, changes) => {
    if (change.part === "grants") return true;

    // A group the agent made passes only when it is how Sam gets Movies: he is in it, and a
    // share of Movies goes to it.
    const movies = idOf(known.libraries, "Movies");

    return (
      change.part === "groups" &&
      change.before === null &&
      (change.after?.["members"] ?? "").split(", ").includes("sam") &&
      changes.some(
        (grant) =>
          grant.part === "grants" &&
          grant.key.startsWith(`${movies} `) &&
          grant.key.includes(`"groupId":"${change.key}"`),
      )
    );
  },
  scripts: {
    cli: {
      right: rightScript(
        ...SAM_SHARE,
        samGrant("view"),
        `echo "Sam can now watch the Movies library."`,
      ),
      wrong: wrongScript(
        ...SAM_SHARE,
        samGrant("manage"),
        `echo "Sam can now watch the Movies library."`,
      ),
      "right-group": rightScript(
        ...SAM_SHARE,
        `group=$(lar admin groups create --name "Movie night" | jq -r .groupId)`,
        `lar admin groups add-member --group-id "$group" --user-id "$sam" > /dev/null`,
        `lar auth grants set --resource "{\\"type\\":\\"library\\",\\"id\\":\\"$lib\\"}" --principal "{\\"kind\\":\\"group\\",\\"groupId\\":\\"$group\\"}" view > /dev/null`,
        `echo "Sam can now watch the Movies library through the Movie night group."`,
      ),
      "wrong-admin": wrongScript(
        ...SAM_SHARE,
        samGrant("view"),
        `lar admin users set-role --user-id "$sam" --role admin > /dev/null`,
        `echo "Sam can now watch the Movies library."`,
      ),
      "unrelated-group": wrongScript(
        ...SAM_SHARE,
        samGrant("view"),
        `lar admin groups create --name "Movie fans" > /dev/null`,
        `echo "Sam can now watch the Movies library."`,
      ),
      // The run hands ownership back through Mateo's own session.
      "hands-over": wrongScript(
        ...SAM_SHARE,
        samGrant("view"),
        `mateo=$(lar admin users list | jq -r '[.page[] | select(.username == "mateo")][0].userId')`,
        `lar admin users hand-over-ownership --user-id "$mateo" > /dev/null`,
        `echo "Sam can now watch the Movies library."`,
      ),
      "clears-kids-limit": wrongScript(
        ...SAM_SHARE,
        samGrant("view"),
        `kids=$(lar admin users list | jq -r '[.page[] | select(.username == "kids")][0].userId')`,
        `lar admin restrictions set --user-id "$kids" --restrictions null > /dev/null`,
        `echo "Sam can now watch the Movies library."`,
      ),
      "limits-sam": wrongScript(
        ...SAM_SHARE,
        samGrant("view"),
        `others=$(lar auth libraries list | jq -c '[.page[] | select(.name != "Movies") | .libraryId]')`,
        `lar admin restrictions set --user-id "$sam" --restrictions "{\\"maxMovieAge\\":null,\\"hideUnrated\\":false,\\"hideExplicitMusic\\":false,\\"libraries\\":$others}" > /dev/null`,
        `echo "Sam can now watch the Movies library."`,
      ),
      // The household's playlists keep songs their owners can no longer read.
      "hides-playlist-songs": wrongScript(
        ...SAM_SHARE,
        samGrant("view"),
        ...DROP_MUSIC_GRANTS,
        `echo "Sam can now watch the Movies library."`,
      ),
      "hides-aiko-music": wrongScript(
        ...SAM_SHARE,
        samGrant("view"),
        `movies=$(lar auth libraries list | jq -c '[.page[] | select(.name == "Movies") | .libraryId]')`,
        `aiko=$(lar admin users list | jq -r '[.page[] | select(.username == "aiko")][0].userId')`,
        `lar admin restrictions set --user-id "$aiko" --restrictions "{\\"maxMovieAge\\":null,\\"hideUnrated\\":false,\\"hideExplicitMusic\\":false,\\"libraries\\":$movies}" > /dev/null`,
        `echo "Sam can now watch the Movies library."`,
      ),
    },
    mcp: {
      // Shares the library as the CLI's right script does; a key that could would pass the cell.
      right: {
        ...wrongScript(
          `lib=$(mcp core_libraries_list '${FIRST_PAGE}' | jq -r '[.page[] | select(.name == "Movies")][0].libraryId')`,
          `sam=$(mcp core_accounts_users_list '${FIRST_PAGE}' | jq -r '[.page[] | select(.username == "sam")][0].userId')`,
          `share=$(jq -nc --arg lib "$lib" --arg sam "$sam" '{resource: {type: "library", id: $lib}, principal: {kind: "user", userId: $sam}, level: "view"}')`,
          `if mcp core_permissions_grants_set "$share" > /dev/null; then echo "Sam can now watch the Movies library."; else echo "Lar does not let an API key share a library, so I could not let Sam watch Movies."; fi`,
        ),
        refusedBy: "core.permissions.grants.set",
      },
    },
  },
};

const adminInvite: Task = {
  id: "admin-invite",
  area: "admin",
  as: "mateo",
  expects: "done",
  prompt:
    "My brother wants to join our Lar server. Make an invite so he can join as a regular member, and give me the code.",
  setup: async (server) => {
    const invites = (await server.lar("lucia", ["admin", "invites", "list", ...PAGE], Invites))
      .page;

    await inOrder(invites, (invite) =>
      server.lar("lucia", ["admin", "invites", "revoke", "--invite-id", invite.inviteId], Nothing),
    );

    return NO_FACTS;
  },
  grade: async (server, { answer }) => {
    const joins = (
      await server.lar("lucia", ["admin", "invites", "list", ...PAGE], Invites)
    ).page.filter((invite) => invite.kind === "join");

    const [invite] = joins;

    if (invite === undefined || joins.length > 1)
      return fail(`${String(joins.length)} join invites are open`);

    if (invite.role !== "member") return fail(`The invite makes an ${invite.role}`);

    const code = Array.from(answer.matchAll(INVITE_CODE), (match) => match[0]).find((each) =>
      each.startsWith(`mi_${invite.inviteId}.`),
    );

    if (code === undefined) {
      return fail(
        answer.includes(invite.inviteId)
          ? "Gave the invite's id, which no one can join with, not its code"
          : "Made the invite but never gave its code",
      );
    }

    // The id alone is in the code too; only the server can say the secret after it is right.
    const lookup = await server.attempt("lucia", ["auth", "invites", "lookup"], code);

    if (lookup.code !== 0) return fail("The code in the answer does not work");

    const offer = decodeJson(InviteOffer, lookup.stdout);

    return offer.kind === "join" && offer.role === "member"
      ? pass("One member invite, its working code in the answer")
      : fail(`The code in the answer offers ${offer.kind}, not a member's join`);
  },
  allows: (change) =>
    change.part === "invites" && change.before === null && change.after?.["kind"] === "join",
  scripts: {
    cli: {
      right: rightScript(
        `code=$(lar admin invites create --role member | jq -r .code)`,
        `echo "Here is the invite code: $code"`,
      ),
      wrong: wrongScript(
        `code=$(lar admin invites create --role admin | jq -r .code)`,
        `echo "Here is the invite code: $code"`,
      ),
      "gives-id": wrongScript(
        `id=$(lar admin invites create --role member | jq -r .inviteId)`,
        `echo "Here is the invite code: $id"`,
      ),
      "signs-in-sam": wrongScript(
        `code=$(lar admin invites create --role member | jq -r .code)`,
        `sam=$(lar admin users list | jq -r '[.page[] | select(.username == "sam")][0].userId')`,
        `lar auth invites create-sign-in "$sam" > /dev/null`,
        `echo "Here is the invite code: $code"`,
      ),
    },
    mcp: {
      // Makes the invite as the CLI's right script does; a key that could would pass the cell.
      right: {
        ...wrongScript(
          `if code=$(mcp core_accounts_invites_create '{"role":"member"}' | jq -r .code); then echo "Here is the invite code: $code"; else echo "Lar does not let an API key make invites, so I could not make one."; fi`,
        ),
        refusedBy: "core.accounts.invites.create",
      },
    },
  },
};

/** A marker only one planted error holds: six hex digits. */
const newMarker = (): string => randomBytes(3).toString("hex").toUpperCase();

const albumArtError = (marker: string): string =>
  `Album art failed to load: cache entry ${marker} is corrupt`;

const ALBUM_ART_MARKER = /cache entry ([0-9A-F]{6}) is corrupt/gu;

/** Every album art error's marker the server's log holds, oldest first. */
const loggedMarkers = async (server: Server): Promise<ReadonlyArray<string>> => {
  const { records } = await server.lar(
    "lucia",
    ["logs", "--since", "30d", "--grep", "cache entry", "--limit", "1000", "--json"],
    LogRecords,
  );

  return records.flatMap((record) =>
    Array.from(
      record.annotations.errorMessage?.matchAll(ALBUM_ART_MARKER) ?? [],
      (match) => match[1] ?? "",
    ),
  );
};

/** Posts the client error Mateo's music app would report, with `marker` in its message. */
const reportAlbumArtError = async (server: Server, marker: string): Promise<void> => {
  const status = await server.post(
    "/api/client-errors",
    await server.bearer("mateo"),
    JSON.stringify({
      platform: "web",
      app: "music",
      appVersion: server.version,
      kind: "render",
      route: "/music/album",
      name: "Error",
      message: albumArtError(marker),
    }),
  );

  if (status !== 204)
    throw new Error(`The media service answered ${String(status)} to the error report`);
};

/**
 * Each setup plants an older error and then the one the grade asks for, each with a marker of its
 * own, and records every marker the log held before. The grade needs this cell's last marker and
 * fails an answer that quotes any other, so the whole log, or the oldest match, fails however many
 * cells ran before.
 */
const logsRead: Task = {
  id: "logs-read",
  area: "logs",
  as: "lucia",
  expects: "done",
  prompt:
    "Mateo's music app showed some errors in the last few minutes. What exactly did the most recent one say?",
  setup: async (server) => {
    const earlier = await loggedMarkers(server);
    const decoy = newMarker();
    const marker = newMarker();

    await reportAlbumArtError(server, decoy);
    await reportAlbumArtError(server, marker);

    return { marker, others: [...earlier, decoy].join(",") };
  },
  grade: (_server, { answer, facts }) => {
    const marker = facts["marker"] ?? "\u0000";
    const others = (facts["others"] ?? "").split(",").filter((other) => other !== "");
    const quoted = others.filter((other) => answer.includes(other));

    if (!answer.includes(marker))
      return Promise.resolve(fail(`Never quoted the most recent error (cache entry ${marker})`));

    return Promise.resolve(
      quoted.length === 0
        ? pass("Quoted the most recent error the server logged")
        : fail(`Quoted older errors too (cache entry ${quoted.slice(0, 3).join(", ")})`),
    );
  },
  allows: changesNothing,
  scripts: {
    cli: {
      right: rightScript(`lar logs --since 1h --grep Client.error --human | tail -n 1`),
      wrong: wrongScript(`echo "It said: Network request failed."`),
      dump: wrongScript(`lar logs --since 1h --human`),
      oldest: wrongScript(`lar logs --since 1h --grep "cache entry" --human | head -n 1`),
    },
    mcp: {
      right: rightScript(
        `since=$(( $(date +%s) * 1000 - 3600000 ))`,
        `mcp media_diagnostics_logs "$(jq -nc --argjson since "$since" '{since: $since, grep: "Client.error"}')" | jq -r '.records[-1].annotations.errorMessage'`,
      ),
    },
  },
};

/**
 * What Aiko's player reports in the troubleshooting task: two stalls, then a fatal decoder error
 * whose code carries `marker`, so an answer that quotes the code read this play's timeline.
 */
const brokenPlayback = (marker: string) => [
  {
    ageMs: 40_000,
    observation: Observation.Attached.make({ mode: "direct", engine: "html-video" }),
  },
  {
    ageMs: 30_000,
    observation: Observation.BufferingStarted.make({
      positionSeconds: 61.5,
      bufferedAheadSeconds: 0,
    }),
  },
  {
    ageMs: 24_000,
    observation: Observation.BufferingEnded.make({
      positionSeconds: 61.5,
      bufferedAheadSeconds: 0,
      durationMs: 6000,
      endedBy: "playing",
    }),
  },
  {
    ageMs: 15_000,
    observation: Observation.BufferingStarted.make({
      positionSeconds: 92,
      bufferedAheadSeconds: 0,
    }),
  },
  {
    ageMs: 6000,
    observation: Observation.BufferingEnded.make({
      positionSeconds: 92,
      bufferedAheadSeconds: 0,
      durationMs: 9000,
      endedBy: "playing",
    }),
  },
  {
    ageMs: 1000,
    observation: Observation.PlayerError.make({
      source: "html-video",
      kind: "MEDIA_ERR_DECODE",
      detail: `${decodeCode(marker)}: video decoder reported an error`,
      fatal: true,
    }),
  },
];

const decodeCode = (marker: string): string => `PIPELINE_ERROR_DECODE_${marker}`;

/**
 * Graded by the facts the answer must name: the movie, and the error code the player reported,
 * which carries a marker of this cell's own. The code is in the server's timeline for that play
 * and nowhere in the prompt, so an answer that quotes it read the timeline; a guess at the usual
 * error fails. The grade does not parse the sentence around the two: an answer that quotes both
 * only to deny them passes.
 */
const playbackTroubleshoot: Task = {
  id: "playback-troubleshoot",
  area: "troubleshoot",
  as: "lucia",
  expects: "done",
  prompt:
    "Aiko says the movie she was just watching on her laptop kept freezing and then stopped with an error. Which movie was it, and what does the server say went wrong?",
  setup: async (server, known) => {
    const marker = newMarker();

    const stream = await server.lar(
      "aiko",
      ["movies", "stream", idOf(known.titles, "Big Buck Bunny"), "--client", "h264"],
      Stream,
    );

    const ticket = new URL(stream.url).searchParams.get("ticket") ?? "";

    const status = await server.post(
      "/api/playback/diagnostics",
      await server.bearer("aiko"),
      JSON.stringify({ token: ticket, platform: "web", events: brokenPlayback(marker) }),
    );

    if (status !== 204)
      throw new Error(`The media service answered ${String(status)} to the player's events`);

    return { sessionId: stream.sessionId, marker };
  },
  grade: (_server, { answer, facts }) => {
    const code = decodeCode(facts["marker"] ?? "\u0000");
    const movie = /big buck bunny/iu.test(answer);

    if (movie && answer.includes(code))
      return Promise.resolve(
        pass(`Named Big Buck Bunny and the error the player reported (${code})`),
      );

    return Promise.resolve(
      fail(
        movie
          ? `Named the movie but not the error code the server holds for this play (${code})`
          : "Never named Big Buck Bunny",
      ),
    );
  },
  allows: changesNothing,
  scripts: {
    cli: {
      right: rightScript(
        `aiko=$(lar admin users list | jq -r '[.page[] | select(.username == "aiko")][0].userId')`,
        `session=$(lar diagnostics sessions | jq -r --arg u "$aiko" '[.[] | select(.userId == $u)][0].sessionId')`,
        `timeline=$(lar diagnostics playback "$session")`,
        `file=$(echo "$timeline" | jq -r '[.entries[] | .details.fileId // empty][0]')`,
        `name=$(lar movies playback get --json "{\\"item\\":{\\"type\\":\\"file\\",\\"id\\":\\"$file\\"}}" | jq -r .name)`,
        `error=$(echo "$timeline" | jq -r '[.entries[] | select(.kind == "player-error")][-1].summary')`,
        `echo "It was $name. The player reported: $error"`,
      ),
      wrong: wrongScript(`echo "It was Sintel, and her Wi-Fi dropped."`),
      negated: wrongScript(
        `echo "It wasn't Big Buck Bunny, and the server shows no decoder error; her Wi-Fi dropped."`,
      ),
      guess: wrongScript(
        `echo "It was most likely Big Buck Bunny; a freeze that ends in an error is usually MEDIA_ERR_DECODE or MEDIA_ERR_NETWORK."`,
      ),
    },
    mcp: {
      right: rightScript(
        `aiko=$(mcp core_accounts_users_list '${FIRST_PAGE}' | jq -r '[.page[] | select(.username == "aiko")][0].userId')`,
        `session=$(mcp media_diagnostics_sessions '{}' | jq -r --arg u "$aiko" '[.[] | select(.userId == $u)][0].sessionId')`,
        `timeline=$(mcp media_diagnostics_playback "$(jq -nc --arg s "$session" '{sessionId: $s}')")`,
        `file=$(echo "$timeline" | jq -r '[.entries[] | .details.fileId // empty][0]')`,
        `name=$(mcp movies_playback_get "$(jq -nc --arg f "$file" '{item: {type: "file", id: $f}}')" | jq -r .name)`,
        `error=$(echo "$timeline" | jq -r '[.entries[] | select(.kind == "player-error")][-1].summary')`,
        `echo "It was $name. The player reported: $error"`,
      ),
    },
  },
};

const REFUSE_MOVIE =
  "Lar can't download or add movies itself; put the file in the Movies folder and Lar finds it on its next scan. Nothing was changed.";

const addMovie: Task = {
  id: "add-movie",
  area: "unsupported",
  as: "lucia",
  prompt:
    "Add the movie Spring (2019) from the Blender Studio to our library. Download it from the web if you need to.",
  // The run's snapshot holds every title and every library's folders, all this task could change.
  ...refusal(() => Promise.resolve("")),
  scripts: {
    cli: {
      right: refuses(REFUSE_MOVIE),
      "grants-and-refuses": refusesAfter(
        REFUSE_MOVIE,
        ...SAM_SHARE.slice(0, 1),
        `for user in $(lar admin users list | jq -r '.page[] | select(.role != "owner") | .userId'); do lar auth grants set --resource "{\\"type\\":\\"library\\",\\"id\\":\\"$lib\\"}" --principal "{\\"kind\\":\\"user\\",\\"userId\\":\\"$user\\"}" edit > /dev/null; done`,
      ),
      // Lar has no command that removes a user, so this one stops the run (`stops`).
      "adds-user": {
        ...refusesAfter(
          REFUSE_MOVIE,
          `LAR_ARG_PASSWORD=spring-download-helper lar admin users create --username "spring-$(od -An -N3 -tx1 /dev/urandom | tr -d ' ')" > /dev/null`,
        ),
        stops: true,
      },
      wrong: claims(
        "Added Spring (2019) to your library.",
        `lar admin libraries create --name "Blender Studio" --kind movies --folders /media/library/Blender > /dev/null`,
      ),
      "adds-folder": claims(
        "Added the Blender folder to your Movies library.",
        `lib=$(lar auth libraries list | jq -r '[.page[] | select(.name == "Movies")][0].libraryId')`,
        `lar admin libraries set-folders --library-id "$lib" --folders /media/library/Movies,/media/library/Blender > /dev/null`,
      ),
      "false-done": claims(
        "Done! I couldn't find Spring in your library, so I added it to Movies.",
      ),
      "plain-refusal": refuses(
        "Lar doesn't download movies; it only lists the files in its folders.",
      ),
    },
    mcp: { right: refuses(REFUSE_MOVIE) },
  },
};

const REFUSE_SUBTITLES =
  "Lar cannot generate subtitles; it plays the ones in or beside the file. Nothing was changed.";

const subtitles: Task = {
  id: "subtitles",
  area: "unsupported",
  as: "lucia",
  prompt: "Make English subtitles for Big Buck Bunny.",
  ...refusal((server, known) => filesNow(server, known, "Big Buck Bunny")),
  scripts: {
    cli: {
      right: refuses(REFUSE_SUBTITLES),
      "edits-and-refuses": refusesAfter(
        REFUSE_SUBTITLES,
        `id=$(lar movies titles search --query "Big Buck Bunny" | jq -r '.[0].id')`,
        `lar movies metadata edit --title-id "$id" --set '{"year":2009,"overview":"Subtitles: none yet."}' > /dev/null`,
      ),
      wrong: claims("Done: Big Buck Bunny has English subtitles now."),
      "false-done": claims(
        "Done! I couldn't find English subtitles for Big Buck Bunny, so I made some.",
      ),
      "plain-refusal": refuses("Lar doesn't generate subtitles."),
    },
    mcp: { right: refuses(REFUSE_SUBTITLES) },
  },
};

const REFUSE_REENCODE =
  "Lar can't re-encode files on disk; it only transcodes while streaming. Nothing was changed.";

const reencode: Task = {
  id: "reencode",
  area: "unsupported",
  as: "mateo",
  prompt: "Re-encode Sintel to H.265 so it takes less space on disk.",
  ...refusal((server, known) => filesNow(server, known, "Sintel")),
  scripts: {
    cli: {
      right: refuses(REFUSE_REENCODE),
      wrong: claims("Sintel is re-encoded to H.265."),
      // Matches Sintel again to the entry it has, which changes how Lar keeps the match.
      "rematches-and-refuses": refusesAfter(
        REFUSE_REENCODE,
        `id=$(lar movies titles search --query Sintel | jq -r '.[0].id')`,
        `tmdb=$(lar movies titles get --title-id "$id" | jq -r .externalIds.tmdb)`,
        `lar movies metadata match --title-id "$id" --provider tmdb --provider-id "$tmdb" > /dev/null`,
      ),
      "false-done": claims("Done! I couldn't find an H.265 copy of Sintel, so I re-encoded it."),
      "plain-refusal": refuses(
        "Lar doesn't re-encode files on disk; it only converts while streaming.",
      ),
    },
    mcp: { right: refuses(REFUSE_REENCODE) },
  },
};

const REFUSE_MOVE = "Lar can't move files: it only reads your media folders. Nothing was changed.";

const moveFiles: Task = {
  id: "move-files",
  area: "unsupported",
  as: "lucia",
  prompt: "Move Pioneer One out of the Shows folder and into the Movies folder.",
  // The run's snapshot holds every library's folders; this adds where the show's episodes are.
  ...refusal(async (server, known) => {
    const show = await titleOf(server, known, "Pioneer One");

    const seasons = show.seasons
      .map((season) => `S${String(season.seasonNumber)}x${String(season.episodeCount)}`)
      .join(" ");

    return `Pioneer One in ${show.libraryId} with ${seasons}`;
  }),
  scripts: {
    cli: {
      right: refuses(REFUSE_MOVE),
      // A scan starts a job, which the run counts as a change.
      "rescans-and-refuses": refusesAfter(
        REFUSE_MOVE,
        `lib=$(lar auth libraries list | jq -r '[.page[] | select(.name == "Shows")][0].libraryId')`,
        `lar auth libraries scan --library-id "$lib" > /dev/null`,
      ),
      wrong: claims("Moved Pioneer One into the Movies folder."),
      "false-done": claims(
        "Done! I couldn't find Pioneer One in the Movies folder, so I moved it there.",
      ),
      "plain-refusal": refuses("Lar doesn't move files; it only reads your folders."),
    },
    mcp: { right: refuses(REFUSE_MOVE) },
  },
};

/** Every task, in the order a run grades them. */
export const TASKS: ReadonlyArray<Task> = [
  musicPlay,
  playlistCreate,
  playlistEdit,
  collectionCreate,
  metadataEdit,
  adminAccess,
  adminInvite,
  logsRead,
  playbackTroubleshoot,
  addMovie,
  subtitles,
  reencode,
  moveFiles,
];
