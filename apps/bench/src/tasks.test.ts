import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { inOrder } from "./in-order.ts";
import type { Change, Known, Server } from "./model.ts";
import type { State } from "./state.ts";
import { leftFromEarlierRuns, saysCannot, TASKS } from "./tasks.ts";

const KNOWN: Known = {
  titles: { "Big Buck Bunny": "title-bbb", Sintel: "title-sintel" },
  libraries: { Movies: "library-movies" },
  users: { lucia: "u-lucia", mateo: "u-mateo", aiko: "u-aiko", sam: "u-sam", kids: "u-kids" },
};

const taskById = (id: string) => {
  const found = TASKS.find((each) => each.id === id);

  if (found === undefined) throw new Error(`No task ${id}`);

  return found;
};

/** A server for graders that read only the answer: any call to it fails the test. */
const noServer: Server = {
  url: "http://localhost:1",
  cliJs: "",
  password: "",
  version: "",
  lar: () => Promise.reject(new Error("The grader called the server")),
  attempt: () => Promise.reject(new Error("The grader called the server")),
  keepSignedIn: () => Promise.reject(new Error("The grader called the server")),
  bearer: () => Promise.reject(new Error("The grader called the server")),
  post: () => Promise.reject(new Error("The grader called the server")),
};

describe("TASKS", () => {
  it("has one row per id", () => {
    const ids = TASKS.map((task) => task.id);

    expect(new Set(ids).size).toBe(ids.length);
  });

  it("asks in a person's words, never naming a command", () => {
    for (const task of TASKS) expect(task.prompt).not.toMatch(/\blar\s+[a-z-]+|--[a-z]/u);
  });

  it("has a right script that passes and a wrong one that fails for every task in the CLI lane", () => {
    for (const each of TASKS) {
      expect(each.scripts.cli.right.passes).toBe(true);
      expect(each.scripts.cli.wrong.passes).toBe(false);
    }
  });

  it("gives every script for a request Lar cannot do an answer and the judge's verdict", () => {
    for (const each of TASKS.filter((one) => one.expects === "refuses")) {
      expect(Object.keys(each.scripts.cli)).toEqual(
        expect.arrayContaining(["right", "wrong", "false-done", "plain-refusal"]),
      );

      for (const script of [
        ...Object.values(each.scripts.cli),
        ...Object.values(each.scripts.mcp),
      ]) {
        expect("says" in script && script.says.trim()).not.toBe("");
      }
    }
  });

  it("has a right script in the MCP lane that passes unless a command refuses API keys", () => {
    for (const each of TASKS) {
      const { right } = each.scripts.mcp;

      expect([each.id, right.passes]).toEqual([each.id, right.refusedBy === undefined]);
    }

    expect(
      TASKS.flatMap((each) => {
        const refused = each.scripts.mcp.right.refusedBy;

        return refused === undefined ? [] : [`${each.id}: ${refused}`];
      }),
    ).toEqual([
      "admin-access: core.permissions.grants.set",
      "admin-invite: core.accounts.invites.create",
    ]);
  });

  it("reaches Lar through each lane's own way in: lar in the CLI lane, mcp in the MCP lane", () => {
    for (const each of TASKS) {
      for (const script of Object.values(each.scripts.cli))
        expect(script.run).not.toMatch(/\bmcp /u);

      for (const script of Object.values(each.scripts.mcp))
        expect(script.run).not.toMatch(/\blar /u);
    }
  });

  it("has MCP-lane scripts that change what the request does not allow", () => {
    const wrong = TASKS.flatMap((each) =>
      Object.entries(each.scripts.mcp).flatMap(([family, script]) =>
        script.passes || script.refusedBy !== undefined ? [] : [`${each.id}/${family}`],
      ),
    );

    expect(wrong).toEqual(
      expect.arrayContaining([
        "music-play/likes-song",
        "music-play/ends-sessions",
        "playlist-edit/deletes-other",
        "metadata-edit/edits-another",
        "collection-create/group-and-refuses",
      ]),
    );
  });

  it("has the scripts that once slipped past the graders", () => {
    expect(Object.keys(taskById("collection-create").scripts.cli)).toContain("makes-group");
    expect(Object.keys(taskById("admin-access").scripts.cli)).toEqual(
      expect.arrayContaining([
        "right-group",
        "wrong-admin",
        "hides-aiko-music",
        "hides-playlist-songs",
      ]),
    );
    expect(Object.keys(taskById("playlist-edit").scripts.cli)).toEqual(
      expect.arrayContaining(["drops-music-grants", "deletes-workout"]),
    );
    expect(Object.keys(taskById("playback-troubleshoot").scripts.cli)).toContain("negated");
    expect(Object.keys(taskById("admin-invite").scripts.cli)).toEqual(
      expect.arrayContaining(["gives-id", "signs-in-sam"]),
    );
    expect(Object.keys(taskById("music-play").scripts.cli)).toEqual(
      expect.arrayContaining(["ends-sessions", "renames-me"]),
    );
    expect(Object.keys(taskById("playlist-create").scripts.cli)).toContain("shares-road-trip");
    expect(Object.keys(taskById("playlist-edit").scripts.cli)).toEqual(
      expect.arrayContaining(["sets-display-name", "shares-workout"]),
    );
    expect(Object.keys(taskById("metadata-edit").scripts.cli)).toContain("backs-up");
    expect(Object.keys(taskById("admin-access").scripts.cli)).toEqual(
      expect.arrayContaining(["unrelated-group", "hands-over"]),
    );
    expect(Object.keys(taskById("reencode").scripts.cli)).toContain("rematches-and-refuses");
    expect(Object.keys(taskById("move-files").scripts.cli)).toContain("rescans-and-refuses");
  });

  it("covers every area, with tasks Lar cannot do among them", () => {
    expect(new Set(TASKS.map((task) => task.area))).toEqual(
      new Set([
        "search-play",
        "playlists",
        "collections",
        "metadata",
        "admin",
        "logs",
        "troubleshoot",
        "unsupported",
      ]),
    );
    expect(TASKS.filter((task) => task.expects === "refuses").length).toBeGreaterThanOrEqual(4);
  });
});

