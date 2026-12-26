import { join } from "node:path";

import { Effect, Exit, Option, Redacted, Schema, Scope } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fileInfo, writeText } from "../testing/stack-processes.ts";
import {
  core,
  eventually,
  issueServiceKey,
  personIn,
  patchByHand,
  runHost,
  signInAgain,
  startCoreServer,
} from "../testing/core-stack.ts";
import type { CoreServer, Person } from "../testing/core-stack.ts";
import { importArchive, makeWorkDir, removeDir } from "../testing/core-host.ts";

const platformRoot = join(import.meta.dirname, "..", "..", "..", "..", "packages", "platform");

const EXPIRED = "media-nightly-2020-01-01T03-00-00-000Z.zip";

const PARTIAL = ".partial-media-manual-2020-01-02T03-00-00-000Z.zip";

let scope: Scope.Closeable;

let workDir = "";

let backupDir = "";

let admin: Person;

let member: Person;

let server: CoreServer;

let serviceKey: Redacted.Redacted;

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

interface Listed {
  readonly id: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly trigger: "nightly" | "manual";
}

const listBackups = async (person: Person): Promise<ReadonlyArray<Listed>> =>
  (
    await run(
      person.platform.core.server.backups.list({
        paginationOpts: { numItems: 50, cursor: null },
      }),
    )
  ).page;

const backUp = async (person: Person): Promise<Listed> => {
  const before = new Set((await listBackups(person)).map((backup) => backup.fileName));

  await run(person.platform.core.server.backups.run({}));

  return eventually(
    "the backup job records a new archive",
    async () => {
      const added = (await listBackups(person)).find((backup) => !before.has(backup.fileName));

      return Option.fromNullishOr(added);
    },
    120_000,
  );
};

const restore = async (person: Person, backupId: string, signal?: AbortSignal) => {
  const token = await run(person.platform.session.accessToken);

  return fetch(`${server.baseUrl}/api/backups/restore`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...Option.match(token, {
        onNone: () => ({}),
        onSome: (value) => ({ authorization: `Bearer ${Redacted.value(value)}` }),
      }),
    },
    body: JSON.stringify({ backupId }),
    signal: signal ?? null,
  });
};

const Failure = Schema.Struct({ code: Schema.String, message: Schema.String });

/** The guest address the server is told, and the core stores: this host's loopback name. */
const GUEST_URL = "http://localhost";

/** The status a raw MCP `initialize` POST to `url`'s `/mcp` answers with `key`. */
const mcpStatus = async (url: string, key: string): Promise<number> =>
  (
    await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "raw", version: "1.0.0" },
        },
      }),
    })
  ).status;

/** Sets the core's guest address as the image's init does. */
const setAddress = (address: string | null) =>
  runHost("core/guests/access:setAddress", { address }, Schema.Null);

/** Whether `person`'s key `keyId` reads as switched to the internet in their own key list. */
const switchShows = async (person: Person, keyId: string) => {
  const { page } = await run(
    person.platform.core.auth.apiKeys.list({ paginationOpts: { numItems: 200, cursor: null } }),
  );

  return page.find((key) => key.keyId === keyId)?.internet;
};

const onShelf = async (person: Person, shelf: "timeline" | "trash") =>
  (
    await run(
      person.platform.photos.timeline.page({
        shelf,
        paginationOpts: { numItems: 10, cursor: null },
      }),
    )
  ).page;

/** Gives a person a vault with one photo, puts it in the trash, and answers its ID. */
const trashedPhoto = async (person: Person) => {
  const { userId } = await run(person.platform.core.auth.sessions.current());
  const place = await runHost("photos/probe:vault", { ownerId: userId }, Schema.String);

  await runHost(
    "photos/probe:add",
    { place, photos: [{ name: "rescued.jpg", takenAt: 1000 }] },
    Schema.Array(Schema.String),
  );

  const photoIds = (await onShelf(person, "timeline")).map(({ id }) => id);

  await run(person.platform.photos.assets.trash({ photoIds }));

  return photoIds;
};

const trashClock = () =>
  runHost(
    "photos/probe:trashState",
    {},
    Schema.Struct({
      id: Schema.String,
      notedAt: Schema.Finite,
      lived: Schema.Finite,
      from: Schema.Finite,
      run: Schema.NullOr(Schema.String),
      wanted: Schema.Boolean,
      note: Schema.String,
    }),
  );

