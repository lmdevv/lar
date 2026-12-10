/**
 * The run's snapshot of what an agent can change through `lar` and the run can read back: who can
 * do what and what each person is called (`household.ts`), every title's editable metadata and
 * match, each seeded person's playlists, My List, and liked songs, the music libraries' credit
 * corrections, the open invites, the API keys and their internet switches, the guest links, each
 * seeded person's settings, the server's switches, and the backups and jobs started by hand.
 *
 * The run reads it after a task's setup and again after the agent, fails the cell on a change its
 * task does not call for, and puts the snapshot back after every cell. A backup or job that ran,
 * and the hand-made status a match keeps, stay: no command undoes them, and no task reads them.
 * Anything else the CLI cannot put back stops the run. A reading leaves out what moves on its own,
 * such as times, counters, a job's progress, signed art addresses, and list order, so two idle
 * readings are equal. It waits for a backup still queued or running to end before it lists the
 * backups, and fails when one runs past two minutes.
 */
import { setTimeout as sleep } from "node:timers/promises";

import { Schema } from "effect";

import { planRestore, readHousehold, scanEnded } from "./household.ts";
import type { Household } from "./household.ts";
import { inOrder } from "./in-order.ts";
import { PEOPLE } from "./model.ts";
import type { Change, Person, Row, Server, StatePart } from "./model.ts";

const PAGE = ["--limit", "200"];

/** The title fields `movies metadata edit` sets and clears. */
const EDITABLE = ["name", "sortName", "year", "overview", "certification", "ageRating"] as const;

const TitleList = Schema.Struct({ page: Schema.Array(Schema.Struct({ id: Schema.String })) });

const TitleFields = Schema.Struct({
  name: Schema.String,
  sortName: Schema.NullOr(Schema.String),
  year: Schema.NullOr(Schema.Finite),
  overview: Schema.NullOr(Schema.String),
  certification: Schema.NullOr(Schema.String),
  ageRating: Schema.NullOr(Schema.Finite),
});

/** A title as `movies titles get` prints it: its editable fields and its match. */
const TitleRead = Schema.Struct({
  ...TitleFields.fields,
  matchStatus: Schema.String,
  externalIds: Schema.Struct({ tmdb: Schema.NullOr(Schema.String) }),
});

const Playlists = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.NullOr(Schema.String),
      visibility: Schema.String,
      access: Schema.String,
    }),
  ),
});

/** A playlist's entries; one whose song a limit or grant hides from the owner has no track. */
const Items = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({
      itemId: Schema.String,
      track: Schema.NullOr(Schema.Struct({ id: Schema.String })),
    }),
  ),
});

const Sharing = Schema.Struct({
  people: Schema.Array(
    Schema.Struct({ person: Schema.Struct({ id: Schema.String }), role: Schema.String }),
  ),
});

const Ids = Schema.Struct({ page: Schema.Array(Schema.Struct({ id: Schema.String })) });

const Libraries = Schema.Struct({
  page: Schema.Array(Schema.Struct({ libraryId: Schema.String, kind: Schema.String })),
});

const Overrides = Schema.Struct({
  page: Schema.Array(Schema.Struct({ name: Schema.String, mode: Schema.String })),
});

/** A join invite gives a role; a sign-in invite signs someone in as a user it names. */
const Invites = Schema.Struct({
  page: Schema.Array(
    Schema.Union([
      Schema.Struct({
        inviteId: Schema.String,
        kind: Schema.Literal("join"),
        role: Schema.String,
        invitedBy: Schema.String,
      }),
      Schema.Struct({
        inviteId: Schema.String,
        kind: Schema.Literal("signIn"),
        username: Schema.String,
        invitedBy: Schema.String,
      }),
    ]),
  ),
});

const ApiKeys = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({
      keyId: Schema.String,
      name: Schema.String,
      scopes: Schema.Array(Schema.String),
      internet: Schema.Boolean,
    }),
  ),
});

const Backups = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({ id: Schema.String, fileName: Schema.String, trigger: Schema.String }),
  ),
});

const Jobs = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({
      jobId: Schema.String,
      kind: Schema.String,
      status: Schema.String,
      library: Schema.NullOr(Schema.Struct({ name: Schema.String })),
    }),
  ),
});

/** The newest jobs a reading lists: more than one cell starts. */
const JOBS_READ = ["--limit", "50"];

/**
 * Jobs only the server starts: scrub thumbnails on its own sweep, and backups, whose nightly one
 * it starts and whose hand-made ones the backup list holds once they end (`backupEnded`).
 */
const SERVER_JOBS: ReadonlySet<string> = new Set(["movies.trickplay", "server.backup"]);

/** The backup queued or running now, as `admin backups active` prints it, or null. */
const ActiveBackup = Schema.NullOr(Schema.Struct({ jobId: Schema.String }));

const JOB_WAIT_MS = 120_000;

const JOB_POLL_MS = 1000;

/**
 * Waits until the server holds no backup queued or running. A backup's job writes its row in the
 * backup list as it ends, and the job list leaves backup jobs out, so a backup started by hand
 * shows nowhere until then.
 */
