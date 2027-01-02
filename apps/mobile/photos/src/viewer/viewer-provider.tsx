import { usePathname } from "expo-router";
import { useCallback, useLayoutEffect, useState } from "react";
import type { ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ScopedTheme } from "uniwind";

import { OutgoingNotice } from "@/outgoing/outgoing";

import { IsPhotoOpenContext, OpenPhotoContext, TopTapsContext } from "./open-photo";
import type { Opening, Place } from "./open-photo";
import { makeTopTaps } from "./status-bar";
import { staysOpen } from "./stays-open";
import { useLessMotion } from "./use-less-motion";
import { Viewer } from "./viewer";

/** The tab bar's height over what the phone covers, and some room. */
const OVER_TABS = 62;

/** An open photo, where its square was as it was pressed, and the path of the screen it was on. */
interface Opened {
  readonly path: string;
  readonly opening: Opening;
  readonly place: Place | null;
}

/**
 * Opens photos over the screens under it. The viewer covers them and their bars, and is no screen of
 * its own: the grid stays as it is under it, and the photo grows out of it and back. It closes at
 * once when a link opens another screen, which would be under it.
 */
export function ViewerProvider({ children }: { readonly children: ReactNode }) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const isStill = useLessMotion();
  const { bottom } = useSafeAreaInsets();
  const path = usePathname();

  if (opened !== null && !staysOpen(opened.path, path)) setOpened(null);

  const isOpen = opened !== null;
  const [topTaps] = useState(makeTopTaps);

  useLayoutEffect(() => topTaps.cover(isOpen), [topTaps, isOpen]);

  const open = useCallback(
    (opening: Opening): void =>
      setOpened((now) => now ?? { path, opening, place: opening.grid.placeOf(opening.tile) }),
    [path],
  );

  return (
    <OpenPhotoContext value={open}>
      <View
        // It is a view at all times, so the grid keeps its place and its glide as a photo opens.
        collapsable={false}
        className="flex-1"
        accessibilityElementsHidden={isOpen}
      >
        <TopTapsContext value={topTaps}>
          <IsPhotoOpenContext value={isOpen}>{children}</IsPhotoOpenContext>
        </TopTapsContext>
      </View>
      {opened === null ? (
        <OutgoingNotice bottom={bottom + OVER_TABS} />
      ) : (
        <ScopedTheme theme="dark">
          <Viewer
            opening={opened.opening}
            place={opened.place}
            isStill={isStill}
            onClosed={() => setOpened(null)}
          />
        </ScopedTheme>
      )}
    </OpenPhotoContext>
  );
}
