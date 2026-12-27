import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { folderChain, foldersOverlap, overlapIn, sourceIn } from "./folder-identity.ts";

const MOUNTS = [
  "62 1 259:3 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p1 rw",
  "70 62 0:40 / /mnt/nas rw - nfs nas:/export rw",
  "71 62 259:3 /srv/library/child /srv/alias rw - ext4 /dev/nvme0n1p1 rw",
  "72 62 259:3 /srv/with\\040space /srv/spaced rw - ext4 /dev/nvme0n1p1 rw",
  "73 70 0:41 / /mnt/nas/films rw - nfs nas:/films rw",
  "74 62 259:3 /first /srv/stacked rw - ext4 /dev/nvme0n1p1 rw",
  "75 62 259:3 /second /srv/stacked rw - ext4 /dev/nvme0n1p1 rw",
].join("\n");

/** The source of a folder `a` on a share mounted from `source`. */
const sourceFrom = (source: string, type = "nfs4") =>
  sourceIn(`70 62 0:40 / /mnt/nas rw shared:1 master:2 - ${type} ${source} rw`, "/mnt/nas/a");

describe("folder sources", () => {
  it("puts a bind mount of a folder's child inside that folder's source", () => {
    expect(sourceIn(MOUNTS, "/srv/library")).toEqual({ device: "259:3", path: "/srv/library" });
    expect(sourceIn(MOUNTS, "/srv/alias")).toEqual({
      device: "259:3",
      path: "/srv/library/child",
    });
    expect(sourceIn(MOUNTS, "/srv/alias/season 1")).toEqual({
      device: "259:3",
      path: "/srv/library/child/season 1",
    });
  });

  it("follows the innermost mount, the last one listed on a point, and escaped names", () => {
    expect(sourceIn(MOUNTS, "/mnt/nas/films/Sintel")).toEqual({
      device: "0:41",
      path: "/films/Sintel",
    });
    expect(sourceIn(MOUNTS, "/mnt/nas/shows")).toEqual({
      device: "0:40",
      path: "/export/shows",
    });
    expect(sourceIn(MOUNTS, "/srv/stacked/x")).toEqual({ device: "259:3", path: "/second/x" });
    expect(sourceIn(MOUNTS, "/srv/spaced")).toEqual({ device: "259:3", path: "/srv/with space" });
  });

  it("takes the path of an NFS mount from its source, whatever the host is called", () => {
    expect(
      ["nas:/pool", "nas:/pool/", "[fd00::1]:/pool", "nas:/", "nas:/my\\040pool", "nas:/a:/b"].map(
        (source) => sourceFrom(source)?.path,
      ),
    ).toEqual(["/pool/a", "/pool/a", "/pool/a", "/a", "/my pool/a", "/a:/b/a"]);
    expect(sourceIn("70 62 0:40 / /mnt/nas rw - nfs nas:/pool/ rw", "/mnt/nas")?.path).toBe(
      "/pool",
    );
    expect(sourceFrom("nameless")?.path).toBe("/a");
    expect(sourceFrom("nas:/pool", "fuse.other")?.path).toBe("/a");
  });

  it("sends no source for a path too deep to compare within the core's bounds", () => {
    const deep = `/${Array.from({ length: 65 }, (_, n) => `d${String(n)}`).join("/")}`;

    expect(sourceIn(MOUNTS, deep)).toBeNull();
    expect(sourceIn("", "/srv/library")).toBeNull();
  });
});

const namespacesWork = (() => {
  try {
    execFileSync("unshare", ["-rm", "true"], { stdio: "ignore" });

    return true;
  } catch {
    return false;
  }
})();

const moduleUrl = new URL("./folder-identity.ts", import.meta.url).href;

const PRINT = `
  import { folderChain, folderSource } from ${JSON.stringify(moduleUrl)};
  const [library, alias] = process.argv.slice(1);
  const [libraryChain, aliasChain] = [await folderChain(library), await folderChain(alias)];
  const [librarySource, aliasSource] = [await folderSource(library), await folderSource(alias)];
  console.log([libraryChain[0], aliasChain.join(","), librarySource.device, librarySource.path, aliasSource.device, aliasSource.path].join("\\n"));
`;

describe.skipIf(!namespacesWork)("a real bind mount in a user and mount namespace", () => {
  let base = "";

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "media-folder-identity-"));
    await mkdir(join(base, "library", "child"), { recursive: true });
    await mkdir(join(base, "alias"));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("finds a bound child inside its folder by source, where the identity chains never meet", () => {
    const library = join(base, "library");
    const alias = join(base, "alias");

    const printed = execFileSync(
      "unshare",
      [
        "-rm",
        "sh",
        "-c",
        'mount --bind "$1/child" "$2" && exec "$3" --input-type=module -e "$4" "$1" "$2"',
        "sh",
        library,
        alias,
        process.execPath,
        PRINT,
      ],
      { encoding: "utf8" },
    );

    const [libraryOwn = "", aliasChain = "", libraryDevice, libraryPath, aliasDevice, aliasPath] =
      printed.trimEnd().split("\n");

    // The identity chain of the bind mount never reaches the library folder.
    expect(aliasChain.split(",")).not.toContain(libraryOwn);
    // Its source does: the same device, and a path inside the library's.
    expect(aliasDevice).toBe(libraryDevice);
    expect(aliasPath).toBe(`${libraryPath ?? ""}/child`);
  });

  it("reads the same chain for a folder as before", async () => {
    expect((await folderChain(base)).length).toBeGreaterThan(1);
  });
});