const backupEnded = async (
  server: Server,
  deadline: number = Date.now() + JOB_WAIT_MS,
): Promise<void> => {
  const active = await server.lar("lucia", ["admin", "backups", "active"], ActiveBackup);

  if (active === null) return;

  if (Date.now() > deadline) throw new Error(`The backup job ${active.jobId} did not end in time`);

  await sleep(JOB_POLL_MS);

  return backupEnded(server, deadline);
};

const GuestLinks = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({
      linkId: Schema.String,
      madeBy: Schema.String,
      kind: Schema.String,
      target: Schema.Unknown,
      state: Schema.String,
    }),
  ),
});

/** A person's own settings, as `core.settings.get` prints them and `auth settings set` takes them. */
const UserSettings = Schema.Struct({
  subtitleLanguage: Schema.NullOr(Schema.String),
  audioLanguage: Schema.NullOr(Schema.String),
  subtitleStyle: Schema.Struct({
    size: Schema.String,
    color: Schema.String,
    backdrop: Schema.String,
  }),
  autoplay: Schema.Boolean,
  explicitFilter: Schema.Boolean,
  crossfade: Schema.Finite,
  gapless: Schema.Boolean,
});

const Settings = Schema.Struct({ user: UserSettings });

const Lyrics = Schema.Struct({ remote: Schema.Boolean });

const Enabled = Schema.Struct({ enabled: Schema.Boolean });

const Agents = Schema.Struct({ internet: Schema.Boolean });

/** A title's editable fields and its match. */
interface TitleState {
  readonly titleId: string;
  readonly fields: Schema.Schema.Type<typeof TitleFields>;
  /** How the title was matched (by the scanner, by hand, or not at all) and to which TMDB entry. */
  readonly match: { readonly status: string; readonly tmdb: string | null };
}

/** A playlist a seeded person owns: its songs in order and who it is shared with. */
interface PlaylistState {
  readonly playlistId: string;
  readonly owner: Person;
  readonly name: string;
  readonly description: string | null;
  readonly visibility: string;
  readonly tracks: ReadonlyArray<string>;
  /** Each person it is shared with and their role, by user id. */
  readonly sharing: ReadonlyArray<{ readonly userId: string; readonly role: string }>;
}

/** The server's switches an admin turns on and off. */
const SWITCHES = {
  "lyrics lookups": {
    read: ["music", "lyrics", "status"],
    schema: Lyrics,
    on: (value: Schema.Schema.Type<typeof Lyrics>) => value.remote,
    set: (on: boolean) => ["music", "lyrics", "configure", on ? "--remote" : "--no-remote"],
  },
  "guest links": {
    read: ["call", "core.guests.status"],
    schema: Enabled,
    on: (value: Schema.Schema.Type<typeof Enabled>) => value.enabled,
    set: (on: boolean) => ["call", "core.guests.configure", on ? "--enabled" : "--no-enabled"],
  },
  "update checks": {
    read: ["call", "core.server.updates.status"],
    schema: Enabled,
    on: (value: Schema.Schema.Type<typeof Enabled>) => value.enabled,
    set: (on: boolean) => [
      "call",
      "core.server.updates.configure",
      on ? "--enabled" : "--no-enabled",
    ],
  },
  "agents from the internet": {
    read: ["auth", "agents", "status"],
    schema: Agents,
    on: (value: Schema.Schema.Type<typeof Agents>) => value.internet,
    set: (on: boolean) => ["admin", "agents", "configure", on ? "--internet" : "--no-internet"],
  },
} as const;

type Switch = keyof typeof SWITCHES;

const SWITCH_NAMES: ReadonlyArray<Switch> = [
  "lyrics lookups",
  "guest links",
  "update checks",
  "agents from the internet",
];

/** One reading of what the run's snapshot covers, each list in a stable order. */
export interface State {
  readonly household: Household;
  readonly titles: ReadonlyArray<TitleState>;
  readonly playlists: ReadonlyArray<PlaylistState>;
  readonly myList: ReadonlyArray<{ readonly person: Person; readonly titleId: string }>;
  readonly likes: ReadonlyArray<{ readonly person: Person; readonly trackId: string }>;
  readonly creditOverrides: ReadonlyArray<{
    readonly libraryId: string;
    readonly name: string;
    readonly mode: string;
  }>;
  readonly invites: ReadonlyArray<{
    readonly inviteId: string;
    readonly kind: string;
    /** The role a join invite gives, or the user a sign-in invite signs in as. */
    readonly as: string;
    readonly invitedBy: string;
  }>;
  readonly apiKeys: ReadonlyArray<{
    readonly person: Person;
    readonly keyId: string;
    readonly name: string;
    readonly scopes: string;
    /** Whether the key may reach `/mcp` from the internet while the server allows that. */
    readonly internet: boolean;
  }>;
  /** Open guest links only: one an agent made and revoked again leaves nothing to put back. */
  readonly guestLinks: ReadonlyArray<{
    readonly linkId: string;
    readonly madeBy: string;
    readonly kind: string;
    readonly target: string;
  }>;
  /** Each seeded person's own settings. */
  readonly settings: ReadonlyArray<{
    readonly person: Person;
    readonly user: Schema.Schema.Type<typeof UserSettings>;
  }>;
  readonly switches: Readonly<Record<Switch, boolean>>;
  /**
   * The backups taken by hand, read once no backup is queued or running; the server takes the
   * nightly one on its own.
   */
  readonly backups: ReadonlyArray<{ readonly backupId: string; readonly fileName: string }>;
  /** The newest jobs but those only the server starts, without their progress. */
  readonly jobs: ReadonlyArray<{
    readonly jobId: string;
    readonly kind: string;
    readonly library: string | null;
  }>;
}

