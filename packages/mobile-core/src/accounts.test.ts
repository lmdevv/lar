import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import {
  accessLabel,
  toggledGrant,
  accountUrlOf,
  canChangeRole,
  canMakeSignInFor,
  canManageLifecycle,
  expiryLine,
  inviteLink,
  isChangeable,
  libraryAccess,
  lifecycleCopy,
  matchesDeleteConfirmation,
  personSave,
} from "./accounts";
import type { GrantedLibrary, GroupId, HouseholdUser, LibraryGrant, UserId } from "./accounts";

const userId = Brand.nominal<UserId>();

const groupId = Brand.nominal<GroupId>();

const libraryId = Brand.nominal<GrantedLibrary>();

const family = groupId("g-family");

const NO_GROUPS: ReadonlySet<GroupId> = new Set();

const lucia: HouseholdUser = {
  userId: userId("u-lucia"),
  username: "lucia",
  displayName: null,
  role: "owner",
  status: "active",
  suspendedAt: null,
};

const aiko: HouseholdUser = {
  userId: userId("u-aiko"),
  username: "aiko",
  displayName: null,
  role: "member",
  status: "active",
  suspendedAt: null,
};

const mateo: HouseholdUser = {
  userId: userId("u-mateo"),
  username: "mateo",
  displayName: null,
  role: "admin",
  status: "active",
  suspendedAt: null,
};

const toUser = (person: HouseholdUser): LibraryGrant => ({
  principal: { kind: "user", userId: person.userId, username: person.username },
  level: "view",
});

describe("canChangeRole", () => {
  it("lets the owner change admins and members, peer admins only members, and never suspended, self, or owner", () => {
    const suspendedAiko: HouseholdUser = { ...aiko, status: "suspended", suspendedAt: 100 };

    expect(canChangeRole(aiko, mateo.userId, "admin")).toBe(true);
    expect(canChangeRole(mateo, lucia.userId, "owner")).toBe(true);
    expect(canChangeRole(mateo, aiko.userId, "admin")).toBe(false);
    expect(canChangeRole(mateo, mateo.userId, "owner")).toBe(false);
    expect(canChangeRole(lucia, mateo.userId, "admin")).toBe(false);
    expect(canChangeRole(suspendedAiko, lucia.userId, "owner")).toBe(false);
  });
});

describe("canMakeSignInFor", () => {
  it("lets an admin sign in active admins and members, never suspended, themselves, or the owner", () => {
    const suspendedAiko: HouseholdUser = { ...aiko, status: "suspended", suspendedAt: 100 };

    expect(canMakeSignInFor(aiko, mateo.userId)).toBe(true);
    expect(canMakeSignInFor(mateo, lucia.userId)).toBe(true);
    expect(canMakeSignInFor(mateo, mateo.userId)).toBe(false);
    expect(canMakeSignInFor(lucia, mateo.userId)).toBe(false);
    expect(canMakeSignInFor(suspendedAiko, mateo.userId)).toBe(false);
  });
});

describe("canManageLifecycle", () => {
  it("lets the owner manage admins and members, peer admins only members, and never self, owner, or guest", () => {
    const suspendedAiko: HouseholdUser = { ...aiko, status: "suspended", suspendedAt: 100 };
    const guest: HouseholdUser = { ...aiko, role: "guest" };

    expect(canManageLifecycle(aiko, mateo.userId, "admin")).toBe(true);
    expect(canManageLifecycle(suspendedAiko, mateo.userId, "admin")).toBe(true);
    expect(canManageLifecycle(mateo, lucia.userId, "owner")).toBe(true);
    expect(canManageLifecycle(mateo, aiko.userId, "admin")).toBe(false);
    expect(canManageLifecycle(mateo, mateo.userId, "owner")).toBe(false);
    expect(canManageLifecycle(lucia, mateo.userId, "admin")).toBe(false);
    expect(canManageLifecycle(guest, lucia.userId, "owner")).toBe(false);
  });
});