/** Runs `mounts` of shell in `base`, and says whether each library then overlaps its photos folder. */
const overlapsAfter = (
  base: string,
  mounts: string,
  pairs: ReadonlyArray<readonly [library: string, photos: string]>,
): ReadonlyArray<boolean> => {
  const print = `
    import { foldersOverlap } from ${JSON.stringify(moduleUrl)};
    for (const [library, photos] of JSON.parse(process.argv[1])) console.log(await foldersOverlap(library, photos));
  `;

  const printed = execFileSync(
    "unshare",
    [
      "-rm",
      "sh",
      "-ec",
      `${mounts}\nexec "$1" --input-type=module -e "$2" "$3"`,
      "sh",
      process.execPath,
      print,
      JSON.stringify(pairs.map((pair) => pair.map((folder) => join(base, folder)))),
    ],
    { cwd: base, encoding: "utf8" },
  );

  return printed
    .trimEnd()
    .split("\n")
    .map((line) => line === "true");
};

describe.skipIf(!namespacesWork)("foldersOverlap across real mounts", () => {
  let base = "";

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "folder-mounts-"));
    await Promise.all(
      ["srv/library/photos", "srv/lar-photos/originals", "media", "data", "disk"].map((folder) =>
        mkdir(join(base, folder), { recursive: true }),
      ),
    );
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("finds a photos folder bound from inside the library, made or still to be made", () => {
    const mounts = "mount --bind srv media; mount --bind srv/lar-photos data";

    expect(
      overlapsAfter(base, mounts, [
        ["media", "data"],
        ["media", "data/new/photos"],
        ["media/lar-photos/originals", "data"],
      ]),
    ).toEqual([true, true, true]);
  });

  it("allows a library bound from beside the photos folder", () => {
    const mounts = "mount --bind srv/library media; mount --bind srv/lar-photos data";

    expect(
      overlapsAfter(base, mounts, [
        ["media", "data"],
        ["media/photos", "data"],
        ["media", "data/new/photos"],
      ]),
    ).toEqual([false, false, false]);
  });

  it("finds the disk of the photos folder, or a part of it, mounted inside the library", () => {
    const disk = "mount -t tmpfs tmpfs disk; mkdir disk/originals; mount --bind disk data";

    expect(
      overlapsAfter(base, `${disk}; mount --bind disk srv/lar-photos; mount --rbind srv media`, [
        ["media", "data"],
        ["media/library", "data"],
      ]),
    ).toEqual([true, false]);
    expect(
      overlapsAfter(base, `${disk}; mount --bind disk/originals srv/library/photos`, [
        ["srv", "data"],
      ]),
    ).toEqual([true]);
  });
});

const overlaps = (folders: ReadonlyArray<string>, other: string) =>
  Promise.all(folders.map((folder) => foldersOverlap(folder, other)));

describe("foldersOverlap", () => {
  it("finds a folder that is, holds, or lies in another, which may still be to be made", async () => {
    const root = await mkdtemp(join(tmpdir(), "folder-overlap-"));

    try {
      await mkdir(join(root, "data", "photos", "originals"), { recursive: true });
      await mkdir(join(root, "data", "photos 2"));
      await symlink(join(root, "data", "photos", "originals"), join(root, "link"));

      const photos = join(root, "data", "photos");
      const overlapping = [photos, root, join(root, "data"), join(photos, "originals")];

      expect(await overlaps([...overlapping, join(root, "link")], photos)).toEqual(
        Array.from({ length: 5 }, () => true),
      );
      expect(await overlaps([join(root, "data", "photos 2")], photos)).toEqual([false]);
      expect(
        await overlaps([root, join(root, "data"), photos], join(root, "data", "new", "photos")),
      ).toEqual([true, true, false]);
    } finally {
      await rm(root, { recursive: true });
    }
  });

  it("reads NFS mounts by what the server exports, as Linux gives them all one root", async () => {
    const root = await mkdtemp(join(tmpdir(), "folder-overlap-"));
    const at = (...parts: ReadonlyArray<string>) => join(root, ...parts);

    // What the server shows of one folder inside another is a link here.
    const overlapsAs = (exports: Readonly<Record<string, string>>, library: string) => {
      const mounts = Object.entries(exports).map(
        ([name, source]) => `70 62 0:40 / ${at(name)} rw shared:1 - nfs4 ${source} rw`,
      );

      return overlapIn(mounts.join("\n"), at(library), at("photos"));
    };

    try {
      await Promise.all(["pool", "photos", "films", "vault"].map((name) => mkdir(at(name))));
      await symlink(at("photos"), at("pool", "lar-photos"));
      await symlink(at("vault"), at("photos", "originals"));

      const photos = "nas:/pool/lar-photos";

      expect(await overlapsAs({ pool: "nas:/pool", photos }, "pool")).toBe(true);
      expect(await overlapsAs({ vault: "nas:/pool/lar-photos/originals", photos }, "vault")).toBe(
        true,
      );
      expect(await overlapsAs({ films: "nas:/pool/films", photos }, "films")).toBe(false);
      // A name inside the other's that does not lead to it proves nothing.
      expect(await overlapsAs({ films: "nas:/pool", photos }, "films")).toBe(false);
    } finally {
      await rm(root, { recursive: true });
    }
  });
});