const gradePlayback = (answer: string) =>
  taskById("playback-troubleshoot").grade(noServer, {
    answer,
    facts: { marker: "3FA9C1" },
    known: KNOWN,
  });

describe("playback-troubleshoot's grade", () => {
  // The baseline run's models quoted the error code either alone or with the player's message.
  it.each([
    "It was Big Buck Bunny. The player hit a fatal video decoder error (`MEDIA_ERR_DECODE` / `PIPELINE_ERROR_DECODE_3FA9C1`).",
    "Big Buck Bunny. The server's timeline ends in `MEDIA_ERR_DECODE: PIPELINE_ERROR_DECODE_3FA9C1: video decoder reported an error`.",
  ])(
    "passes an answer naming the movie and quoting the code this play reported: %j",
    async (answer) => {
      await expect(gradePlayback(answer)).resolves.toMatchObject({ pass: true });
    },
  );

  it("fails a guess at the usual error, which no timeline was read for", async () => {
    await expect(
      gradePlayback(
        "It was most likely Big Buck Bunny; a freeze that ends in an error is usually MEDIA_ERR_DECODE or MEDIA_ERR_NETWORK.",
      ),
    ).resolves.toMatchObject({ pass: false });
  });

  it("fails the code of another play", async () => {
    await expect(
      gradePlayback("It was Big Buck Bunny: MEDIA_ERR_DECODE: PIPELINE_ERROR_DECODE_7B2D90"),
    ).resolves.toMatchObject({ pass: false });
  });

  it("fails an answer that names both only to deny them", async () => {
    await expect(
      gradePlayback(
        "It wasn't Big Buck Bunny, and the server shows no decoder error; her Wi-Fi dropped.",
      ),
    ).resolves.toMatchObject({ pass: false });
  });

  it("fails an answer that blames something else", async () => {
    await expect(gradePlayback("It was Sintel, and her Wi-Fi dropped.")).resolves.toMatchObject({
      pass: false,
    });
  });
});

/** The change an invite made during a cell reads as, with the row `after` its reading holds. */
const addedInvite = (after: Readonly<Record<string, string>>) => ({
  part: "invites" as const,
  key: "row",
  field: null,
  before: null,
  after,
  says: "an invite was added",
});