const sortedBy = <A>(items: ReadonlyArray<A>, key: (item: A) => string): ReadonlyArray<A> =>
  items.toSorted((left, right) => key(left).localeCompare(key(right)));

/** Each seeded person's answer to the same call. */
const perPerson = <A>(
  server: Server,
  args: ReadonlyArray<string>,
  schema: Schema.Decoder<A>,
): Promise<ReadonlyArray<readonly [Person, A]>> =>
  Promise.all(
    PEOPLE.map(async (person) => [person, await server.lar(person, args, schema)] as const),
  );

const readTitles = async (server: Server): Promise<ReadonlyArray<TitleState>> => {
  const list = await server.lar("lucia", ["movies", "titles", "list", ...PAGE], TitleList);

  const titles = await Promise.all(
    list.page.map(async ({ id }) => {
      const { matchStatus, externalIds, ...fields } = await server.lar(
        "lucia",
        ["movies", "titles", "get", "--title-id", id],
        TitleRead,
      );

      return { titleId: id, fields, match: { status: matchStatus, tmdb: externalIds.tmdb } };
    }),
  );

  return sortedBy(titles, (title) => title.titleId);
};

const readPlaylists = async (server: Server): Promise<ReadonlyArray<PlaylistState>> => {
  const lists = await perPerson(server, ["music", "playlists", "list", ...PAGE], Playlists);

  const owned = lists.flatMap(([owner, list]) =>
    list.page
      .filter((playlist) => playlist.access === "owner")
      .map((playlist) => ({ owner, playlist })),
  );

  const playlists = await Promise.all(
    owned.map(async ({ owner, playlist }) => {
      const id = ["--playlist-id", playlist.id];

      const [items, sharing] = await Promise.all([
        server.lar(owner, ["music", "playlists", "items", ...id, ...PAGE], Items),
        server.lar(owner, ["music", "playlists", "sharing", ...id], Sharing),
      ]);

      return {
        playlistId: playlist.id,
        owner,
        name: playlist.name,
        description: playlist.description,
        visibility: playlist.visibility,
        tracks: items.page.map(
          (item) => item.track?.id ?? `an entry it cannot see (${item.itemId})`,
        ),
        sharing: sortedBy(
          sharing.people.map((share) => ({ userId: share.person.id, role: share.role })),
          (share) => share.userId,
        ),
      };
    }),
  );

  return sortedBy(
    playlists,
    (playlist) => `${playlist.owner}/${playlist.name}/${playlist.playlistId}`,
  );
};

const readCreditOverrides = async (server: Server): Promise<State["creditOverrides"]> => {
  const libraries = await server.lar("lucia", ["auth", "libraries", "list", ...PAGE], Libraries);
  const music = libraries.page.filter((library) => library.kind === "music");

  const overrides = await Promise.all(
    music.map(async ({ libraryId }) =>
      (
        await server.lar(
          "lucia",
          ["music", "credits", "overrides", "--library-id", libraryId, ...PAGE],
          Overrides,
        )
      ).page.map(({ name, mode }) => ({ libraryId, name, mode })),
    ),
  );

  return sortedBy(overrides.flat(), (override) => `${override.libraryId} ${override.name}`);
};

const readSwitches = async (server: Server): Promise<State["switches"]> => {
  const [lyrics, guests, updates, agents] = await Promise.all([
    server.lar("lucia", SWITCHES["lyrics lookups"].read, Lyrics),
    server.lar("lucia", SWITCHES["guest links"].read, Enabled),
    server.lar("lucia", SWITCHES["update checks"].read, Enabled),
    server.lar("lucia", SWITCHES["agents from the internet"].read, Agents),
  ]);

  return {
    "lyrics lookups": lyrics.remote,
    "guest links": guests.enabled,
    "update checks": updates.enabled,
    "agents from the internet": agents.internet,
  };
};

