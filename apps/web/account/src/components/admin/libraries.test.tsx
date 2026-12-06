import { Brand } from "effect";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { foldersOf } from "./libraries";
import { LibraryView } from "./library";
import type { LibraryMode, LibraryState } from "./library";
import { SharingView } from "./sharing";
import { disabledButton, loaded, noop, textOf } from "./testing";
import type { Grant, Group, Library, LibraryDetail, LibraryId, User } from "./types";

const libraryId = Brand.nominal<LibraryId>();

const userId = Brand.nominal<User["userId"]>();

const groupId = Brand.nominal<Group["groupId"]>();

const jobId = Brand.nominal<NonNullable<LibraryDetail["scan"]>["jobId"]>();

const films: Library = {
  libraryId: libraryId("l1"),
  name: "Films",
  kind: "movies",
  level: "manage",
};

describe("foldersOf", () => {
  it("keeps one trimmed folder per non-blank line", () => {
    expect(foldersOf(" /srv/films \n\n/srv/more\n")).toEqual(["/srv/films", "/srv/more"]);
  });
});

const detail: LibraryDetail = {
  ...films,
  items: 12,
  folders: ["/srv/films"],
  scan: {
    jobId: jobId("j1"),
    status: "running",
    done: 3,
    total: 10,
    error: null,
    message: null,
    startedAt: 0,
    attempt: 1,
    canceling: false,
    finishedAt: null,
  },
};

const library = (
  state: LibraryState,
  mode: LibraryMode = { kind: "idle" },
  sharing: ReactNode = null,
) => (
  <LibraryView
    state={state}
    mode={mode}
    running={null}
    sharing={sharing}
    creditsLink={<a href="#credits">Correct artist credits</a>}
    back={<a href="#libraries">Libraries</a>}
    onMode={noop}
    onScan={noop}
    onRename={noop}
    onFolders={noop}
    onRemove={noop}
  />
);

describe("LibraryView", () => {
  it("shows a manager the scan, folders, sharing, and removal", () => {
    const text = textOf(
      library({ kind: "ready", library: detail }, { kind: "idle" }, <p>sharing part</p>),
    );

    expect(text).toContain("Films");
    expect(text).toContain("Movies · 12 items · Manages");
    expect(text).toContain("Scanning 3 of 10 files");
    expect(text).toContain("/srv/films Change folders");
    expect(text).toContain("sharing part");
    expect(text).toContain("Remove library");
    expect(disabledButton(library({ kind: "ready", library: detail }), "Scan now")).toBe(true);
  });

  it("shows a viewer only what the library holds", () => {
    const viewer: LibraryDetail = { ...detail, level: "view", folders: null, scan: null };

    const text = textOf(
      library({ kind: "ready", library: viewer }, { kind: "idle" }, <p>sharing part</p>),
    );

    expect(text).toContain("Never scanned");
    expect(text).not.toContain("Scan now");
    expect(text).not.toContain("Folders");
    expect(text).not.toContain("sharing part");
    expect(text).not.toContain("Remove library");
  });

  it("links a manager of a music library, and only them, to its artist credits", () => {
    const music: LibraryDetail = { ...detail, name: "Songs", kind: "music" };
    const entry = "Artist credits Keep together or split credits that name several artists";

    expect(textOf(library({ kind: "ready", library: music }))).toContain(
      `${entry}, such as “Mora & JHAYCO”. Correct artist credits`,
    );
    expect(textOf(library({ kind: "ready", library: { ...music, level: "edit" } }))).not.toContain(
      "Correct artist credits",
    );
    expect(textOf(library({ kind: "ready", library: { ...music, level: "view" } }))).not.toContain(
      "Correct artist credits",
    );
    expect(textOf(library({ kind: "ready", library: detail }))).not.toContain(
      "Correct artist credits",
    );
  });
});

const sam: User = { userId: userId("u1"), username: "sam", displayName: null, role: "member" };

const kim: User = { userId: userId("u2"), username: "kim", displayName: null, role: "admin" };

const kids: Group = { groupId: groupId("g1"), name: "Kids" };

const grants: ReadonlyArray<Grant> = [
  { principal: { kind: "user", userId: sam.userId, username: "sam" }, level: "manage" },
  { principal: { kind: "household" }, level: "view" },
];

const sharing = (who: "" | "household" | `user:${string}` | `group:${string}` = "") => (
  <SharingView
    grants={loaded(grants)}
    users={[sam, kim]}
    groups={[kids]}
    adding={{ who, level: "view" }}
    running={null}
    onAdding={noop}
    onShare={noop}
    onLevel={noop}
    onRemove={noop}
  />
);

describe("SharingView", () => {
  it("offers only who it is not shared with yet", () => {
    const text = textOf(sharing());

    expect(text).toContain("Choose who Kids (group) kim");
    expect(text).not.toContain("Choose who Everyone");
  });

  it("lets only a person manage", () => {
    expect(textOf(sharing("group:g1"))).not.toContain("Can view Can edit Manages Share");
    expect(textOf(sharing("user:u2"))).toContain("Can view Can edit Manages Share");
  });
});