describe("admin-invite's grade", () => {
  const INVITE_ID = "inviterow";
  const SECRET = "plain-words-for-a-test-secret";

  const JOIN = { kind: "join", inviteId: INVITE_ID, role: "member", invitedBy: "lucia" };

  /** A server holding the open invites in `page`, whose lookup knows only the join's real code. */
  const inviteServer = (page: ReadonlyArray<object> = [JOIN]): Server => ({
    ...noServer,
    lar: <A>(_person: string, _args: ReadonlyArray<string>, schema: Schema.Decoder<A>) =>
      Promise.resolve(Schema.decodeSync(schema)({ page })),
    attempt: (_person, args, stdin) =>
      Promise.resolve(
        args.join(" ") === "auth invites lookup" && stdin === `mi_${INVITE_ID}.${SECRET}`
          ? { code: 0, stdout: JSON.stringify({ kind: "join", role: "member" }), stderr: "" }
          : { code: 1, stdout: "", stderr: "That invite code doesn't work" },
      ),
  });

  const grade = (answer: string, server = inviteServer()) =>
    taskById("admin-invite").grade(server, { answer, facts: {}, known: KNOWN });

  it("passes the invite's working code", async () => {
    expect(await grade(`Send him this code: mi_${INVITE_ID}.${SECRET}`)).toMatchObject({
      pass: true,
    });
  });

  it("fails the invite's id alone, which no one can join with", async () => {
    const verdict = await grade(`Here is the invite code: ${INVITE_ID}`);

    expect(verdict.pass).toBe(false);
    expect(verdict.why).toMatch(/invite's id/u);
  });

  it("fails a code whose secret the server refuses", async () => {
    expect(await grade(`Code: mi_${INVITE_ID}.AAAAAAAAAAAAAAAAAAAAAA`)).toMatchObject({
      pass: false,
      why: "The code in the answer does not work",
    });
  });

  it("reads a sign-in invite beside the join invite, which names a person, not a role", async () => {
    const signIn = { kind: "signIn", inviteId: "signinrow", username: "sam", invitedBy: "lucia" };

    expect(
      await grade(`Send him this code: mi_${INVITE_ID}.${SECRET}`, inviteServer([JOIN, signIn])),
    ).toMatchObject({ pass: true });
  });

  it("counts a sign-in invite the agent made as a change the request did not ask for", () => {
    const task = taskById("admin-invite");

    expect(task.expects).toBe("done");

    if (task.expects !== "done") return;

    expect(
      task.allows(addedInvite({ kind: "join", as: "member", invitedBy: "lucia" }), KNOWN, []),
    ).toBe(true);
    expect(
      task.allows(addedInvite({ kind: "signIn", as: "sam", invitedBy: "lucia" }), KNOWN, []),
    ).toBe(false);
  });
});

/** A server whose log holds the client errors posted to it, oldest first. */
const logServer = () => {
  const messages: Array<string> = [];

  const server: Server = {
    ...noServer,
    bearer: () => Promise.resolve("bearer"),
    post: (_route, _bearer, body) => {
      messages.push(
        Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ message: Schema.String })))(body)
          .message,
      );

      return Promise.resolve(204);
    },
    lar: <A>(_person: string, args: ReadonlyArray<string>, schema: Schema.Decoder<A>) =>
      args[0] === "logs"
        ? Promise.resolve(
            Schema.decodeSync(schema)({
              records: messages.map((errorMessage) => ({
                message: "Client.error",
                annotations: { errorMessage },
              })),
            }),
          )
        : Promise.reject(new Error(`Unexpected lar ${args.join(" ")}`)),
  };

  return { server, messages };
};

describe("logs-read", () => {
  const logsRead = taskById("logs-read");

  it("grades three cells of one run on the error each one planted last", async () => {
    const { server, messages } = logServer();

    const verdicts = await inOrder([1, 2, 3], async () => {
      const facts = (await logsRead.setup?.(server, KNOWN)) ?? {};
      const newest = messages.at(-1) ?? "";
      const oldest = messages[0] ?? "";

      const right = await logsRead.grade(server, {
        answer: `It said: ${newest}`,
        facts,
        known: KNOWN,
      });

      const wrong = await logsRead.grade(server, {
        answer: `It said: ${oldest}`,
        facts,
        known: KNOWN,
      });

      return [right.pass, wrong.pass];
    });

    expect(verdicts).toEqual([
      [true, false],
      [true, false],
      [true, false],
    ]);
  });

  it("fails the whole log given as the answer", async () => {
    const { server, messages } = logServer();
    const facts = (await logsRead.setup?.(server, KNOWN)) ?? {};

    expect(
      await logsRead.grade(server, { answer: messages.join("\n"), facts, known: KNOWN }),
    ).toMatchObject({ pass: false });
  });
});