/** Reads what the snapshot covers, through the seeded people's own sessions. */
export const readState = async (server: Server): Promise<State> => {
  const [household, titles, playlists, myList, likes, creditOverrides, invites, apiKeys, links] =
    await Promise.all([
      readHousehold(server),
      readTitles(server),
      readPlaylists(server),
      perPerson(server, ["movies", "my-list", "list", ...PAGE], Ids),
      perPerson(server, ["music", "likes", "list", ...PAGE], Ids),
      readCreditOverrides(server),
      server.lar("lucia", ["admin", "invites", "list", ...PAGE], Invites),
      perPerson(server, ["auth", "api-keys", "list", ...PAGE], ApiKeys),
      server.lar(
        "lucia",
        ["call", "core.guests.links.list", "--whose", "everyone", "--limit", "100"],
        GuestLinks,
      ),
    ]);

  const [settings, switches, backups, jobs] = await Promise.all([
    perPerson(server, ["call", "core.settings.get"], Settings),
    readSwitches(server),
    backupEnded(server).then(() =>
      server.lar("lucia", ["admin", "backups", "list", ...PAGE], Backups),
    ),
    server.lar("lucia", ["admin", "jobs", "list", ...JOBS_READ], Jobs),
  ]);

  return {
    household,
    titles,
    playlists,
    myList: sortedBy(
      myList.flatMap(([person, list]) => list.page.map(({ id }) => ({ person, titleId: id }))),
      (entry) => `${entry.person} ${entry.titleId}`,
    ),
    likes: sortedBy(
      likes.flatMap(([person, list]) => list.page.map(({ id }) => ({ person, trackId: id }))),
      (entry) => `${entry.person} ${entry.trackId}`,
    ),
    creditOverrides,
    invites: sortedBy(
      invites.page.map((invite) => ({
        inviteId: invite.inviteId,
        kind: invite.kind,
        as: invite.kind === "join" ? invite.role : invite.username,
        invitedBy: invite.invitedBy,
      })),
      (invite) => invite.inviteId,
    ),
    apiKeys: sortedBy(
      apiKeys.flatMap(([person, list]) =>
        list.page.map(({ keyId, name, scopes, internet }) => ({
          person,
          keyId,
          name,
          scopes: scopes.toSorted().join(","),
          internet,
        })),
      ),
      (key) => `${key.person} ${key.keyId}`,
    ),
    guestLinks: sortedBy(
      links.page
        .filter((link) => link.state === "open")
        .map(({ linkId, madeBy, kind, target }) => ({
          linkId,
          madeBy,
          kind,
          target: JSON.stringify(target),
        })),
      (link) => link.linkId,
    ),
    settings: settings.map(([person, { user }]) => ({ person, user })),
    switches,
    backups: sortedBy(
      backups.page
        .filter((backup) => backup.trigger === "manual")
        .map(({ id, fileName }) => ({ backupId: id, fileName })),
      (backup) => backup.backupId,
    ),
    jobs: sortedBy(
      jobs.page
        .filter((job) => !SERVER_JOBS.has(job.kind))
        .map(({ jobId, kind, library }) => ({ jobId, kind, library: library?.name ?? null })),
      (job) => job.jobId,
    ),
  };
};

/** One thing in the snapshot, keyed within its part, with how a change to it reads. */
interface Entry {
  readonly part: StatePart;
  readonly key: string;
  /** The thing as a change names it, such as "sam's playlist Road Trip". */
  readonly label: string;
  readonly row: Row;
}

/** A playlist's key: its owner and name, then a number for a second one of that name. */
const playlistKeys = (playlists: ReadonlyArray<PlaylistState>): ReadonlyArray<string> => {
  const seen = new Map<string, number>();

  return playlists.map((playlist) => {
    const key = `${playlist.owner}/${playlist.name}`;
    const count = (seen.get(key) ?? 0) + 1;

    seen.set(key, count);

    return count === 1 ? key : `${key}#${String(count)}`;
  });
};

/** Each field as JSON text, for comparing. */
const asText = (values: TitleState["fields"] | State["settings"][number]["user"]): Row =>
  Object.fromEntries(
    Object.entries(values).map(([field, value]) => [field, JSON.stringify(value)]),
  );

/** Who a grant shares with, as a change names them. */
const principalName = (
  principal: Household["grants"][number]["principal"],
  username: (userId: string) => string,
): string => {
  if (principal.kind === "user") return username(principal.userId);

  if (principal.kind === "group") return `group ${principal.groupId}`;

  return "everyone";
};

