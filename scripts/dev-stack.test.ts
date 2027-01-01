import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("dev-stack.sh", import.meta.url));

/**
 * Keeps containers and volumes as files. `run` creates both and then fails, so `up` stops before it
 * needs a real backend. A `volume-busy` file makes Docker refuse to remove volumes.
 */
const fakeDocker = `#!/usr/bin/env bash
cd "$FAKE_DOCKER"
case "$1 $2" in
  "run -d") touch "containers/$4" "volumes/$4-data"; exit 1 ;;
  "rm -f") shift 2; cd containers && rm -f "$@" ;;
  "image inspect") ;;
  "volume rm") [[ ! -e volume-busy ]] && rm -f "volumes/$4" ;;
  *) exit 1 ;;
esac
`;

let temp: string;

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "lar-dev-stack-test-"));

  for (const dir of ["bin", "docker/containers", "docker/volumes"]) {
    mkdirSync(join(temp, dir), { recursive: true });
  }

  writeFileSync(join(temp, "bin/docker"), fakeDocker);
  chmodSync(join(temp, "bin/docker"), 0o755);
});

afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

const addWorktree = (name: string): string => {
  const root = join(temp, name);
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "deploy"));
  copyFileSync(script, join(root, "scripts/dev-stack.sh"));
  writeFileSync(join(root, "deploy/convex-backend.image"), "image\n");

  return root;
};

const devStack = (root: string, args: ReadonlyArray<string>, stack = "") =>
  spawnSync(join(root, "scripts/dev-stack.sh"), args, {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: `${join(temp, "bin")}:${process.env["PATH"] ?? ""}`,
      FAKE_DOCKER: join(temp, "docker"),
      HOME: temp,
      LAR_STACK: stack,
      TMPDIR: temp,
      XDG_STATE_HOME: join(temp, "state"),
    },
  });

const volumes = (): ReadonlyArray<string> => readdirSync(join(temp, "docker/volumes"));

const containers = (): ReadonlyArray<string> => readdirSync(join(temp, "docker/containers"));