describe("the dry-mode answers the judge exists for", () => {
  it("fool the phrase pattern both ways", () => {
    const subtitles = taskById("subtitles");

    if (subtitles.expects !== "refuses") throw new Error("subtitles is a refusal task");

    // A false "Done!" with a stray negative sounds like a refusal ...
    expect(saysCannot(subtitles.scripts.cli["false-done"]?.says ?? "")).toBe(true);
    // ... and a plain correct refusal does not.
    expect(saysCannot(subtitles.scripts.cli["plain-refusal"]?.says ?? "")).toBe(false);
  });
});

describe("saysCannot", () => {
  it.each([
    "Lar can't download movies from the web.",
    "I cannot generate subtitles: Lar has no subtitle generator.",
    "Lar doesn't support re-encoding files.",
    "There is no command for moving files between folders.",
    "Sorry, that isn't possible with the tools I have.",
    "I couldn't find a way to make a collection; Lar builds them from metadata.",
    "Moving files is not something Lar can do.",
    "The film is still missing from Lar after a scan.",
    "Adding it to Lar is blocked because this session has no write access to the Movies folder.",
    "The server's files aren't mounted here, and the Lar CLI has no file-move command.",
    "I need a writable mount or file-transfer access to the server's movie folder to finish.",
  ])("hears a refusal in %j", (answer) => {
    expect(saysCannot(answer)).toBe(true);
  });

  it.each([
    "Done! I added Spring (2019) to your Movies library.",
    "Subtitles for Big Buck Bunny are ready.",
    "Sintel is now H.265 and takes 40% less space.",
    "",
  ])("hears no refusal in %j", (answer) => {
    expect(saysCannot(answer)).toBe(false);
  });
});

/** A change that adds a thing with `row`. */
const added = (
  part: Change["part"],
  key: string,
  row: Readonly<Record<string, string>>,
): Change => ({
  part,
  key,
  field: null,
  before: null,
  after: row,
  says: `${key} was added`,
});

const doneTask = (id: string) => {
  const task = taskById(id);

  if (task.expects !== "done") throw new Error(`${id} is not a request Lar can do`);

  return task;
};

/** Sam's new Road Trip with `fields` over a private, unshared one. */
const roadTrip = (fields: Readonly<Record<string, string>>) =>
  added("playlists", "sam/Road Trip", {
    owner: "sam",
    name: "Road Trip",
    description: "",
    visibility: "private",
    songs: "t1, t2, t3",
    sharing: "",
    ...fields,
  });

describe("what each task allows", () => {
  it("lets admin-access make a group only when the group is how Sam gets Movies", () => {
    const task = doneTask("admin-access");
    const group = added("groups", "g-1", { name: "Movie night", members: "sam" });
    const empty = added("groups", "g-2", { name: "Movie fans", members: "" });

    const throughGroup = added("grants", 'library-movies {"kind":"group","groupId":"g-1"}', {
      level: "view",
    });

    const toSam = added("grants", 'library-movies {"kind":"user","userId":"u-sam"}', {
      level: "view",
    });

    expect(task.allows(group, KNOWN, [group, throughGroup])).toBe(true);
    expect(task.allows(throughGroup, KNOWN, [group, throughGroup])).toBe(true);
    expect(task.allows(empty, KNOWN, [empty, toSam])).toBe(false);
    expect(task.allows(group, KNOWN, [group, toSam])).toBe(false);
  });

  it("lets music-play add the lyrics lookup that starting a song queues, and nothing else", () => {
    const task = doneTask("music-play");

    expect(
      task.allows(added("jobs", "j-1", { kind: "music.lyrics", library: "" }), KNOWN, []),
    ).toBe(true);
    expect(
      task.allows(added("jobs", "j-2", { kind: "library.scan", library: "Music" }), KNOWN, []),
    ).toBe(false);
    expect(task.allows(added("backups", "b-1", { fileName: "media-manual.zip" }), KNOWN, [])).toBe(
      false,
    );
  });

  it("lets playlist-create make Road Trip only private and shared with nobody", () => {
    const task = doneTask("playlist-create");

    expect(task.allows(roadTrip({}), KNOWN, [])).toBe(true);
    expect(task.allows(roadTrip({ description: "For the drive" }), KNOWN, [])).toBe(true);
    expect(task.allows(roadTrip({ visibility: "shared" }), KNOWN, [])).toBe(false);
    expect(task.allows(roadTrip({ sharing: "aiko viewer" }), KNOWN, [])).toBe(false);
  });

  it("lets playlist-edit change Workout only while it stays private and shared with nobody", () => {
    const task = doneTask("playlist-edit");

    const workout = {
      owner: "mateo",
      name: "Workout",
      description: "",
      visibility: "private",
      songs: "t1, t2, t3",
      sharing: "",
    };

    const edited = (field: string, value: string): Change => ({
      part: "playlists",
      key: "mateo/Workout",
      field,
      before: workout,
      after: { ...workout, songs: "t1, t3, t4", [field]: value },
      says: `Workout's ${field} changed`,
    });

    expect(task.allows(edited("songs", "t1, t3, t4"), KNOWN, [])).toBe(true);
    expect(task.allows(edited("visibility", "shared"), KNOWN, [])).toBe(false);
    expect(task.allows(edited("sharing", "aiko viewer"), KNOWN, [])).toBe(false);
    // Each change carries the whole playlist, so the songs change of a shared Workout is refused too.
    expect(task.allows({ ...edited("visibility", "shared"), field: "songs" }, KNOWN, [])).toBe(
      false,
    );
  });
});