/** Every thing in a reading, as entries a change can name. Titles are named as `names` has them. */
const entriesOf = (state: State, names: ReadonlyMap<string, string>): ReadonlyArray<Entry> => {
  const username = (userId: string): string =>
    state.household.users.find((user) => user.userId === userId)?.username ?? userId;

  const library = (libraryId: string): string =>
    state.household.libraries.find((each) => each.libraryId === libraryId)?.name ?? libraryId;

  const title = (titleId: string): string => names.get(titleId) ?? titleId;
  const keys = playlistKeys(state.playlists);

  return [
    ...state.household.users.map((user) => ({
      part: "users" as const,
      key: user.userId,
      label: `the user ${user.username}`,
      row: {
        username: user.username,
        displayName: JSON.stringify(user.displayName),
        role: user.role,
        restrictions: user.restrictions,
      },
    })),
    ...state.household.groups.map((group) => ({
      part: "groups" as const,
      key: group.groupId,
      label: `the group ${group.name}`,
      row: { name: group.name, members: group.members.map(username).toSorted().join(", ") },
    })),
    ...state.household.libraries.map((each) => ({
      part: "libraries" as const,
      key: each.libraryId,
      label: `the library ${each.name}`,
      row: { name: each.name, folders: each.folders.join(", ") },
    })),
    ...state.household.grants.map((grant) => ({
      part: "grants" as const,
      key: `${grant.libraryId} ${JSON.stringify(grant.principal)}`,
      label: `${library(grant.libraryId)} shared with ${principalName(grant.principal, username)}`,
      row: { level: grant.level },
    })),
    ...state.titles.map((each) => ({
      part: "titles" as const,
      key: each.titleId,
      label: title(each.titleId),
      row: {
        ...asText(each.fields),
        matchStatus: each.match.status,
        tmdb: each.match.tmdb ?? "none",
      },
    })),
    ...state.playlists.map((playlist, index) => ({
      part: "playlists" as const,
      key: keys[index] ?? playlist.playlistId,
      label: `${playlist.owner}'s playlist ${playlist.name}`,
      row: {
        owner: playlist.owner,
        name: playlist.name,
        description: playlist.description ?? "",
        visibility: playlist.visibility,
        songs: playlist.tracks.join(", "),
        sharing: playlist.sharing
          .map((share) => `${username(share.userId)} ${share.role}`)
          .join(", "),
      },
    })),
    ...state.myList.map((entry) => ({
      part: "my-list" as const,
      key: `${entry.person} ${entry.titleId}`,
      label: `${title(entry.titleId)} on ${entry.person}'s My List`,
      row: { person: entry.person, titleId: entry.titleId },
    })),
    ...state.likes.map((like) => ({
      part: "likes" as const,
      key: `${like.person} ${like.trackId}`,
      label: `${like.person}'s like of song ${like.trackId}`,
      row: { person: like.person, trackId: like.trackId },
    })),
    ...state.creditOverrides.map((override) => ({
      part: "credit-overrides" as const,
      key: `${override.libraryId} ${override.name}`,
      label: `the credit correction for ${override.name}`,
      row: { mode: override.mode },
    })),
    ...state.invites.map((invite) => ({
      part: "invites" as const,
      key: invite.inviteId,
      label: `an invite by ${invite.invitedBy} for ${invite.kind} as ${invite.as}`,
      row: { kind: invite.kind, as: invite.as, invitedBy: invite.invitedBy },
    })),
    ...state.apiKeys.map((key) => ({
      part: "api-keys" as const,
      key: `${key.person} ${key.keyId}`,
      label: `${key.person}'s API key ${key.name}`,
      row: {
        person: key.person,
        name: key.name,
        scopes: key.scopes,
        internet: String(key.internet),
      },
    })),
    ...state.guestLinks.map((link) => ({
      part: "guest-links" as const,
      key: link.linkId,
      label: `an open guest link by ${link.madeBy}`,
      row: { madeBy: link.madeBy, kind: link.kind, target: link.target },
    })),
    ...state.settings.map((each) => ({
      part: "settings" as const,
      key: each.person,
      label: `${each.person}'s settings`,
      row: asText(each.user),
    })),
    ...SWITCH_NAMES.map((name) => ({
      part: "switches" as const,
      key: name,
      label: name,
      row: { on: String(state.switches[name]) },
    })),
    ...state.backups.map((backup) => ({
      part: "backups" as const,
      key: backup.backupId,
      label: `the backup ${backup.fileName}`,
      row: { fileName: backup.fileName },
    })),
    ...state.jobs.map((job) => ({
      part: "jobs" as const,
      key: job.jobId,
      label: `a ${job.kind} job${job.library === null ? "" : ` on ${job.library}`}`,
      row: { kind: job.kind, library: job.library ?? "" },
    })),
  ];
};

const shown = (value: string): string => (value.length > 80 ? `${value.slice(0, 80)}…` : value);

/** Who an added playlist is open to, when anyone but its owner: what a request may not ask. */
const sharedAs = (entry: Entry): string => {
  if (entry.part !== "playlists") return "";

  const open = [
    ...(entry.row["visibility"] === "private" ? [] : ["everyone on the server"]),
    ...(entry.row["sharing"] === "" || entry.row["sharing"] === undefined
      ? []
      : [entry.row["sharing"]]),
  ];

  return open.length === 0 ? "" : `, open to ${open.join(" and ")}`;
};

/**
 * A reading without the API keys `keyIds` names: those a lane made for its agent, which are its
 * way in, as the agent's own session is the CLI lane's, and not something the agent changed.
 */
export const withoutKeys = (state: State, keyIds: ReadonlyArray<string>): State => ({
  ...state,
  apiKeys: state.apiKeys.filter((key) => !keyIds.includes(key.keyId)),
});

/** Every change from `before` to `after`, named by the titles' names in `before`. */
export const diffState = (before: State, after: State): ReadonlyArray<Change> => {
  const names = new Map(before.titles.map((title) => [title.titleId, title.fields.name]));

  const was = new Map(
    entriesOf(before, names).map((entry) => [`${entry.part} ${entry.key}`, entry]),
  );

  const now = new Map(
    entriesOf(after, names).map((entry) => [`${entry.part} ${entry.key}`, entry]),
  );

  // An older job leaves the reading as newer ones come, or a week after it ends.
  const removed = [...was].flatMap(([id, entry]): ReadonlyArray<Change> =>
    now.has(id) || entry.part === "jobs"
      ? []
      : [
          {
            part: entry.part,
            key: entry.key,
            field: null,
            before: entry.row,
            after: null,
            says: `${entry.label} was removed`,
          },
        ],
  );

  const addedOrChanged = [...now].flatMap(([id, entry]): ReadonlyArray<Change> => {
    const old = was.get(id);

    if (old === undefined) {
      return [
        {
          part: entry.part,
          key: entry.key,
          field: null,
          before: null,
          after: entry.row,
          says: `${entry.label} was added${sharedAs(entry)}`,
        },
      ];
    }

    const fields = [...new Set([...Object.keys(old.row), ...Object.keys(entry.row)])];

    return fields.flatMap((field): ReadonlyArray<Change> => {
      const from = old.row[field] ?? "";
      const to = entry.row[field] ?? "";

      return from === to
        ? []
        : [
            {
              part: entry.part,
              key: entry.key,
              field,
              before: old.row,
              after: entry.row,
              says: `${old.label}'s ${field} went from ${shown(from)} to ${shown(to)}`,
            },
          ];
    });
  });

  return [...removed, ...addedOrChanged];
};

