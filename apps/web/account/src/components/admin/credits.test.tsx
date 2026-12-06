import { Brand } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CorrectionsView, CreditsView, correctionCall, creditFacts } from "./credits";
import type { CorrectionCommands } from "./credits";
import type { LibraryState } from "./library";
import type { Paged } from "@lar-media/ui/lib/pages";
import { loaded, noop, textOf } from "./testing";
import type { Correction, Credit, LibraryDetail, LibraryId } from "./types";

const libraryId = Brand.nominal<LibraryId>();

const songs: LibraryDetail = {
  libraryId: libraryId("l1"),
  name: "Songs",
  kind: "music",
  level: "manage",
  items: 40,
  folders: ["/srv/music"],
  scan: null,
};

const page = (state: LibraryState) => (
  <CreditsView
    state={state}
    back={<a href="#libraries">Libraries</a>}
    renderLibraryCrumb={(library) => <a href="#library">{library.name}</a>}
    corrections={<p>corrections part</p>}
  />
);

describe("CreditsView", () => {
  it("shows the corrections only to a manager of a music library, and tells anyone else why", () => {
    expect(textOf(page({ kind: "ready", library: songs }))).toContain("corrections part");

    const editor = textOf(page({ kind: "ready", library: { ...songs, level: "edit" } }));

    expect(editor).toContain("Only a manager of this library can correct its artist credits.");
    expect(editor).not.toContain("corrections part");

    const films = textOf(page({ kind: "ready", library: { ...songs, kind: "movies" } }));

    expect(films).toContain("Only music libraries have artist credits.");
    expect(films).not.toContain("corrections part");
  });
});

const mora: Credit = {
  name: "Mora & JHAYCO",
  artists: ["Mora", "JHAYCO"],
  override: null,
  uses: 3,
};

const wuki: Credit = {
  name: "Wuki & Lee Foss",
  artists: ["Wuki & Lee Foss"],
  override: "together",
  uses: 1,
};

describe("creditFacts", () => {
  it("says what a credit credits now, how many songs and albums name it, and its correction", () => {
    expect(creditFacts(mora)).toBe("Credits Mora and JHAYCO · 3 songs and albums");
    expect(creditFacts(wuki)).toBe("One artist · 1 song or album · Corrected: kept together");
    expect(
      creditFacts({
        name: "Revol, Ozuna & Cosculluela",
        artists: ["Revol", "Ozuna", "Cosculluela"],
        override: "split",
        uses: 2,
      }),
    ).toBe("Credits Revol, Ozuna, and Cosculluela · 2 songs and albums · Corrected: split");
  });

  it("calls a credit that resolves to its own name in another case one artist", () => {
    expect(creditFacts({ ...wuki, artists: ["wuki & lee foss"], override: null })).toBe(
      "One artist · 1 song or album",
    );
  });
});

/** `count` corrections, the first of them Wuki & Lee Foss's. */
const correctionsOf = (count: number): ReadonlyArray<Correction> =>
  Array.from({ length: count }, (_, index) =>
    index === 0
      ? { name: wuki.name, mode: "together" }
      : { name: `Artist ${index} & Guest`, mode: "split" },
  );

const view = (corrections: Paged<Correction>) => (
  <CorrectionsView
    credits={loaded([mora, wuki])}
    corrections={corrections}
    running={null}
    choosing={null}
    onChoose={noop}
    onSave={noop}
    onRemove={noop}
  />
);

/** The markup of the item named `name` in the list named `list`, which must hold it. */
const rowOf = (html: string, list: string, name: string): string => {
  const start = html.indexOf(`<ul aria-label="${list}"`);
  const items = html.slice(start, html.indexOf("</ul>", start));
  const label = name.replaceAll("&", "&amp;");
  const row = items.split("</li>").find((item) => item.includes(`<li aria-label="${label}"`));

  expect(start, `the ${list} list`).toBeGreaterThanOrEqual(0);
  expect(row, `the ${name} row`).toBeDefined();

  return row ?? "";
};

/** Whether `markup` draws the button labeled `label` disabled. */
const disabledIn = (markup: string, label: string): boolean =>
  new RegExp(`<button[^>]*disabled=""[^>]*>${label}</button>`, "u").test(markup);

describe("CorrectionsView", () => {
  it("counts the corrections only once every page is loaded", () => {
    expect(textOf(view(loaded(correctionsOf(3), true)))).not.toContain("of 256 corrections");
  });

  it("offers Correct on every credit below the limit", () => {
    const below = view(loaded(correctionsOf(255)));

    expect(textOf(below)).not.toContain("A library keeps at most");
    expect(disabledIn(rowOf(renderToStaticMarkup(below), "Credits", mora.name), "Correct")).toBe(
      false,
    );
  });

  it("at the limit, holds Correct on a credit without a correction and says why", () => {
    const full = view(loaded(correctionsOf(256)));
    const html = renderToStaticMarkup(full);
    const moraRow = rowOf(html, "Credits", mora.name);

    expect(textOf(full)).toContain("256 of 256 corrections");
    expect(textOf(full)).toContain(
      "A library keeps at most 256 corrections. Remove one to correct another credit.",
    );
    expect(disabledIn(moraRow, "Correct")).toBe(true);
    expect(moraRow).toContain("aria-describedby=");
    expect(disabledIn(rowOf(html, "Credits", wuki.name), "Correct")).toBe(false);
    expect(disabledIn(rowOf(html, "Corrections", wuki.name), "Remove correction")).toBe(false);
  });
});

/** Credit commands that record each call and succeed. */
const recordingCommands = () => {
  const calls: Array<{ readonly command: string; readonly args: unknown }> = [];

  const commands: CorrectionCommands = {
    setOverride: (args) => {
      calls.push({ command: "setOverride", args });

      return Promise.resolve(null);
    },
    removeOverride: (args) => {
      calls.push({ command: "removeOverride", args });

      return Promise.resolve(null);
    },
  };

  return { calls, commands };
};

describe("correctionCall", () => {
  it("sets a correction through setOverride once called, and says it saved", async () => {
    const { calls, commands } = recordingCommands();

    const { call, success } = correctionCall(commands, libraryId("l1"), {
      kind: "set",
      name: mora.name,
      mode: "together",
    });

    expect(calls).toEqual([]);
    await expect(call()).resolves.toBeNull();
    expect(calls).toEqual([
      {
        command: "setOverride",
        args: { libraryId: "l1", name: "Mora & JHAYCO", mode: "together" },
      },
    ]);
    expect(success).toBe("Correction saved");
  });

  it("removes a correction through removeOverride, and says it is removed", async () => {
    const { calls, commands } = recordingCommands();

    const { call, success } = correctionCall(commands, libraryId("l1"), {
      kind: "remove",
      name: wuki.name,
    });

    await call();
    expect(calls).toEqual([
      { command: "removeOverride", args: { libraryId: "l1", name: "Wuki & Lee Foss" } },
    ]);
    expect(success).toBe("Correction removed");
  });
});
