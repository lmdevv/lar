import { NOTHING, isPicking } from "@lar-media/photos-core/selection";
import type { Selection } from "@lar-media/photos-core/selection";
import type { Edit } from "@lar-media/photos-core/testing/edits";
import { useEffect, useMemo, useState } from "react";

import { PicturesFrom } from "@/library/pictures";
import type { Pictures } from "@/library/pictures";
import { AppShell, TOP_BAR_HEIGHT } from "@/shell/app-shell";
import { SelectionBar } from "@/timeline/selection-bar";
import { Timeline } from "@/timeline/timeline";

import { makeLibrary } from "./library";
import type { Library } from "./library";
import type { Picture } from "./pictures";
import { useLibraryTiles } from "./use-library-tiles";

declare global {
  interface Window {
    /** What a test reads from the harness, and what it changes, beside what a person can. */
    timelineHarness?: {
      /** Changes the collection as other devices would, in one update. */
      readonly edit: (edits: ReadonlyArray<Edit>) => void;
      /** All the selected ids, on the page or not; none while a range is still loading. */
      readonly selected: () => ReadonlyArray<string>;
      /** How many tiles are loaded. */
      readonly loaded: () => number;
      /** The collection as it was made. */
      readonly library: Library;
    };
  }
}

/** The made-up photos' pictures, each at the address its seal holds. */
const HARNESS_PICTURES: Pictures = {
  addressOf: ({ seal }) => seal,
  openAddressOf: ({ seal }) => Promise.resolve(seal),
  whyFailed: () => Promise.resolve("unreadable"),
  renewPass: () => Promise.resolve(),
  onReturn: () => () => undefined,
};

/** The timeline over a made-up collection of `count` photos, each page of it `delay` away. */
export function HarnessScreen({
  pictures,
  count,
  months,
  delay,
}: {
  readonly pictures: ReadonlyArray<Picture>;
  readonly count: number;
  readonly months: number;
  readonly delay: number;
}) {
  const made = useMemo(() => makeLibrary(count, months, pictures), [count, months, pictures]);
  const library = useLibraryTiles(made, delay);
  const { tiles, want, edit } = library;
  const [selection, setSelection] = useState<Selection>(NOTHING);
  const [opened, setOpened] = useState("");

  useEffect(() => {
    window.timelineHarness = {
      edit,
      selected: () => (selection.gathering === null ? [...selection.photos.keys()] : []),
      loaded: () => [...tiles.values()].reduce((sum, month) => sum + month.tiles.length, 0),
      library: made,
    };
  }, [edit, made, selection, tiles]);

  return (
    <PicturesFrom value={HARNESS_PICTURES}>
      <AppShell covered={isPicking(selection)}>
        <main data-opened={opened}>
          <Timeline
            months={library.months}
            tiles={tiles}
            onWant={want}
            selection={selection}
            onSelectionChange={setSelection}
            onOpen={(spot) => setOpened(spot.id)}
            insetTop={TOP_BAR_HEIGHT}
          />
        </main>
        <SelectionBar
          selection={selection}
          onSelectionChange={setSelection}
          height={TOP_BAR_HEIGHT}
        />
      </AppShell>
    </PicturesFrom>
  );
}