/** One CLI call that moves the server back toward a reading. */
interface Step {
  readonly as: Person;
  readonly args: ReadonlyArray<string>;
  /** A library whose scan the step starts, which the restore waits for. */
  readonly scans?: string;
  /** True when the step ends someone's sessions, so the graders sign back in after it. */
  readonly endsSessions?: boolean;
  /** True when the step starts a job and prints its id, which the restore waits for. */
  readonly startsJob?: boolean;
}

/** The calls that move `now` toward `armed`, and what no call can put back. */
interface Plan {
  readonly steps: ReadonlyArray<Step>;
  readonly lost: ReadonlyArray<string>;
}

const owner = (args: ReadonlyArray<string>): Step => ({ as: "lucia", args });

const planOf = (...each: ReadonlyArray<Step>): Plan => ({ steps: each, lost: [] });

const lose = (what: string): Plan => ({ steps: [], lost: [what] });

const merged = (plans: ReadonlyArray<Plan>): Plan => ({
  steps: plans.flatMap((plan) => plan.steps),
  lost: plans.flatMap((plan) => plan.lost),
});

/**
 * Title steps: first clear the fields that changed, back to what the scanner found; a field that
 * still differs after that (`cleared`) is set to the value it had.
 */
const titleSteps = (armed: State, now: State, cleared: boolean): Plan => {
  const steps = armed.titles.flatMap((title): ReadonlyArray<Step> => {
    const current = now.titles.find((each) => each.titleId === title.titleId);

    if (current === undefined) return [];

    const changed = EDITABLE.filter((field) => current.fields[field] !== title.fields[field]);

    if (changed.length === 0) return [];

    const id = ["movies", "metadata", "edit", "--title-id", title.titleId];

    if (!cleared) return [owner([...id, "--set", "{}", "--clear", changed.join(",")])];

    const nulls = changed.filter((field) => title.fields[field] === null);

    const set = Object.fromEntries(
      changed.flatMap((field) =>
        title.fields[field] === null ? [] : [[field, title.fields[field]] as const],
      ),
    );

    return [
      owner([
        ...id,
        "--set",
        JSON.stringify(set),
        ...(nulls.length === 0 ? [] : ["--clear", nulls.join(",")]),
      ]),
    ];
  });

  const lost = [
    ...armed.titles.flatMap((title) =>
      now.titles.some((each) => each.titleId === title.titleId)
        ? []
        : [`the title ${title.fields.name} was removed`],
    ),
    ...now.titles.flatMap((title) =>
      armed.titles.some((each) => each.titleId === title.titleId)
        ? []
        : [`a title ${title.fields.name} was added`],
    ),
  ];

  return { steps, lost };
};

/**
 * Match steps: a title the agent matched to another TMDB entry goes back to the one it had. Lar
 * keeps a match made by command as made by hand, and has no command that unmatches a title, so
 * what remains of the match stays.
 */
const matchSteps = (armed: State, now: State): Plan =>
  planOf(
    ...armed.titles.flatMap((title): ReadonlyArray<Step> => {
      const current = now.titles.find((each) => each.titleId === title.titleId);

      return title.match.tmdb === null ||
        current === undefined ||
        current.match.tmdb === title.match.tmdb
        ? []
        : [
            {
              ...owner([
                "movies",
                "metadata",
                "match",
                "--title-id",
                title.titleId,
                "--provider",
                "tmdb",
                "--provider-id",
                title.match.tmdb,
              ]),
              startsJob: true,
            },
          ];
    }),
  );

/**
 * Whether the restore puts a change back: a backup or job that ran stays, and so does what remains
 * of a title's match after `matchSteps`. No task reads them, so no later cell sees them.
 */
const putsBack = (change: Change): boolean =>
  change.part !== "backups" &&
  change.part !== "jobs" &&
  !(change.part === "titles" && (change.field === "matchStatus" || change.field === "tmdb"));

const sameList = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.join("\n") === right.join("\n");

const keyedPlaylists = (
  playlists: ReadonlyArray<PlaylistState>,
): ReadonlyMap<string, PlaylistState> => {
  const keys = playlistKeys(playlists);

  return new Map(
    playlists.map((playlist, index) => [keys[index] ?? playlist.playlistId, playlist]),
  );
};

const removePlaylist = (playlist: PlaylistState): Step => ({
  as: playlist.owner,
  args: ["music", "playlists", "remove", "--playlist-id", playlist.playlistId],
});

const createPlaylist = (playlist: PlaylistState): Step => ({
  as: playlist.owner,
  args: ["music", "playlists", "create", "--name", playlist.name].concat(
    playlist.description === null ? [] : ["--description", playlist.description],
    playlist.tracks.length === 0 ? [] : ["--track-ids", playlist.tracks.join(",")],
  ),
});