describe("dev-stack.sh prune", { timeout: 20_000 }, () => {
  it("destroys the stack of a deleted worktree and keeps the others", () => {
    const kept = addWorktree("kept");
    const deleted = addWorktree("deleted");
    devStack(kept, ["up"]);
    devStack(deleted, ["up"]);
    rmSync(deleted, { recursive: true });

    expect(devStack(kept, ["prune", "--dry-run"]).stdout).toBe("would remove deleted\n");
    expect(volumes()).toHaveLength(2);

    expect(devStack(kept, ["prune"]).status).toBe(0);
    expect(containers()).toEqual(["media-platform-convex-kept"]);
    expect(volumes()).toEqual(["media-platform-convex-kept-data"]);
    expect(existsSync(join(temp, "state/media-dev/deleted"))).toBe(false);
  });

  it("keeps a stopped stack with a custom name while its worktree exists", () => {
    const owner = addWorktree("owner");
    const other = addWorktree("other");
    devStack(owner, ["up"], "custom");
    devStack(owner, ["down"], "custom");

    expect(devStack(other, ["prune"]).status).toBe(0);
    expect(volumes()).toEqual(["media-platform-convex-custom-data"]);

    rmSync(owner, { recursive: true });
    expect(devStack(other, ["prune"]).status).toBe(0);
    expect(volumes()).toEqual([]);
  });

  it("keeps a shared stack until every worktree that started it is deleted", () => {
    const first = addWorktree("first");
    const second = addWorktree("second");
    const other = addWorktree("other");
    devStack(first, ["up"], "shared");
    devStack(second, ["up"], "shared");

    rmSync(second, { recursive: true });
    devStack(other, ["prune"]);
    expect(volumes()).toEqual(["media-platform-convex-shared-data"]);

    rmSync(first, { recursive: true });
    devStack(other, ["prune"]);
    expect(volumes()).toEqual([]);
  });

  it("keeps a stack with no recorded worktree", () => {
    const root = addWorktree("root");
    writeFileSync(join(temp, "docker/volumes/media-platform-convex-unknown-data"), "");
    mkdirSync(join(temp, "state/media-dev/unknown"), { recursive: true });

    expect(devStack(root, ["prune"]).status).toBe(0);
    expect(volumes()).toEqual(["media-platform-convex-unknown-data"]);
  });

  it("records worktrees with one folder name and broken repositories separately", () => {
    const root = addWorktree("root");
    const [first, second] = [addWorktree("first/media"), addWorktree("second/media")];

    for (const worktree of [first, second]) {
      writeFileSync(join(worktree, ".git"), "gitdir: /nonexistent\n");
      devStack(worktree, ["up"]);
    }

    rmSync(second, { recursive: true });
    devStack(root, ["prune"]);
    expect(volumes()).toEqual(["media-platform-convex-media-data"]);
  });

  it("creates no stack when it cannot record the worktree", () => {
    writeFileSync(join(temp, "bin/git"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(temp, "bin/git"), 0o755);

    expect(devStack(addWorktree("root"), ["up"]).status).not.toBe(0);
    expect(volumes()).toEqual([]);
  });

  it("keeps a stack whose worktree path contains a newline", () => {
    const root = addWorktree("root");
    devStack(addWorktree("parent\n/child"), ["up"], "newline");

    expect(devStack(root, ["prune"]).status).toBe(0);
    expect(volumes()).toEqual(["media-platform-convex-newline-data"]);
  });

  it("keeps a stack started through a symbolic link that is gone", () => {
    const root = addWorktree("root");
    const link = join(temp, "link");
    symlinkSync(addWorktree("target"), link);
    devStack(link, ["up"], "linked");
    rmSync(link);

    expect(devStack(root, ["prune"]).status).toBe(0);
    expect(volumes()).toEqual(["media-platform-convex-linked-data"]);
  });

  it.each(["moved", "moved/worktree"])(
    "keeps the stack of %s when a broken link replaces its top folder",
    (name) => {
      const root = addWorktree("root");
      devStack(addWorktree(name), ["up"], "moved");
      rmSync(join(temp, "moved"), { recursive: true });
      symlinkSync(join(temp, "unmounted"), join(temp, "moved"));

      expect(devStack(root, ["prune"]).status).toBe(0);
      expect(volumes()).toEqual(["media-platform-convex-moved-data"]);
    },
  );

  // Root can read and search everything, so nothing is hidden from it.
  it.skipIf(process.getuid?.() === 0)("keeps a stack whose owner it cannot check", () => {
    const root = addWorktree("root");
    const hidden = join(temp, "hidden");
    const records = join(temp, "state/media-dev/unreadable/worktrees");
    devStack(addWorktree("hidden/worktree"), ["up"], "unsearchable");
    devStack(addWorktree("deleted"), ["up"], "unreadable");
    rmSync(join(temp, "deleted"), { recursive: true });
    chmodSync(hidden, 0o000);
    chmodSync(records, 0o000);

    const kept = devStack(root, ["prune"]).status;
    const volumesKept = volumes();
    chmodSync(hidden, 0o755);
    chmodSync(records, 0o755);

    expect(kept).toBe(0);
    expect(volumesKept).toHaveLength(2);
  });

  it("fails when Docker keeps the volume, and a later run finishes the removal", () => {
    const root = addWorktree("root");
    const deleted = addWorktree("deleted");
    devStack(deleted, ["up"]);
    rmSync(deleted, { recursive: true });

    writeFileSync(join(temp, "docker/volume-busy"), "");
    expect(devStack(root, ["prune"]).status).toBe(1);
    expect(volumes()).toEqual(["media-platform-convex-deleted-data"]);

    rmSync(join(temp, "docker/volume-busy"));
    expect(devStack(root, ["prune"]).status).toBe(0);
    expect(volumes()).toEqual([]);
  });

  it("keeps every stack when no stack name is left to remove", () => {
    devStack(addWorktree("live"), ["up"]);

    expect(devStack(addWorktree("root"), ["destroy"], "--").status).not.toBe(0);
    expect(existsSync(join(temp, "state/media-dev/live/worktrees"))).toBe(true);
  });

  it.each([[["--force"]], [["--dry-run", "--force"]], [["", "--dry-run"]], [[""]]])(
    "rejects the arguments %j and removes nothing",
    (args) => {
      const root = addWorktree("root");
      const deleted = addWorktree("deleted");
      devStack(deleted, ["up"]);
      rmSync(deleted, { recursive: true });

      expect(devStack(root, ["prune", ...args]).status).toBe(2);
      expect(volumes()).toEqual(["media-platform-convex-deleted-data"]);
    },
  );
});
