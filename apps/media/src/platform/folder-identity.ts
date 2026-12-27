/**
 * Folder identities for claiming library folders (ADR 0024): `<device>:<inode>` of a folder's real
 * path and of every folder above it. A link, a bind mount, or a case-insensitive or normalizing
 * mount shows one folder under another path, never under another identity. A bind mount of a
 * folder's child, though, shows the child under a parent that is not the folder, so each folder
 * also has a source: the device it is on and its path within that device's file system, read from
 * the mount table, under which a child bound elsewhere still lies inside its folder. The boot's id
 * travels with the identities, for diagnostics. This Effect-free leaf may reject; its Effect
 * callers translate that into typed errors.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, posix } from "node:path";

const BOOT_ID = "/proc/sys/kernel/random/boot_id";

const foldersUp = (path: string): ReadonlyArray<string> => {
  const parent = dirname(path);

  return parent === path ? [path] : [path, ...foldersUp(parent)];
};

/** The identity of `folder`'s real path and of each folder above it up to `/`, the folder first. */
export const folderChain = async (folder: string): Promise<ReadonlyArray<string>> => {
  const real = await realpath(folder);
  const stats = await Promise.all(foldersUp(real).map((path) => stat(path, { bigint: true })));

  return stats.map((info) => `${info.dev.toString()}:${info.ino.toString()}`);
};

/** This boot's id, or null where the system has none to read. */
export const bootId = async (): Promise<string | null> => {
  const text = await readFile(BOOT_ID, "utf8").catch(() => null);
  const trimmed = text?.trim() ?? "";

  return trimmed === "" ? null : trimmed;
};

const MOUNT_INFO = "/proc/self/mountinfo";

/** The most characters and segments a source path may have; longer ones are sent as no source. */
const SOURCE_CHARS_MAX = 4096;

const SOURCE_SEGMENTS_MAX = 64;

/** A folder's device and its path within that device's file system. */
export interface FolderSource {
  /** `<major>:<minor>`, as the mount table names the device. */
  readonly device: string;
  /** Absolute, "/" for the file system's root. */
  readonly path: string;
}

interface Mount {
  readonly device: string;
  readonly root: string;
  readonly point: string;
}

/** The mount table escapes space, tab, newline, and backslash as three octal digits. */
const unescape = (field: string): string =>
  field.replaceAll(/\\([0-7]{3})/gu, (_, octal: string) =>
    String.fromCodePoint(Number.parseInt(octal, 8)),
  );

/**
 * The folder an NFS mount shows, by the server's path in its source, such as `nas:/pool/films` or
 * `[fd00::1]:/pool/films`. Linux lists `/` as the root of every one of them.
 */
const exported = (source: string): string | undefined => /^.*?:(\/.*)$/su.exec(source)?.[1];

const parseMounts = (text: string): ReadonlyArray<Mount> =>
  text.split("\n").flatMap((line) => {
    const fields = line.split(" ");
    const [, , device, listed, point] = fields;

    // The type and the source follow the dash that ends a list of any length.
    const [type = "", source = ""] = fields.slice(fields.indexOf("-", 6) + 1);
    const root = /^nfs4?$/u.test(type) ? (exported(source) ?? listed) : listed;

    return device === undefined || root === undefined || point === undefined
      ? []
      : [{ device, root: unescape(root), point: unescape(point) }];
  });

const within = (point: string, path: string): boolean =>
  point === "/" || path === point || path.startsWith(`${point}/`);

/**
 * The source of the folder at `real`, a real path: the innermost mount holding it, the last listed
 * when mounts stack on one point, and the folder's path below that mount's root.
 */
const sourceOf = (mounts: ReadonlyArray<Mount>, real: string): FolderSource | null => {
  const holding = mounts.reduce<Mount | null>(
    (best, mount) =>
      within(mount.point, real) && (best === null || mount.point.length >= best.point.length)
        ? mount
        : best,
    null,
  );

  if (holding === null) return null;

  const below = posix.relative(holding.point, real);

  const segments = posix
    .join(holding.root, below)
    .split("/")
    .filter((segment) => segment.length > 0);

  const path = `/${segments.join("/")}`;

  return path.length > SOURCE_CHARS_MAX || segments.length > SOURCE_SEGMENTS_MAX
    ? null
    : { device: holding.device, path };
};