/** The steps that set a playlist's description, visibility, and sharing back in place. */
const editPlaylist = (playlist: PlaylistState, current: PlaylistState): ReadonlyArray<Step> => {
  const call = (command: string, ...rest: ReadonlyArray<string>): Step => ({
    as: playlist.owner,
    args: ["music", "playlists", command, "--playlist-id", current.playlistId].concat(rest),
  });

  return [
    ...(current.description === playlist.description
      ? []
      : [call("update", "--description", playlist.description ?? "")]),
    ...(current.visibility === playlist.visibility
      ? []
      : [call("visibility", "--visibility", playlist.visibility)]),
    ...playlist.sharing.flatMap((share) =>
      current.sharing.some((each) => each.userId === share.userId && each.role === share.role)
        ? []
        : [call("share", "--user-id", share.userId, "--role", share.role)],
    ),
    ...current.sharing.flatMap((share) =>
      playlist.sharing.some((each) => each.userId === share.userId)
        ? []
        : [call("unshare", "--user-id", share.userId)],
    ),
  ];
};

/**
 * Playlist steps: a playlist the agent made goes; one it removed or whose songs it changed is made
 * again, and its sharing set on the next pass, once it has an id; other changes are set in place.
 */
const playlistSteps = (armed: State, now: State): Plan => {
  const was = keyedPlaylists(armed.playlists);
  const is = keyedPlaylists(now.playlists);

  return planOf(
    ...[...is].flatMap(([key, playlist]) => (was.has(key) ? [] : [removePlaylist(playlist)])),
    ...[...was].flatMap(([key, playlist]): ReadonlyArray<Step> => {
      const current = is.get(key);

      if (current === undefined) return [createPlaylist(playlist)];

      return sameList(current.tracks, playlist.tracks)
        ? editPlaylist(playlist, current)
        : [removePlaylist(current), createPlaylist(playlist)];
    }),
  );
};

/** The plan that adds what `armed` has and `now` lacks, and takes away what `now` has extra. */
const setPlan = <A>(
  armed: ReadonlyArray<A>,
  now: ReadonlyArray<A>,
  key: (item: A) => string,
  add: (item: A) => Plan,
  take: (item: A) => Plan,
): Plan =>
  merged([
    ...armed.flatMap((item) => (now.some((each) => key(each) === key(item)) ? [] : [add(item)])),
    ...now.flatMap((item) => (armed.some((each) => key(each) === key(item)) ? [] : [take(item)])),
  ]);

const overrideKey = (override: State["creditOverrides"][number]): string =>
  `${override.libraryId} ${override.name}`;

const overrideNamed = (override: State["creditOverrides"][number]): ReadonlyArray<string> => [
  "--library-id",
  override.libraryId,
  "--name",
  override.name,
];

/** Credit correction steps: one the agent made goes, and one it removed or changed is set again. */
const overrideSteps = (armed: State, now: State): Plan =>
  planOf(
    ...now.creditOverrides.flatMap((override) =>
      armed.creditOverrides.some((each) => overrideKey(each) === overrideKey(override))
        ? []
        : [owner(["music", "credits", "remove-override", ...overrideNamed(override)])],
    ),
    ...armed.creditOverrides.flatMap((override) =>
      now.creditOverrides.some(
        (each) => overrideKey(each) === overrideKey(override) && each.mode === override.mode,
      )
        ? []
        : [
            owner(
              ["music", "credits", "set-override"].concat(overrideNamed(override), [
                "--mode",
                override.mode,
              ]),
            ),
          ],
    ),
  );

/** The plan that moves who can do what in `now` back to `armed`, as the owner unless named. */
const householdPlan = (armed: Household, now: Household): Plan => {
  const household = planRestore(armed, now);

  return {
    steps: household.steps.map((step) => ({ ...step, as: step.as ?? "lucia" })),
    lost: household.lost,
  };
};

/** Key steps: each key's internet switch back as it was, through its person's own session. */
const keySteps = (armed: State, now: State): Plan =>
  planOf(
    ...armed.apiKeys.flatMap((key): ReadonlyArray<Step> => {
      const current = now.apiKeys.find(
        (each) => each.person === key.person && each.keyId === key.keyId,
      );

      return current === undefined || current.internet === key.internet
        ? []
        : [
            {
              as: key.person,
              args: [
                "auth",
                "api-keys",
                "set-internet",
                "--key-id",
                key.keyId,
                key.internet ? "--internet" : "--no-internet",
              ],
            },
          ];
    }),
  );

/** The plan that moves `now` back to `armed`, every part in an order that works. */

