import * as fc from "fast-check";
import { Option, Order, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  minorOf,
  Release,
  ReleaseOrder,
  releaseNotice,
  updateAfterUnreadable,
  updateFor,
} from "./release";
import type { Update } from "./release";

const parse = Schema.decodeUnknownOption(Release);

const part = fc.integer({ min: 0, max: 10_000 });

const parts = fc.tuple(part, part, part);

const text = ([major, minor, patch]: readonly [number, number, number]) =>
  `${String(major)}.${String(minor)}.${String(patch)}`;

const identifier = fc.oneof(
  part.map(String),
  fc.stringMatching(/^\d*[A-Za-z-][\dA-Za-z-]*$/u).filter((id) => id.length <= 8),
);

const release = fc
  .tuple(parts, fc.array(identifier, { maxLength: 3 }))
  .map(([numbers, prerelease]) =>
    Release.make(
      prerelease.length === 0 ? text(numbers) : `${text(numbers)}-${prerelease.join(".")}`,
    ),
  );

/** Semver 2.0's own precedence example (section 11), lowest first, then later releases. */
const ascending = [
  "0.9.0",
  "0.10.0-rc.1",
  "0.10.0",
  "1.0.0-alpha",
  "1.0.0-alpha.1",
  "1.0.0-alpha.beta",
  "1.0.0-beta",
  "1.0.0-beta.2",
  "1.0.0-beta.11",
  "1.0.0-rc.1",
  "1.0.0",
  "1.0.1-0",
  "1.0.1-0.0",
  "1.0.1-1",
  "1.0.1-99999999999999999999",
  "1.0.1--",
  "1.0.1-A",
  "1.0.1-a",
  "1.0.1",
].map((version) => Release.make(version));

describe("Release", () => {
  it("reads major.minor.patch", () => {
    fc.assert(
      fc.property(parts, (numbers) => {
        expect(Option.isSome(parse(text(numbers)))).toBe(true);
      }),
    );
  });

  it("reads every pre-release a release tag can name", () => {
    for (const read of [
      "0.10.0-rc.1",
      "0.5.0-rc.1",
      "1.0.0-alpha.beta",
      "1.0.0-0.3.7",
      "1.0.0-x-y",
    ]) {
      expect(parse(read)).toEqual(Option.some(read));
    }
  });

  it("reads only ASCII letters in a pre-release, as semver does", () => {
    // U+212A KELVIN SIGN and U+017F LATIN SMALL LETTER LONG S fold to k and s when case is ignored.
    for (const version of ["0.10.0-\u212A", "0.10.0-rc\u017F.1"]) {
      expect([version, Option.isNone(parse(version))]).toEqual([version, true]);
    }

    expect(Option.isSome(parse("0.10.0-RC.1"))).toBe(true);
  });

  it("refuses anything else a server or build could report", () => {
    for (const refused of [
      "",
      "0.9",
      "0.9.0.1",
      "v0.9.0",
      "01.9.0",
      " 0.9.0",
      "0.9.0-",
      "0.9.0-rc..1",
      "0.9.0-rc.01",
      "0.9.0-rc 1",
      "0.9.0+build.1",
      9,
    ]) {
      expect(parse(refused)).toEqual(Option.none());
    }
  });
});

describe("ReleaseOrder", () => {
  it("orders releases the way semver orders versions", () => {
    for (const [index, lower] of ascending.entries()) {
      for (const higher of ascending.slice(index + 1)) {
        expect([ReleaseOrder(lower, higher), ReleaseOrder(higher, lower)]).toEqual([-1, 1]);
      }

      expect(ReleaseOrder(lower, Release.make(String(lower)))).toBe(0);
    }
  });

  it("agrees with comparing the numbers in order", () => {
    fc.assert(
      fc.property(parts, parts, (left, right) => {
        const byParts = Order.Tuple([Order.Number, Order.Number, Order.Number])(left, right);

        expect(ReleaseOrder(Release.make(text(left)), Release.make(text(right)))).toBe(byParts);
      }),
    );
  });

  it("is a total order", () => {
    fc.assert(
      fc.property(release, release, release, (a, b, c) => {
        expect(ReleaseOrder(a, b)).toBe(-ReleaseOrder(b, a) || 0);
        expect(ReleaseOrder(a, b) === 0).toBe(a === b);

        if (ReleaseOrder(a, b) <= 0 && ReleaseOrder(b, c) <= 0) {
          expect(ReleaseOrder(a, c)).toBeLessThanOrEqual(0);
        }
      }),
    );
  });

  it("puts every pre-release before its release", () => {
    fc.assert(
      fc.property(release, (prerelease) => {
        const dash = prerelease.indexOf("-");

        fc.pre(dash !== -1);
        expect(ReleaseOrder(prerelease, Release.make(prerelease.slice(0, dash)))).toBe(-1);
      }),
    );
  });
});