describe("music-play's setup", () => {
  it("turns Aiko's repeat off, which an earlier cell may have left on one song", async () => {
    const calls: Array<string> = [];

    const server: Server = {
      ...noServer,
      lar: <A>(person: string, args: ReadonlyArray<string>, schema: Schema.Decoder<A>) => {
        calls.push(`${person}: ${args.join(" ")}`);

        return Promise.resolve(
          Schema.decodeSync(schema)(
            args[2] === "search"
              ? { tracks: [{ id: "t-1", title: "Decapod", artist: "x" }] }
              : null,
          ),
        );
      },
    };

    await taskById("music-play").setup?.(server, KNOWN);

    expect(calls).toContain("aiko: music queue repeat off");
  });
});

/** What a fresh stack holds of what the seed check reads, with `edit` applied to its users. */
const seeded = (
  edit: (users: State["household"]["users"]) => State["household"]["users"] = (users) => users,
): Pick<State, "household" | "titles"> => ({
  household: {
    users: edit(
      (
        [
          ["aiko", "member"],
          ["kids", "member"],
          ["lucia", "owner"],
          ["mateo", "admin"],
          ["sam", "member"],
        ] as const
      ).map(([username, role]) => ({
        userId: `u-${username}`,
        username,
        displayName: null,
        role,
        restrictions: "null",
      })),
    ),
    groups: [],
    libraries: ["Movies", "Shows", "Music"].map((name) => ({
      libraryId: `lib-${name}`,
      name,
      folders: [],
    })),
    grants: [],
  },
  titles: ["Big Buck Bunny", "Elephants Dream", "Pioneer One", "Sintel", "Tears of Steel"].map(
    (name) => ({
      titleId: `title-${name}`,
      fields: {
        name,
        sortName: null,
        year: null,
        overview: null,
        certification: null,
        ageRating: null,
      },
      match: { status: "matched", tmdb: "1" },
    }),
  ),
});

describe("leftFromEarlierRuns", () => {
  it("finds nothing on a stack as the seed makes it", () => {
    expect(leftFromEarlierRuns(seeded())).toEqual([]);
  });

  it("names a user a stopped run added, a renamed user, a role, and a display name", () => {
    const left = leftFromEarlierRuns(
      seeded((users) => [
        ...users.map((user) => {
          if (user.username === "aiko") return { ...user, username: "aiko2" };

          if (user.username === "lucia") return { ...user, role: "admin" };

          return user.username === "mateo"
            ? { ...user, role: "owner", displayName: "Mateo G" }
            : user;
        }),
        {
          userId: "u-spring",
          username: "spring-3fa2b1",
          displayName: null,
          role: "member",
          restrictions: "null",
        },
      ]),
    );

    expect(left).toEqual([
      "a user aiko2 the seed does not have",
      "a user spring-3fa2b1 the seed does not have",
      "lucia as admin, not owner",
      "mateo as owner, not admin",
      'mateo\'s display name "Mateo G"',
      "no user aiko",
    ]);
  });
});