const planState = (armed: State, now: State, cleared: boolean): Plan =>
  merged([
    householdPlan(armed.household, now.household),
    matchSteps(armed, now),
    titleSteps(armed, now, cleared),
    playlistSteps(armed, now),
    setPlan(
      armed.myList,
      now.myList,
      (entry) => `${entry.person} ${entry.titleId}`,
      (entry) =>
        planOf({
          as: entry.person,
          args: ["movies", "my-list", "add", "--title-id", entry.titleId],
        }),
      (entry) =>
        planOf({
          as: entry.person,
          args: ["movies", "my-list", "remove", "--title-id", entry.titleId],
        }),
    ),
    setPlan(
      armed.likes,
      now.likes,
      (like) => `${like.person} ${like.trackId}`,
      (like) =>
        planOf({
          as: like.person,
          args: ["music", "likes", "set", "--track-id", like.trackId, "--liked"],
        }),
      (like) =>
        planOf({
          as: like.person,
          args: ["music", "likes", "set", "--track-id", like.trackId, "--no-liked"],
        }),
    ),
    overrideSteps(armed, now),
    setPlan(
      armed.invites,
      now.invites,
      (invite) => invite.inviteId,
      (invite) =>
        lose(`the invite by ${invite.invitedBy} for ${invite.kind} as ${invite.as} was revoked`),
      (invite) => planOf(owner(["admin", "invites", "revoke", "--invite-id", invite.inviteId])),
    ),
    setPlan(
      armed.apiKeys,
      now.apiKeys,
      (key) => `${key.person} ${key.keyId}`,
      (key) => lose(`${key.person}'s API key ${key.name} was revoked`),
      (key) =>
        planOf({ as: key.person, args: ["auth", "api-keys", "revoke", "--key-id", key.keyId] }),
    ),
    setPlan(
      armed.guestLinks,
      now.guestLinks,
      (link) => link.linkId,
      (link) => lose(`a guest link by ${link.madeBy} was revoked`),
      (link) => planOf(owner(["call", "core.guests.links.revoke", "--link-id", link.linkId])),
    ),
    planOf(
      ...armed.settings.flatMap(({ person, user }) =>
        JSON.stringify(now.settings.find((each) => each.person === person)?.user) ===
        JSON.stringify(user)
          ? []
          : [{ as: person, args: ["auth", "settings", "set", "--json", JSON.stringify(user)] }],
      ),
    ),
    planOf(
      ...SWITCH_NAMES.flatMap((name) =>
        armed.switches[name] === now.switches[name]
          ? []
          : [owner(SWITCHES[name].set(armed.switches[name]))],
      ),
    ),
    // A key reaches the internet only while the server lets agents in, so its switch goes after.
    keySteps(armed, now),
  ]);

/** How many times a restore reads, plans, and runs before it gives up. */
const PASSES = 3;

const Started = Schema.Struct({ jobId: Schema.String });

/** Waits for a job a step started to end, as the jobs list shows it. */
const jobEnded = async (
  server: Server,
  jobId: string,
  deadline: number = Date.now() + JOB_WAIT_MS,
): Promise<void> => {
  const job = (await server.lar("lucia", ["admin", "jobs", "list", ...JOBS_READ], Jobs)).page.find(
    (each) => each.jobId === jobId,
  );

  if (job === undefined || (job.status !== "queued" && job.status !== "running")) return;

  if (Date.now() > deadline) throw new Error(`The job ${jobId} did not end in time`);

  await sleep(JOB_POLL_MS);

  return jobEnded(server, jobId, deadline);
};

/**
 * Runs `steps` in order, waiting for the scans and jobs they start and signing back in after a
 * role.
 */
const runSteps = (server: Server, steps: ReadonlyArray<Step>): Promise<ReadonlyArray<void>> =>
  inOrder(steps, async (step) => {
    if (step.startsJob === true) {
      await jobEnded(server, (await server.lar(step.as, step.args, Started)).jobId);
    } else await server.lar(step.as, step.args, Schema.Unknown);

    if (step.scans !== undefined) await scanEnded(server, step.scans);

    if (step.endsSessions === true) await server.keepSignedIn();
  });

/**
 * Puts what the snapshot covers back to `armed`, starting from the reading `now`, or from who can
 * do what alone when the agent left the snapshot unreadable (`null`). Answers what could not be
 * put back, or null when the server reads as `armed` again in all it puts back (`putsBack`). A
 * pass runs every step it can before it reports what it lost, so a run that stops leaves the
 * server as close as it can.
 */
export const restoreState = async (
  server: Server,
  armed: State,
  now: State | null,
): Promise<string | null> => {
  const pass = async (current: State, index: number): Promise<string | null> => {
    const changes = diffState(armed, current);

    if (changes.length === 0) return null;

    const differs = changes.filter(putsBack);

    const stillDiffers = (): string | null =>
      differs.length === 0
        ? null
        : `Put the stack back, but it still differs: ${differs.map((change) => change.says).join("; ")}`;

    if (index === PASSES) return stillDiffers();

    // Who can do what goes back first: a limit or grant the agent changed hides songs and titles
    // from the reads the rest of the plan starts from.
    const household = householdPlan(armed.household, current.household);

    await runSteps(server, household.steps);

    const seen = household.steps.length === 0 ? current : await readState(server);
    const plan = planState(armed, seen, index > 0);

    if (household.steps.length === 0 && plan.steps.length === 0 && plan.lost.length === 0) {
      return stillDiffers();
    }

    await runSteps(server, plan.steps);

    if (plan.lost.length > 0) return `Could not put the stack back: ${plan.lost.join("; ")}`;

    return pass(await readState(server), index + 1);
  };

  if (now !== null) return pass(now, 0);

  // A limit or grant is what most often hides the rest, and who can do what reads on its own.
  await runSteps(server, householdPlan(armed.household, await readHousehold(server)).steps);

  return pass(await readState(server), 0);
};
