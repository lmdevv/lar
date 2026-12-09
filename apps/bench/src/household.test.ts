import { describe, expect, it } from "vitest";

import { planRestore } from "./household.ts";
import type { Household } from "./household.ts";

const movies = JSON.stringify({ type: "library", id: "movies" });

const KIDS = JSON.stringify({
  maxMovieAge: 7,
  hideUnrated: true,
  hideExplicitMusic: true,
  libraries: null,
});

const before: Household = {
  users: [
    {
      userId: "u-lucia",
      username: "lucia",
      displayName: null,
      role: "owner",
      restrictions: "null",
    },
    { userId: "u-sam", username: "sam", displayName: null, role: "member", restrictions: "null" },
    { userId: "u-kids", username: "kids", displayName: null, role: "member", restrictions: KIDS },
  ],
  groups: [{ groupId: "g-family", name: "Family", members: ["u-lucia"] }],
  libraries: [
    { libraryId: "movies", name: "Movies", folders: ["/media/library/Movies"] },
    { libraryId: "shows", name: "Shows", folders: ["/media/library/Shows"] },
  ],
  grants: [
    { libraryId: "movies", principal: { kind: "user", userId: "u-lucia" }, level: "manage" },
    { libraryId: "shows", principal: { kind: "household" }, level: "view" },
  ],
};

const changed = (change: Partial<Household>): Household => ({ ...before, ...change });

describe("planRestore", () => {
  it("does nothing when nothing changed", () => {
    expect(planRestore(before, before)).toEqual({ steps: [], lost: [] });
  });

  it("takes back a role a run gave", () => {
    const after = changed({
      users: before.users.map((user) =>
        user.username === "sam" ? { ...user, role: "admin" } : user,
      ),
    });

    expect(planRestore(before, after)).toEqual({
      steps: [
        {
          args: ["admin", "users", "set-role", "--user-id", "u-sam", "--role", "member"],
          endsSessions: true,
        },
      ],
      lost: [],
    });
  });

  it("cannot take back an owner's role, or a user a run added", () => {
    const after = changed({
      users: [
        ...before.users.map((user) =>
          user.username === "lucia" ? { ...user, role: "admin" } : user,
        ),
        {
          userId: "u-new",
          username: "newbie",
          displayName: null,
          role: "member",
          restrictions: "null",
        },
      ],
    });

    expect(planRestore(before, after).lost).toEqual([
      "lucia's role went from owner to admin",
      "a user newbie was added, and Lar has no command that removes one",
    ]);
  });

  it("puts back each member's limits: lifts new ones, sets changed and lifted ones again", () => {
    const after = changed({
      users: before.users.map((user) => {
        if (user.username === "sam") {
          return { ...user, restrictions: JSON.stringify({ libraries: ["shows", "music"] }) };
        }

        return user.username === "kids" ? { ...user, restrictions: "null" } : user;
      }),
    });

    expect(planRestore(before, after)).toEqual({
      steps: [
        { args: ["admin", "restrictions", "set", "--user-id", "u-sam", "--restrictions", "null"] },
        { args: ["admin", "restrictions", "set", "--user-id", "u-kids", "--restrictions", KIDS] },
      ],
      lost: [],
    });
  });

  it("removes a group a run made, with the grants it got, and undoes membership changes", () => {
    const after = changed({
      groups: [
        { groupId: "g-family", name: "Family", members: ["u-sam"] },
        { groupId: "g-new", name: "Movie night", members: ["u-sam"] },
      ],
      grants: [
        ...before.grants,
        { libraryId: "movies", principal: { kind: "group", groupId: "g-new" }, level: "view" },
      ],
    });

    expect(planRestore(before, after)).toEqual({
      steps: [
        { args: ["admin", "groups", "remove", "--group-id", "g-new"] },
        {
          args: ["admin", "groups", "add-member", "--group-id", "g-family", "--user-id", "u-lucia"],
        },
        {
          args: [
            "admin",
            "groups",
            "remove-member",
            "--group-id",
            "g-family",
            "--user-id",
            "u-sam",
          ],
        },
      ],
      lost: [],
    });
  });

  it("cannot bring back a group a run removed", () => {
    expect(planRestore(before, changed({ groups: [] })).lost).toEqual([
      "the group Family was removed",
    ]);
  });

  it("puts back a seeded library's folders and waits for its scan", () => {
    const after = changed({
      libraries: [
        {
          libraryId: "movies",
          name: "Movies",
          folders: ["/media/library/Movies", "/media/library/Blender"],
        },
        before.libraries[1] ?? { libraryId: "", name: "", folders: [] },
      ],
    });

    expect(planRestore(before, after)).toEqual({
      steps: [
        {
          args: [
            "admin",
            "libraries",
            "set-folders",
            "--library-id",
            "movies",
            "--folders",
            "/media/library/Movies",
          ],
          scans: "movies",
        },
      ],
      lost: [],
    });
  });

  it("removes a library a run made", () => {
    const after = changed({
      libraries: [...before.libraries, { libraryId: "new", name: "Blender", folders: ["/x"] }],
      grants: [
        ...before.grants,
        { libraryId: "new", principal: { kind: "user", userId: "u-lucia" }, level: "manage" },
      ],
    });

    expect(planRestore(before, after)).toEqual({
      steps: [{ args: ["auth", "libraries", "remove", "--library-id", "new"] }],
      lost: [],
    });
  });

  it("removes a grant a run added and puts back one it changed or removed", () => {
    const after = changed({
      grants: [
        { libraryId: "movies", principal: { kind: "user", userId: "u-lucia" }, level: "view" },
        { libraryId: "movies", principal: { kind: "user", userId: "u-sam" }, level: "view" },
      ],
    });

    expect(planRestore(before, after).steps).toEqual([
      {
        args: [
          "auth",
          "grants",
          "remove",
          "--resource",
          movies,
          "--principal",
          JSON.stringify({ kind: "user", userId: "u-sam" }),
        ],
      },
      {
        args: [
          "auth",
          "grants",
          "set",
          "--resource",
          movies,
          "--principal",
          JSON.stringify({ kind: "user", userId: "u-lucia" }),
          "manage",
        ],
      },
      {
        args: [
          "auth",
          "grants",
          "set",
          "--resource",
          JSON.stringify({ type: "library", id: "shows" }),
          "--principal",
          JSON.stringify({ kind: "household" }),
          "view",
        ],
      },
    ]);
  });
});
