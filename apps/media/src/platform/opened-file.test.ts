import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** Mounts a disk of its own at `disk`, whose folder `any` ignores case. */
const MOUNT = "mount -t tmpfs -o casefold tmpfs disk && mkdir disk/any && chattr +F disk/any";

const inNamespace = (cwd: string, script: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("unshare", ["-rm", "sh", "-ec", `mkdir -p disk; ${script}`, "sh", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

/** Whether this system has disks that ignore case (Linux 6.13), and lets a test mount one. */
const ignoresCase = (() => {
  try {
    inNamespace(tmpdir(), `cd "$(mktemp -d)"; mkdir disk; ${MOUNT}`);

    return true;
  } catch {
    return false;
  }
})();

const moduleUrl = new URL("./opened-file.ts", import.meta.url).href;

/** Opens the file `argv[1]` and prints whether it is in each folder that follows. */
const PRINT = `
  import { openFile } from ${JSON.stringify(moduleUrl)};
  const [path, ...folders] = process.argv.slice(1);
  const file = await openFile(path);
  console.log(JSON.stringify(await Promise.all(folders.map((folder) => file.isIn(folder)))));
  await file.close();
`;

describe.skipIf(!ignoresCase)("an open file on a disk that ignores case", () => {
  let base = "";

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "opened-file-"));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("finds a file in its folder, in whichever case either is typed", () => {
    const at = (...parts: ReadonlyArray<string>) => join(base, "disk", "any", ...parts);

    const printed = inNamespace(
      base,
      `${MOUNT} && mkdir disk/any/photos disk/any/films && touch disk/any/photos/a.jpg; exec "$@"`,
      process.execPath,
      "--input-type=module",
      "-e",
      PRINT,
      at("PHOTOS", "A.jpg"),
      ...["photos", "Photos", ".", "films"].map((folder) => at(folder)),
    );

    expect(JSON.parse(printed)).toEqual([true, true, true, false]);
  });
});
