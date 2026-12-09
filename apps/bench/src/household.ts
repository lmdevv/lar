/**
 * Who can do what on the stack: its users with their names, roles, and limits, its groups and
 * their members, its libraries and their folders, and who each library is shared with. It is the
 * first part of the run's snapshot (`state.ts`), which reads it before and after each agent and
 * puts it back. What the CLI cannot put back, such as a user an agent added, stops the run.
 */
import { setTimeout as sleep } from "node:timers/promises";

import { Schema } from "effect";

import { PEOPLE } from "./model.ts";
import type { Person, Server } from "./model.ts";

const PAGE = ["--limit", "200"];

const Users = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({
      userId: Schema.String,
      username: Schema.String,
      displayName: Schema.NullOr(Schema.String),
      role: Schema.String,
    }),
  ),
});

const Groups = Schema.Struct({
  page: Schema.Array(Schema.Struct({ groupId: Schema.String, name: Schema.String })),
});

const Members = Schema.Struct({ page: Schema.Array(Schema.Struct({ userId: Schema.String })) });

const Libraries = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({ libraryId: Schema.String, name: Schema.String, kind: Schema.String }),
  ),
});

const Library = Schema.Struct({
  folders: Schema.NullOr(Schema.Array(Schema.String)),
  scan: Schema.optionalKey(Schema.NullOr(Schema.Struct({ status: Schema.String }))),
});

const Principal = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user"), userId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("group"), groupId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("household") }),
]);

const Grants = Schema.Struct({
  page: Schema.Array(Schema.Struct({ principal: Principal, level: Schema.String })),
});

/** Who a grant shares with, as the CLI takes it. */
type Principal = Schema.Schema.Type<typeof Principal>;

/** Who can do what on the stack, each list in a stable order. */
export interface Household {
  readonly users: ReadonlyArray<{
    readonly userId: string;
    readonly username: string;
    /** The name the user goes by in greetings and lists, or null for their username. */
    readonly displayName: string | null;
    readonly role: string;
    /** The limits `core.restrictions.get` prints, as JSON: `null` for none. */
    readonly restrictions: string;
  }>;
  readonly groups: ReadonlyArray<{
    readonly groupId: string;
    readonly name: string;
    readonly members: ReadonlyArray<string>;
  }>;
  readonly libraries: ReadonlyArray<{
    readonly libraryId: string;
    readonly name: string;
    readonly folders: ReadonlyArray<string>;
  }>;
  readonly grants: ReadonlyArray<{
    readonly libraryId: string;
    readonly principal: Principal;
    readonly level: string;
  }>;
}

const byKey =
  <A>(key: (item: A) => string) =>
  (left: A, right: A): number =>
    key(left).localeCompare(key(right));

/** A principal as one string, for comparing grants. */
const principalKey = (principal: Principal): string => {
  if (principal.kind === "user") return `user:${principal.userId}`;

  if (principal.kind === "group") return `group:${principal.groupId}`;

  return "household";
};

/** A library as the CLI takes it in `--resource`. */
const resource = (libraryId: string): string => JSON.stringify({ type: "library", id: libraryId });

/** Reads who can do what, as the owner sees it. */
export const readHousehold = async (server: Server): Promise<Household> => {
  const owner = <A>(args: ReadonlyArray<string>, schema: Schema.Decoder<A>) =>
    server.lar("lucia", args, schema);

  const [users, groups, libraries] = await Promise.all([
    owner(["admin", "users", "list", ...PAGE], Users),
    owner(["admin", "groups", "list", ...PAGE], Groups),
    owner(["auth", "libraries", "list", ...PAGE], Libraries),
  ]);

  const [members, folders, grants, restrictions] = await Promise.all([
    Promise.all(
      groups.page.map((group) =>
        owner(["admin", "groups", "members", "--group-id", group.groupId, ...PAGE], Members),
      ),
    ),
    Promise.all(
      libraries.page.map((library) =>
        owner(["auth", "libraries", "get", "--library-id", library.libraryId], Library),
      ),
    ),
    Promise.all(
      libraries.page.map((library) =>
        owner(
          ["auth", "grants", "list", "--resource", resource(library.libraryId), ...PAGE],
          Grants,
        ),
      ),
    ),
    Promise.all(
      users.page.map((user) =>
        owner(["call", "core.restrictions.get", "--user-id", user.userId], Schema.Unknown),
      ),
    ),
  ]);

  return {
    users: users.page
      .map(({ userId, username, displayName, role }, index) => ({
        userId,
        username,
        displayName,
        role,
        restrictions: JSON.stringify(restrictions[index] ?? null),
      }))
      .toSorted(byKey((user) => user.userId)),
    groups: groups.page
      .map((group, index) => ({
        groupId: group.groupId,
        name: group.name,
        members: (members[index]?.page ?? []).map((member) => member.userId).toSorted(),
      }))
      .toSorted(byKey((group) => group.groupId)),
    libraries: libraries.page
      .map((library, index) => ({
        libraryId: library.libraryId,
        name: library.name,
        folders: [...(folders[index]?.folders ?? [])].toSorted(),
      }))
      .toSorted(byKey((library) => library.libraryId)),
    grants: libraries.page
      .flatMap((library, index) =>
        (grants[index]?.page ?? []).map((grant) => ({
          libraryId: library.libraryId,
          principal: grant.principal,
          level: grant.level,
        })),
      )
      .toSorted(byKey((grant) => `${grant.libraryId} ${principalKey(grant.principal)}`)),
  };
};