describe("minorOf", () => {
  it("names a release's major and minor numbers, pre-release or not", () => {
    expect(
      ["0.11.4", "0.11.0-rc.1", "1.0.0", "10.20.30"].map((each) => minorOf(Release.make(each))),
    ).toEqual(["0.11", "0.11", "1.0", "10.20"]);
  });
});

/** The owner's table: an app and its server's releases, and the side to update. */
const UPDATES: ReadonlyArray<readonly [string, string, Update]> = [
  ["0.11.0", "0.11.5", "none"],
  ["0.11.5", "0.11.0", "none"],
  ["0.11.9", "0.12.0", "app"],
  ["0.12.0", "0.11.9", "server"],
  ["0.12.0-rc.1", "0.12.0", "none"],
  ["0.12.0", "1.0.0", "app"],
  ["1.0.0", "0.12.0", "server"],
  ["0.9.0", "0.10.0", "app"],
];

describe("updateFor", () => {
  it("keeps one minor release compatible and updates the older side otherwise", () => {
    for (const [app, server, update] of UPDATES) {
      expect([app, server, updateFor(Release.make(app), Release.make(server))]).toEqual([
        app,
        server,
        update,
      ]);
    }
  });

  it("asks nothing within a minor release and updates the older side across them", () => {
    fc.assert(
      fc.property(release, release, (app, server) => {
        const update = updateFor(app, server);

        if (minorOf(app) === minorOf(server)) expect(update).toBe("none");
        else expect(update).toBe(ReleaseOrder(server, app) > 0 ? "app" : "server");
      }),
    );
  });
});

describe("updateAfterUnreadable", () => {
  it("updates the older side even within a minor release, and nothing while they match", () => {
    for (const [app, server, update] of [
      ["0.11.0", "0.11.5", "app"],
      ["0.11.5", "0.11.0", "server"],
      ["0.12.0-rc.1", "0.12.0", "app"],
      ["0.11.5", "0.11.5", "none"],
    ] as const) {
      expect([app, server, updateAfterUnreadable(Release.make(app), Release.make(server))]).toEqual(
        [app, server, update],
      );
    }
  });

  it("agrees with updateFor across minor releases", () => {
    fc.assert(
      fc.property(release, release, (app, server) => {
        fc.pre(minorOf(app) !== minorOf(server));
        expect(updateAfterUnreadable(app, server)).toBe(updateFor(app, server));
      }),
    );
  });
});

describe("releaseNotice", () => {
  it("links the release's notes and its upgrade steps at its tag, which is its version after a v", () => {
    expect(releaseNotice("0.12.0-rc.1", "other")).toEqual({
      release: "0.12.0-rc.1",
      notesUrl: "https://github.com/lmdevv/lar/releases/tag/v0.12.0-rc.1",
      stepsUrl: "https://github.com/lmdevv/lar/blob/v0.12.0-rc.1/docs/operations.md#upgrading",
      pin: null,
    });
  });

  it("pins the image's tag for Compose and the flake input's tag for NixOS", () => {
    expect(releaseNotice("0.12.0", "docker").pin).toBe("LAR_IMAGE=ghcr.io/lmdevv/lar:0.12.0");
    expect(releaseNotice("0.12.0-rc.1", "docker").pin).toBe(
      "LAR_IMAGE=ghcr.io/lmdevv/lar:0.12.0-rc.1",
    );
    expect(releaseNotice("0.12.0", "nixos").pin).toBe("github:lmdevv/lar/v0.12.0");
    expect(releaseNotice("1.0.0-rc.2", "nixos").pin).toBe("github:lmdevv/lar/v1.0.0-rc.2");
  });
});