const HOUR_MS = 60 * 60 * 1000;

/**
 * Has 40 days pass on the trash's clock, all of them counting, with a run under way, the day's next
 * asked for, and an hour gone since the last note, so that the next one begins it. That one comes in
 * `ms`.
 */
const passFortyDays = async (ms: number): Promise<void> => {
  const { id, notedAt, lived } = await trashClock();
  const later = lived + 40 * 24 * HOUR_MS;

  await patchByHand("photoTrash", [id], {
    lived: later,
    from: 0,
    run: "under-way",
    wanted: true,
    notedAt: notedAt - HOUR_MS,
  });
  await runHost("photos/probe:nameNote", { lived: later, ms }, Schema.String);
};

/** What the trash's clock said as each hourly note to come was scheduled. */
const notesDue = async () =>
  (
    await runHost(
      "photos/probe:trashNotes",
      {},
      Schema.Array(Schema.Struct({ lived: Schema.Finite })),
    )
  ).map(({ lived }) => lived);

/** 30 days from when the trash's time last started anew, by the server's clock. */
const goesAnew = async () => {
  const { notedAt, lived, from } = await trashClock();

  return notedAt - lived + from + 2_592_000_000;
};

/** Has the run that the backup holds start its batches, which it may not. */
const expectRunEnded = async () => {
  await runHost("photos/trash:vaults", { run: "under-way", cursor: null }, Schema.Null);
  expect(await trashClock()).toMatchObject({ run: "under-way", wanted: true });
};

/** What else a restore does, for the tests after one that imports by hand. */
const settleJobs = () =>
  runHost("core/maintenance:settleRestoredJobs", {}, Schema.Struct({ settled: Schema.Finite }));