/** The source of the real path `real` under the mount table `mountInfo`, in its text form. */
export const sourceIn = (mountInfo: string, real: string): FolderSource | null =>
  sourceOf(parseMounts(mountInfo), real);

/** The mount table in its text form, or null where the system has none to read. */
const readMounts = (): Promise<string | null> => readFile(MOUNT_INFO, "utf8").catch(() => null);

/** The source of `folder`, or null where the system has no mount table to read. */
export const folderSource = async (folder: string): Promise<FolderSource | null> => {
  const text = await readMounts();

  return text === null ? null : sourceIn(text, await realpath(folder));
};

/** A folder by everything that tells it from another. */
interface Place {
  readonly real: string;
  readonly chain: ReadonlyArray<string>;
  readonly source: FolderSource | null;
}

const placeOf = async (mounts: ReadonlyArray<Mount>, folder: string): Promise<Place> => {
  const real = await realpath(folder);

  return { real, chain: await folderChain(real), source: sourceOf(mounts, real) };
};

/** The place of a folder or, while it is not there, of the closest folder above it that is. */
const placeNear = async (
  mounts: ReadonlyArray<Mount>,
  folder: string,
): Promise<{ readonly place: Place; readonly there: boolean }> => {
  try {
    return { place: await placeOf(mounts, folder), there: true };
  } catch (cause) {
    const parent = dirname(folder);

    if (parent === folder) throw cause;

    return { place: (await placeNear(mounts, parent)).place, there: false };
  }
};

/**
 * Whether `inner` is `outer` or lies in it. A bind mount of a folder's child has parents of its own,
 * so where the sources say that `outer` holds it, the path it would have there is looked at. The
 * sources alone prove nothing: another mount may hide it there, and an NFS server may name one
 * folder in two ways.
 */
const liesIn = async (inner: Place, outer: Place): Promise<boolean> => {
  const [self] = outer.chain;

  if (self !== undefined && inner.chain.includes(self)) return true;

  if (
    inner.source === null ||
    outer.source === null ||
    inner.source.device !== outer.source.device ||
    !within(outer.source.path, inner.source.path)
  ) {
    return false;
  }

  const shown = posix.join(outer.real, posix.relative(outer.source.path, inner.source.path));
  const [found] = await folderChain(shown).catch((): ReadonlyArray<string> => []);

  return found !== undefined && found === inner.chain[0];
};

/** `foldersOverlap` under the mount table `mountInfo`, in its text form. */
export const overlapIn = async (
  mountInfo: string,
  folder: string,
  other: string,
): Promise<boolean> => {
  const mounts = parseMounts(mountInfo);

  const [place, near] = await Promise.all([placeOf(mounts, folder), placeNear(mounts, other)]);

  // What is mounted inside the folder is reached through it too, such as the disk `other` is on.
  const points = mounts.flatMap(({ device, point }) =>
    device === near.place.source?.device && within(place.real, point) ? [point] : [],
  );

  const inside = await Promise.all(
    [...new Set(points)].map((point) => placeOf(mounts, point).catch(() => null)),
  );

  const overlaps = await Promise.all(
    [place, ...inside.filter((one) => one !== null)].map(
      async (one) =>
        (await liesIn(near.place, one)) || (near.there && (await liesIn(one, near.place))),
    ),
  );

  return overlaps.includes(true);
};

/**
 * Whether `folder` is `other`, lies in it, or leads to it or into it, whichever links and mounts lead
 * to them. `other` may be a folder that is still to be made.
 */
export const foldersOverlap = async (folder: string, other: string): Promise<boolean> =>
  overlapIn((await readMounts()) ?? "", folder, other);