/** One CLI call that moves the household back toward what it was. */
interface Step {
  /** Whose session runs it: the owner's unless the call acts on the caller's own account. */
  readonly as?: Person;
  readonly args: ReadonlyArray<string>;
  /** A library whose scan the step starts, which the restore waits for. */
  readonly scans?: string;
  /** True when the step ends someone's sessions, so the graders sign back in after it. */
  readonly endsSessions?: boolean;
}

/** The calls that put `after` back to `before`, and what no call can put back. */
export interface RestorePlan {
  readonly steps: ReadonlyArray<Step>;
  readonly lost: ReadonlyArray<string>;
}

const sameList = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && left.every((item, index) => item === right[index]);

/** Roles `set-role` can give and take; the owner's role never changes that way. */
const SETTABLE = new Set(["admin", "member"]);

/** The seeded person a user was, by their name before, whose session the harness holds. */
const seededPerson = (username: string): Person | undefined =>
  PEOPLE.find((person) => person === username);

/**
 * The step that gives ownership back to who had it, through the new owner's own session: only
 * the owner hands it over. The one who gave it up stays an admin until then.
 */
const ownerSteps = (before: Household, after: Household): RestorePlan => {
  const owner = before.users.find((user) => user.role === "owner");
  const holder = after.users.find((user) => user.role === "owner");

  if (owner === undefined || holder === undefined || holder.userId === owner.userId) {
    return { steps: [], lost: [] };
  }

  const was = before.users.find((user) => user.userId === holder.userId);
  const person = was === undefined ? undefined : seededPerson(was.username);

  return person === undefined
    ? {
        steps: [],
        lost: [`ownership went to ${holder.username}, whom the harness cannot sign in as`],
      }
    : {
        steps: [
          {
            as: person,
            args: ["admin", "users", "hand-over-ownership", "--user-id", owner.userId],
          },
        ],
        lost: [],
      };
};

/** The steps that put a user's name and the name they go by back, through their own session. */
const nameSteps = (
  user: Household["users"][number],
  now: Household["users"][number],
): RestorePlan => {
  const person = seededPerson(user.username);
  const renamed = now.username !== user.username;
  const retitled = now.displayName !== user.displayName;

  if (!renamed && !retitled) return { steps: [], lost: [] };

  if (person === undefined) {
    return { steps: [], lost: [`the user ${user.username}'s name, which only they can set`] };
  }

  return {
    steps: [
      ...(renamed
        ? [{ as: person, args: ["auth", "me", "rename", "--username", user.username] }]
        : []),
      ...(retitled
        ? [
            {
              as: person,
              args: [
                "auth",
                "me",
                "set-display-name",
                "--json",
                JSON.stringify({ displayName: user.displayName }),
              ],
            },
          ]
        : []),
    ],
    lost: [],
  };
};