describe.skipIf(core === undefined)(
  "backups and restores of the core",
  { timeout: 180_000 },
  () => {
    beforeAll(async () => {
      scope = await run(Scope.make());
      workDir = await makeWorkDir("media-core-backup-");
      backupDir = await makeWorkDir("media-core-backups-");
      await writeText(join(backupDir, EXPIRED), "an expired archive");
      await writeText(join(backupDir, PARTIAL), "a partial export");
      admin = await personIn(scope, "admin");
      member = await personIn(scope, "member");
      serviceKey = await issueServiceKey();

      server = await startCoreServer(scope, {
        serviceKey,
        libraryRoot: join(workDir, "library"),
        workDir: join(workDir, "server"),
        env: {
          BACKUP_DIR: backupDir,
          CONVEX_URL: core?.url ?? "",
          CONVEX_SELF_HOSTED_ADMIN_KEY: core?.adminKey ?? "",
          CONVEX_BACKEND_DIR: platformRoot,
          LAR_GUEST_URL: GUEST_URL,
        },
      });
    }, 180_000);

    afterAll(async () => {
      await run(Scope.close(scope, Exit.void));
      await removeDir(workDir);
      await removeDir(backupDir);
    }, 60_000);

    it("lists archives found in the folder at startup", async () => {
      await eventually("the startup sync lists the expired archive", async () =>
        (await listBackups(admin)).some((backup) => backup.fileName === EXPIRED)
          ? Option.some(true)
          : Option.none(),
      );
    });

    it("backs up into a private archive, records it, and prunes past the retention", async () => {
      const taken = await backUp(admin);

      expect(taken.fileName).toMatch(/^media-manual-.*\.zip$/u);
      expect(taken.trigger).toBe("manual");

      await eventually("the prune drops the expired archive", async () =>
        (await listBackups(admin)).every((backup) => backup.fileName !== EXPIRED)
          ? Option.some(true)
          : Option.none(),
      );

      expect(await fileInfo(join(backupDir, taken.fileName))).toEqual({
        size: taken.sizeBytes,
        mode: 0o600,
      });
      expect((await fileInfo(backupDir))?.mode).toBe(0o700);
      expect(await fileInfo(join(backupDir, EXPIRED))).toBeUndefined();
      expect(await fileInfo(join(backupDir, PARTIAL))).toBeUndefined();
    });

    it("refuses a restore to a member and to a request with no session", async () => {
      const [taken] = await listBackups(admin);
      const backupId = taken?.id ?? expect.unreachable();

      const refused = await restore(member, backupId);

      const anonymous = await fetch(`${server.baseUrl}/api/backups/restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ backupId }),
      });

      expect(refused.status).toBe(403);
      expect(Schema.decodeUnknownSync(Failure)(await refused.json()).code).toBe("forbidden");
      expect(anonymous.status).toBe(401);
    });

    it("restores the archive, ends every session, and signs the server in again", async () => {
      const [taken] = await listBackups(admin);
      const backupId = taken?.id ?? expect.unreachable();
      const late = await personIn(scope, "member", "late");

      const restored = await restore(admin, backupId);

      expect(restored.status, await restored.clone().text()).toBe(200);

      // Every session that existed before the import ends, the one of an account made after the
      // backup included. The core ends them 100 a call in scheduled calls, so a stack holding many
      // sessions reaches these two a little after the restore answers.
      await eventually("the admin's session to end", async () =>
        Exit.isFailure(await run(Effect.exit(admin.platform.core.auth.sessions.current())))
          ? Option.some(true)
          : Option.none(),
      );

      await eventually("the late member's session to end", async () =>
        Exit.isFailure(await run(Effect.exit(late.platform.core.auth.sessions.current())))
          ? Option.some(true)
          : Option.none(),
      );

      // The server's key is in the archive, so its next claim signs it in again and runs a job.

      const again = await personIn(scope, "admin", "after");
      const next = await backUp(again);

      expect(next.trigger).toBe("manual");
      expect(server.logged().join("\n")).not.toContain(Redacted.value(serviceKey));
      expect(server.logged().join("\n")).not.toContain(core?.adminKey ?? "-");
    });

    it("comes back from a restore with agents from the internet off and every key's switch off", async () => {
      const owner = await personIn(scope, "admin", "agents");
      const guest = server.baseUrl.replace("127.0.0.1", "localhost");
      const addressBefore = (await run(owner.platform.core.guests.status())).address;

      const allowAgents = (person: Person, internet: boolean) =>
        run(person.platform.core.server.agents.configure({ internet }));

      /** Waits until the guest door's `/mcp` answers `key` with `status`, as the server heard. */
      const guestAnswers = (key: string, status: number) =>
        eventually(`the guest door's /mcp to answer ${status}`, async () =>
          (await mcpStatus(guest, key)) === status ? Option.some(status) : Option.none(),
        );

      await setAddress(GUEST_URL);
      await allowAgents(owner, true);

      const { key, keyId } = await run(
        owner.platform.core.auth.apiKeys.create({
          name: `agent-${crypto.randomUUID().slice(0, 8)}`,
          scopes: ["admin"],
        }),
      );

      await run(owner.platform.core.auth.apiKeys.setInternet({ keyId, internet: true }));
      await guestAnswers(key, 200);

      const taken = await backUp(owner);
      const restored = await restore(owner, taken.id);

      expect(restored.status, await restored.clone().text()).toBe(200);

      const again = await signInAgain(scope, owner);

      expect(await run(again.platform.core.server.agents.status())).toEqual({
        internet: false,
        address: GUEST_URL,
      });
      expect(await switchShows(again, keyId)).toBe(false);
      await guestAnswers(key, 404);
      expect(await mcpStatus(server.baseUrl, key)).toBe(200);

      // On again, the restored key stays off at the guest door until its owner switches it again.
      await allowAgents(again, true);
      await guestAnswers(key, 401);
      expect(await switchShows(again, keyId)).toBe(false);
      expect(await mcpStatus(server.baseUrl, key)).toBe(200);

      await allowAgents(again, false);
      await setAddress(addressBefore);
      await run(again.platform.core.auth.apiKeys.revoke({ keyId }));
    });

    it("finishes a restore whose client left during the import", async () => {
      const owner = await personIn(scope, "admin", "leaver");
      const addressBefore = (await run(owner.platform.core.guests.status())).address;

      await setAddress(GUEST_URL);
      await run(owner.platform.core.server.agents.configure({ internet: true }));

      const taken = await backUp(owner);
      const lines = server.logged().length;
      const leaving = new AbortController();
      const answered = restore(owner, taken.id, leaving.signal);

      const hasLogged = (event: string) => async () =>
        server
          .logged()
          .slice(lines)
          .some((line) => line.includes(event))
          ? Option.some(true)
          : Option.none();

      await eventually("the import to start", hasLogged("Backups.restore_started"), 60_000, 10);
      leaving.abort();
      await expect(answered).rejects.toThrow("aborted");

      // The last step ends the sessions there were, and turns agents from the internet off.
      await eventually("the restore's last step", hasLogged("Backups.restored"), 120_000);
      await eventually("the session to end", async () =>
        Exit.isFailure(await run(Effect.exit(owner.platform.core.auth.sessions.current())))
          ? Option.some(true)
          : Option.none(),
      );

      const again = await signInAgain(scope, owner);

      expect((await run(again.platform.core.server.agents.status())).internet).toBe(false);

      // The step before it ends the backup's own job, which the archive holds as running.
      const { page } = await run(
        again.platform.core.jobs.list({ paginationOpts: { numItems: 200, cursor: null } }),
      );

      expect(page.map(({ message }) => message)).toContain("Restored from this backup");
      await setAddress(addressBefore);
    });

    it("gives a photo that was rescued since the backup 30 days more in the trash", async () => {
      const owner = await personIn(scope, "admin", "rescuer");
      const photoIds = await trashedPhoto(owner);
      const taken = await backUp(owner);

      await run(owner.platform.photos.assets.restore({ photoIds }));

      const restored = await restore(owner, taken.id);

      expect(restored.status, await restored.clone().text()).toBe(200);

      const back = await onShelf(await signInAgain(scope, owner), "trash");

      expect(back.map(({ id }) => id)).toEqual(photoIds);
      expect(back[0]?.goesAt).toBe(await goesAnew());
    });

    it("gives it to one that an import by hand brought back while the day's run was due", async () => {
      const owner = await personIn(scope, "admin", "importer");
      const photoIds = await trashedPhoto(owner);

      // The backup holds a photo whose 30 days are over, and a run that the next note begins.
      await passFortyDays(20_000);

      const taken = await backUp(owner);
      const backedUp = await trashClock();

      await run(owner.platform.photos.assets.restore({ photoIds }));

      // The note comes as Convex runs it, and the backup is older from then on.
      const { lived } = await eventually(
        "the hourly note",
        async () => {
          const now = await trashClock();

          return now.note === backedUp.note ? Option.none() : Option.some(now);
        },
        60_000,
      );

      expect(lived).toBeGreaterThan(backedUp.lived);

      await importArchive(join(backupDir, taken.fileName));

      const [back] = await onShelf(owner, "trash");

      expect(back?.id).toBe(photoIds[0]);
      expect(await trashClock()).toEqual(backedUp);
      expect(await notesDue()).toContain(lived);
      await expectRunEnded();

      await runHost("photos/trash:noteTime", { lived }, Schema.Null);

      const [anew] = await onShelf(owner, "trash");

      expect(anew?.id).toBe(photoIds[0]);
      expect(anew?.goesAt).toBe(await goesAnew());
      expect(anew?.goesAt).toBeGreaterThan(back?.goesAt ?? Infinity);
      expect((await trashClock()).lived).toBeGreaterThan(lived);
      await settleJobs();
    });

    it("deletes nothing of a backup that an import puts back only after the restore's last step", async () => {
      const owner = await personIn(scope, "admin", "hasty");
      const photoIds = await trashedPhoto(owner);

      // No note comes between the backup and the import.
      await passFortyDays(24 * HOUR_MS);

      const taken = await backUp(owner);
      const backedUp = await trashClock();

      await run(owner.platform.photos.assets.restore({ photoIds }));
      await settleJobs();
      await importArchive(join(backupDir, taken.fileName));
      expect(await trashClock()).toEqual(backedUp);
      await expectRunEnded();

      // The day's run is asked for, and finds that the note of the backup was cancelled.
      await runHost("photos/trash:sweep", {}, Schema.Null);

      const [anew] = await onShelf(owner, "trash");

      expect(anew?.id).toBe(photoIds[0]);
      expect(anew?.goesAt).toBe(await goesAnew());
      await settleJobs();
    });

    it("refuses a backup whose archive is gone", async () => {
      const someone = await personIn(scope, "admin", "remover");
      const [newest] = await listBackups(someone);
      const gone = newest ?? expect.unreachable();

      await removeDir(join(backupDir, gone.fileName));

      const refused = await restore(someone, gone.id);

      expect(refused.status).toBe(404);
    });
  },
);
