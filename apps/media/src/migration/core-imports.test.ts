import { UserId } from "@lar-media/contracts/ids";
import { failureLine } from "@lar-media/contracts/migration-plan";
import type { ImportSourceUser } from "@lar-media/contracts/models/migration";
import { assert, describe, it } from "@effect/vitest";

import { doneMessage, sourceJobFailure } from "./core-import-job.ts";
import { resolveImportUsers, suggestUser } from "./core-imports.ts";
import { SourceAuthFailed, SourceUnreachable } from "./source-plugin.ts";

const LUCIA = UserId.make("lucia");

const MATEO = UserId.make("mateo");

const TARGETS = [
  { userId: LUCIA, username: "lucia" },
  { userId: MATEO, username: "Mateo" },
];

const sourceUser = (
  sourceUserId: string,
  name: string,
  suggestion: ImportSourceUser["suggestion"],
): ImportSourceUser => ({
  sourceUserId,
  name,
  email: null,
  isAdmin: false,
  suggestion,
  history: "full",
});

describe("the importer's flow on the core", () => {
  it("suggests the core user with the same name, and invites anyone else", () => {
    assert.deepStrictEqual(suggestUser({ name: " Lucia " }, TARGETS), {
      kind: "user",
      userId: LUCIA,
      matchedBy: "name",
    });
    assert.deepStrictEqual(suggestUser({ name: "mateo" }, TARGETS), {
      kind: "user",
      userId: MATEO,
      matchedBy: "name",
    });
    assert.deepStrictEqual(suggestUser({ name: "Aiko" }, TARGETS), { kind: "invite" });
  });

  it("maps each source user to the user chosen, the one suggested, or no one", () => {
    const resolved = resolveImportUsers(
      [
        sourceUser("1", "lucia", { kind: "user", userId: LUCIA, matchedBy: "name" }),
        sourceUser("2", "mateo", { kind: "user", userId: MATEO, matchedBy: "name" }),
        sourceUser("3", "aiko", { kind: "invite" }),
        sourceUser("4", "sam", { kind: "invite" }),
      ],
      [
        { sourceUserId: "2", userId: null },
        { sourceUserId: "4", userId: LUCIA },
      ],
    );

    assert.deepStrictEqual(
      resolved.map((user) => [user.sourceUserId, user.action, user.person]),
      [
        ["1", "import", LUCIA],
        ["2", "skip", null],
        ["3", "invite", null],
        ["4", "import", LUCIA],
      ],
    );
  });

  it("fails a run whose key the source refuses with the token field's line, for good", () => {
    const refused = sourceJobFailure(new SourceAuthFailed({ source: "plex" }), "plex");

    assert.strictEqual(
      refused.message,
      failureLine({ status: "failed", reason: "auth_failed", message: "" }, "plex").message,
    );
    assert.strictEqual(refused.retry, false);

    const away = sourceJobFailure(
      new SourceUnreachable({ source: "jellyfin", operation: "users", detail: "refused" }),
      "jellyfin",
    );

    assert.strictEqual(away.message, "Nothing answered at this address.");
    assert.strictEqual(away.retry, true);
  });

  it("says what a finished run wrote", () => {
    assert.strictEqual(
      doneMessage({
        librariesAdded: 0,
        watched: 2,
        inProgress: 1,
        favorites: 1,
        collections: 1,
        overrides: 1,
        keptLocal: 0,
        unmatched: 3,
      }),
      "2 watched, 1 in progress, 1 favorites, 1 collections, 1 overrides, 0 kept newer progress, 3 unmatched",
    );
  });
});