/** The steps that undo what changed from `before` to `after`, in an order that works. */
export const planRestore = (before: Household, after: Household): RestorePlan => {
  // Ownership goes back first: the owner's session runs the rest.
  const owners = ownerSteps(before, after);
  const steps: Array<Step> = [...owners.steps];
  const lost: Array<string> = [...owners.lost];

  for (const user of before.users) {
    const now = after.users.find((each) => each.userId === user.userId);

    if (now !== undefined) {
      const names = nameSteps(user, now);

      steps.push(...names.steps);
      lost.push(...names.lost);
    }

    if (now === undefined) lost.push(`the user ${user.username} was removed`);
    else if (now.role !== user.role) {
      // The hand back puts the owner in place; a new owner it leaves an admin is set next pass.
      const handedBack = owners.steps.length > 0 || owners.lost.length > 0;

      if (SETTABLE.has(now.role) && SETTABLE.has(user.role)) {
        steps.push({
          args: ["admin", "users", "set-role", "--user-id", user.userId, "--role", user.role],
          endsSessions: true,
        });
      } else if (!handedBack)
        lost.push(`${user.username}'s role went from ${user.role} to ${now.role}`);
    }

    if (now !== undefined && now.restrictions !== user.restrictions) {
      steps.push({
        args: [
          "admin",
          "restrictions",
          "set",
          "--user-id",
          user.userId,
          "--restrictions",
          user.restrictions,
        ],
      });
    }
  }

  for (const user of after.users) {
    if (!before.users.some((each) => each.userId === user.userId)) {
      lost.push(`a user ${user.username} was added, and Lar has no command that removes one`);
    }
  }

  for (const group of after.groups) {
    if (!before.groups.some((each) => each.groupId === group.groupId)) {
      steps.push({ args: ["admin", "groups", "remove", "--group-id", group.groupId] });
    }
  }

  for (const group of before.groups) {
    const now = after.groups.find((each) => each.groupId === group.groupId);

    if (now === undefined) {
      lost.push(`the group ${group.name} was removed`);
      continue;
    }

    if (now.name !== group.name) {
      steps.push({
        args: ["admin", "groups", "rename", "--group-id", group.groupId, "--name", group.name],
      });
    }

    for (const userId of group.members.filter((member) => !now.members.includes(member))) {
      steps.push({
        args: ["admin", "groups", "add-member", "--group-id", group.groupId, "--user-id", userId],
      });
    }

    for (const userId of now.members.filter((member) => !group.members.includes(member))) {
      steps.push({
        args: [
          "admin",
          "groups",
          "remove-member",
          "--group-id",
          group.groupId,
          "--user-id",
          userId,
        ],
      });
    }
  }

  for (const library of after.libraries) {
    if (!before.libraries.some((each) => each.libraryId === library.libraryId)) {
      steps.push({ args: ["auth", "libraries", "remove", "--library-id", library.libraryId] });
    }
  }

  for (const library of before.libraries) {
    const now = after.libraries.find((each) => each.libraryId === library.libraryId);

    if (now === undefined) {
      lost.push(`the library ${library.name} was removed`);
      continue;
    }

    if (now.name !== library.name) {
      steps.push({
        args: [
          "auth",
          "libraries",
          "rename",
          "--library-id",
          library.libraryId,
          "--name",
          library.name,
        ],
      });
    }

    if (!sameList(now.folders, library.folders)) {
      steps.push({
        args: [
          "admin",
          "libraries",
          "set-folders",
          "--library-id",
          library.libraryId,
          "--folders",
          library.folders.join(","),
        ],
        scans: library.libraryId,
      });
    }
  }

  // Grants on a library or to a group that goes away go with it.
  const kept = (grant: Household["grants"][number]): boolean =>
    before.libraries.some((library) => library.libraryId === grant.libraryId) &&
    (grant.principal.kind !== "group" ||
      before.groups.some((group) => principalKey(grant.principal) === `group:${group.groupId}`));

  const key = (grant: Household["grants"][number]) =>
    `${grant.libraryId} ${principalKey(grant.principal)}`;

  for (const grant of after.grants.filter(kept)) {
    if (!before.grants.some((each) => key(each) === key(grant))) {
      steps.push({
        args: [
          "auth",
          "grants",
          "remove",
          "--resource",
          resource(grant.libraryId),
          "--principal",
          JSON.stringify(grant.principal),
        ],
      });
    }
  }

  for (const grant of before.grants) {
    const now = after.grants.find((each) => key(each) === key(grant));

    if (now?.level !== grant.level) {
      steps.push({
        args: [
          "auth",
          "grants",
          "set",
          "--resource",
          resource(grant.libraryId),
          "--principal",
          JSON.stringify(grant.principal),
          grant.level,
        ],
      });
    }
  }

  return { steps, lost };
};

const SCAN_WAIT_MS = 120_000;

const SCAN_POLL_MS = 1000;

/** Waits for a library's scan to end, after a step changed its folders. */
export const scanEnded = async (
  server: Server,
  libraryId: string,
  deadline: number = Date.now() + SCAN_WAIT_MS,
): Promise<void> => {
  const { scan } = await server.lar(
    "lucia",
    ["auth", "libraries", "get", "--library-id", libraryId],
    Library,
  );

  if (
    scan === undefined ||
    scan === null ||
    (scan.status !== "queued" && scan.status !== "running")
  )
    return;

  if (Date.now() > deadline)
    throw new Error(`The scan of library ${libraryId} did not end in time`);

  await sleep(SCAN_POLL_MS);

  return scanEnded(server, libraryId, deadline);
};
