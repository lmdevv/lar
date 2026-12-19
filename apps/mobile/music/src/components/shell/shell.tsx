import { useBroadcast } from "@lar-media/player/radio";
import { LiveRadio } from "@/components/playback/live-radio";
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import Animated, { FadeIn, FadeOut, SlideInLeft, SlideOutLeft } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { ShellLayout } from "@/lib/shell-layout";
import { useThemeLength } from "@/lib/theme-color";
import { useNowPlaying, useSong } from "@/player";

import { ContentArea } from "./content-area";
import { InspectorPane, InspectorSheet } from "./inspector";
import { PlayerBar } from "./player-bar";
import { Sidebar } from "./sidebar";
import { SidebarControlContext } from "./sidebar-control";
import type { SidebarControl } from "./sidebar-control";
import { useInspector } from "./use-inspector";

const noop = () => undefined;

function SidebarOverlay({ onClose }: { readonly onClose: () => void }) {
  const insets = useSafeAreaInsets();

  return (
    <View
      collapsable={false}
      accessibilityViewIsModal
      onAccessibilityEscape={onClose}
      className="absolute inset-0"
    >
      <Animated.View
        entering={FadeIn.duration(180)}
        exiting={FadeOut.duration(120)}
        className="absolute inset-0 bg-scrim"
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close sidebar"
          className="flex-1"
          onPress={onClose}
        />
      </Animated.View>
      <Animated.View
        entering={SlideInLeft.duration(220)}
        exiting={SlideOutLeft.duration(160)}
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
        className="absolute inset-y-0 left-0 w-sidebar"
      >
        <View className="my-2 ml-2 flex-1">
          <Sidebar onHide={onClose} onDone={onClose} />
        </View>
      </Animated.View>
    </View>
  );
}

/** The frame for `layout`, around the native tabs. */
export function Shell({
  layout,
  children,
}: {
  readonly layout: ShellLayout;
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const margin = useThemeLength("--spacing-2");
  const live = useBroadcast();
  const nowPlaying = useSong();
  const { hidden: songHidden } = useNowPlaying();
  const [hidden, setHidden] = useState(false);
  const [overlaid, setOverlaid] = useState(false);
  const [lastSidebar, setLastSidebar] = useState(layout.sidebar);

  if (lastSidebar !== layout.sidebar) {
    setLastSidebar(layout.sidebar);
    setOverlaid(false);
  }

  const beside = layout.sidebar === "pinned" && !hidden;
  const framed = layout.sidebar !== "none";
  const hasBar = layout.player === "bar" && (nowPlaying !== null || songHidden || live !== null);
  const inspector = useInspector(layout.inspector, nowPlaying?.trackId ?? null, songHidden);
  const panelOpen = live === null && inspector.open && (nowPlaying !== null || songHidden);

  const control = useMemo<SidebarControl | null>(() => {
    if (layout.sidebar === "none") return null;

    return {
      placement: beside ? "beside" : "hidden",
      toggle: () => {
        if (layout.sidebar === "pinned") setHidden((current) => !current);
        else setOverlaid((current) => !current);
      },
    };
  }, [layout.sidebar, beside]);

  return (
    <View className="flex-1 bg-canvas">
      <SidebarControlContext value={control}>
        <View
          className="flex-1 flex-row"
          style={
            framed
              ? {
                  paddingTop: insets.top + margin,
                  paddingBottom: hasBar ? margin : insets.bottom + margin,
                }
              : undefined
          }
        >
          {beside ? (
            <View className="w-sidebar ml-2 shrink-0">
              <Sidebar onHide={() => setHidden(true)} onDone={noop} />
            </View>
          ) : null}
          <ContentArea framed={framed}>{children}</ContentArea>
          {panelOpen && inspector.placement === "pane" ? (
            <InspectorPane song={nowPlaying} inspector={inspector} />
          ) : null}
        </View>
        {panelOpen && inspector.placement === "sheet" ? (
          <InspectorSheet song={nowPlaying} inspector={inspector} />
        ) : null}
        {live && layout.player === "bar" ? (
          <View className="h-20">
            <LiveRadio />
          </View>
        ) : hasBar ? (
          <PlayerBar inspector={inspector} />
        ) : null}
        {overlaid ? <SidebarOverlay onClose={() => setOverlaid(false)} /> : null}
      </SidebarControlContext>
    </View>
  );
}