describe("matchesDeleteConfirmation", () => {
  it("requires an exact case-sensitive username match with no whitespace tolerance", () => {
    expect(matchesDeleteConfirmation("aiko", "aiko")).toBe(true);
    expect(matchesDeleteConfirmation("  aiko  ", "aiko")).toBe(false);
    expect(matchesDeleteConfirmation("AIKO", "aiko")).toBe(false);
    expect(matchesDeleteConfirmation("", "aiko")).toBe(false);
  });
});

describe("lifecycleCopy", () => {
  it("returns distinct titles, copy, and destructive flags for each lifecycle step", () => {
    expect(lifecycleCopy("suspend", "aiko")).toMatchObject({
      title: "Suspend aiko?",
      action: "Suspend",
      destructive: true,
    });
    expect(lifecycleCopy("reactivate", "aiko")).toMatchObject({
      title: "Reactivate aiko?",
      action: "Reactivate",
      destructive: false,
    });
    expect(lifecycleCopy("delete", "aiko")).toMatchObject({
      title: "Delete aiko permanently?",
      action: "Delete permanently",
      destructive: true,
    });
  });
});

describe("invite links", () => {
  it("puts the code after # on the account client at the server's base", () => {
    const base = accountUrlOf("https://cinema.home/movies/");

    expect(base).toBe("https://cinema.home");
    expect(inviteLink(base, "mi_1.secret")).toBe("https://cinema.home/invite#mi_1.secret");
    expect(inviteLink("http://127.0.0.1:4300/", "mi_2")).toBe("http://127.0.0.1:4300/invite#mi_2");
  });

  it("says how long an invite works", () => {
    expect(expiryLine(7)).toBe("Expires in 7 days");
    expect(expiryLine(1)).toBe("Expires in 1 day");
  });
});

describe("libraryAccess", () => {
  it("follows grants whatever the role, since a library is private until shared", () => {
    expect(libraryAccess(mateo.userId, [], NO_GROUPS)).toStrictEqual({
      direct: "none",
      inherited: null,
    });
    expect(libraryAccess(mateo.userId, [toUser(mateo)], NO_GROUPS).direct).toBe("view");
  });

  it("keeps the maker's grant to manage out of reach of a person's page", () => {
    const access = libraryAccess(
      lucia.userId,
      [
        { principal: { kind: "user", userId: lucia.userId, username: "lucia" }, level: "manage" },
        { principal: { kind: "household" }, level: "view" },
      ],
      NO_GROUPS,
    );

    expect(access.direct).toBe("manages");
    expect(isChangeable(access.direct)).toBe(false);
    expect(accessLabel(access.direct, access.inherited)).toBe("Manages");
  });

  it("shows access through a group the person is in, as the core's levelOn counts it", () => {
    const grants: ReadonlyArray<LibraryGrant> = [
      { principal: { kind: "group", groupId: family, name: "Family" }, level: "view" },
    ];

    const member = libraryAccess(aiko.userId, grants, new Set([family]));

    expect(member).toStrictEqual({
      direct: "none",
      inherited: { level: "view", through: "Family" },
    });
    expect(accessLabel(member.direct, member.inherited)).toBe("View, through Family");

    const outsider = libraryAccess(aiko.userId, grants, NO_GROUPS);

    expect(accessLabel(outsider.direct, outsider.inherited)).toBe("Not Allowed");
  });

  it("keeps a person's own grant editable beside what they inherit, the strongest first", () => {
    const access = libraryAccess(
      aiko.userId,
      [
        toUser(aiko),
        { principal: { kind: "household" }, level: "view" },
        { principal: { kind: "group", groupId: family, name: "Family" }, level: "edit" },
      ],
      new Set([family]),
    );

    expect(access).toStrictEqual({
      direct: "view",
      inherited: { level: "edit", through: "Family" },
    });
    expect(isChangeable(access.direct)).toBe(true);
    expect(accessLabel("view", access.inherited)).toBe("Allowed");
    expect(accessLabel("edit", access.inherited)).toBe("Allowed");
    // Taking her own grant away leaves what the group gives her, never Not Allowed.
    expect(accessLabel("none", access.inherited)).toBe("Edit, through Family");
    expect(accessLabel("none", { level: "view", through: "Everyone" })).toBe(
      "View, through Everyone",
    );
  });
});

