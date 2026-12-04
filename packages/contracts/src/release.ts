import { Order, Schema } from "effect";

/**
 * A Lar release: a semantic version without build metadata, such as `0.9.0` or `0.10.0-rc.1`.
 * Every workspace package and both iOS apps carry it, and `scripts/check-version.sh` keeps them
 * equal and refuses any version this does not read.
 */
export const Release = Schema.String.check(
  Schema.isPattern(
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*)?$/u,
  ),
).pipe(Schema.brand("Release"));

/** A Lar release, such as `0.9.0` or `0.10.0-rc.1`. */
export type Release = typeof Release.Type;

/** A release split into its three numbers and its pre-release identifiers, none for a release. */
interface Parts {
  readonly numbers: ReadonlyArray<string>;
  readonly prerelease: ReadonlyArray<string>;
}

const partsOf = (release: Release): Parts => {
  const dash = release.indexOf("-");

  return dash === -1
    ? { numbers: release.split("."), prerelease: [] }
    : {
        numbers: release.slice(0, dash).split("."),
        prerelease: release.slice(dash + 1).split("."),
      };
};

const isNumeral = (identifier: string): boolean => /^\d+$/u.test(identifier);

/** Numerals without leading zeros, of any length: the longer one is the greater. */
const NumeralOrder: Order.Order<string> = Order.combine(
  Order.mapInput(Order.Number, (numeral: string) => numeral.length),
  Order.String,
);

/** Semver's order of pre-release identifiers: numerals by value, below any text, text by ASCII. */
const IdentifierOrder: Order.Order<string> = Order.make((self, that) => {
  if (isNumeral(self) && isNumeral(that)) return NumeralOrder(self, that);

  if (isNumeral(self) || isNumeral(that)) return isNumeral(self) ? -1 : 1;

  return Order.String(self, that);
});

/**
 * Orders releases the way semver orders versions: by major, minor, and patch as numbers
 * (`0.10.0` follows `0.9.0`), then a pre-release before its release (`0.10.0-rc.1` before
 * `0.10.0`), then pre-releases identifier by identifier (`rc.2` before `rc.10`, `rc` before `rc.1`).
 */
export const ReleaseOrder: Order.Order<Release> = Order.mapInput(
  Order.combineAll([
    Order.mapInput(Order.Array(NumeralOrder), ({ numbers }: Parts) => numbers),
    Order.mapInput(Order.Boolean, ({ prerelease }: Parts) => prerelease.length === 0),
    Order.mapInput(Order.Array(IdentifierOrder), ({ prerelease }: Parts) => prerelease),
  ]),
  partsOf,
);

/** Which side a person updates so an app and its server run compatible releases. */
export type Update = "none" | "app" | "server";

/** A release's major and minor numbers, such as `0.11` for `0.11.4` and `0.11.0-rc.1`. */
export const minorOf = (release: Release): string => partsOf(release).numbers.slice(0, 2).join(".");

/** The side running the older release, or `none` when they match. */
const olderSide = (app: Release, server: Release): Update => {
  const order = ReleaseOrder(server, app);

  if (order === 0) return "none";

  return order > 0 ? "app" : "server";
};

/**
 * Which side to update: releases with the same major and minor numbers work together, and
 * otherwise the side on the older release updates, such as the app at `0.11.9` against a server
 * at `0.12.0`.
 */
export const updateFor = (app: Release, server: Release): Update =>
  minorOf(app) === minorOf(server) ? "none" : olderSide(app, server);

/**
 * Which side to update after an answer the app couldn't read, which shows the two disagree even
 * within one minor release: the side on the older release, and `none` while they match, which
 * means a bug.
 */
export const updateAfterUnreadable = (app: Release, server: Release): Update =>
  olderSide(app, server);

/**
 * How Lar was installed, from `LAR_INSTALL`: the image sets `docker`, the NixOS module `nixos`,
 * and an install that sets neither is `other`.
 */
export const Install = Schema.Literals(["docker", "nixos", "other"]);

/** How Lar was installed. */
export type Install = typeof Install.Type;

/** The setting that pins each kind of install to a release; none for `other`. */
const PINS = {
  docker: (release: string) => `LAR_IMAGE=ghcr.io/lmdevv/lar:${release}`,
  nixos: (release: string) => `github:lmdevv/lar/v${release}`,
  other: null,
} as const satisfies { readonly [Kind in Install]: ((release: string) => string) | null };

/** A newer release as the owner screens offer it. */
export interface ReleaseNotice {
  readonly release: string;
  /** Its page on GitHub, with its notes. */
  readonly notesUrl: string;
  /** The upgrade steps in `docs/operations.md` at its tag. */
  readonly stepsUrl: string;
  /** The `LAR_IMAGE` or flake input that moves this install to it; none for `other`. */
  readonly pin: string | null;
}

/** What the owner screens offer for `release` on an install of kind `install`. */
export const releaseNotice = (release: string, install: Install): ReleaseNotice => ({
  release,
  notesUrl: `https://github.com/lmdevv/lar/releases/tag/v${release}`,
  stepsUrl: `https://github.com/lmdevv/lar/blob/v${release}/docs/operations.md#upgrading`,
  pin: PINS[install]?.(release) ?? null,
});