describe("personSave", () => {
  const movies = libraryId("lib-movies");

  const shows = libraryId("lib-shows");

  it("saves only library access when another admin promotes the person meanwhile", () => {
    // Aiko's page opens with her a member; the admin gives her Movies. Meanwhile another admin
    // makes her an admin. The save gives Movies and never sends her role back to member.
    const save = personSave(null, "admin", [
      { libraryId: movies, name: "Movies", edit: { from: "none", to: "view" }, live: "none" },
    ]);

    expect(save).toStrictEqual({ role: null, give: [movies], takeAway: [], overtaken: [] });
  });

  it("never grants admin back after a demotion made meanwhile", () => {
    const save = personSave(null, "member", [
      { libraryId: shows, name: "Shows", edit: { from: "view", to: "none" }, live: "view" },
    ]);

    expect(save.role).toBeNull();
    expect(save.takeAway).toStrictEqual([shows]);
  });

  it("names a role the person changed that another admin changed too, before saving over it", () => {
    const save = personSave({ from: "member", to: "admin" }, "admin", []);

    expect(save.role).toBe("admin");
    expect(save.overtaken).toStrictEqual(["Role"]);
  });

  it("names a library whose grant changed meanwhile, and leaves alone one put back", () => {
    const save = personSave(null, "member", [
      { libraryId: movies, name: "Movies", edit: { from: "none", to: "view" }, live: "view" },
      { libraryId: shows, name: "Shows", edit: { from: "none", to: "none" }, live: "view" },
    ]);

    expect(save.give).toStrictEqual([movies]);
    expect(save.takeAway).toStrictEqual([]);
    expect(save.overtaken).toStrictEqual(["Movies"]);
  });

  it("asks before taking away a grant another admin raised to edit meanwhile", () => {
    // Aiko's page opens with her own view grant on Movies, and the admin turns it off. Meanwhile
    // another admin raises it to edit. Read from the grants as the page reads them, the change
    // shows, so the save asks before taking the raised grant away.
    const opened = libraryAccess(aiko.userId, [toUser(aiko)], NO_GROUPS).direct;

    const raised = libraryAccess(
      aiko.userId,
      [{ ...toUser(aiko), level: "edit" }],
      NO_GROUPS,
    ).direct;

    if (!isChangeable(opened)) throw new Error("a view grant is changeable");

    const save = personSave(null, "member", [
      {
        libraryId: movies,
        name: "Movies",
        edit: { from: opened, to: "none" },
        live: raised,
      },
    ]);

    expect(save).toStrictEqual({
      role: null,
      give: [],
      takeAway: [movies],
      overtaken: ["Movies"],
    });
  });

  it("puts a grant back as it was, so tapping twice never lowers edit to view", () => {
    expect(toggledGrant("edit", "edit")).toBe("none");
    expect(toggledGrant("none", "edit")).toBe("edit");
    expect(toggledGrant("none", "none")).toBe("view");

    const save = personSave(null, "member", [
      {
        libraryId: movies,
        name: "Movies",
        edit: { from: "edit", to: toggledGrant("none", "edit") },
        live: "edit",
      },
    ]);

    expect(save).toStrictEqual({ role: null, give: [], takeAway: [], overtaken: [] });
  });

  // Documents the rule; it held before the round-2 fix too.
  it("leaves alone a library that now holds a grant to manage, or is not loaded", () => {
    const save = personSave(null, "member", [
      { libraryId: movies, name: "Movies", edit: { from: "none", to: "view" }, live: "manages" },
      { libraryId: shows, name: "Shows", edit: { from: "none", to: "view" }, live: null },
    ]);

    expect(save).toStrictEqual({ role: null, give: [], takeAway: [], overtaken: [] });
  });
});
