import type { AlbumCard, Home } from "@lar-media/music-core/models";
import { Check, Folder, Info, Music, Play, RotateCw } from "lucide-react-native";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Artwork } from "@/components/ui/artwork";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { IconButton } from "@/components/ui/icon-button";
import { Notice } from "@/components/ui/notice";
import { Page } from "@/components/ui/page";
import { Text } from "@/components/ui/text";
import { accountFailureLine } from "@/lib/account-form";
import { firstScan } from "@/lib/first-scan";
import type { FirstScan, LibraryId } from "@/lib/first-scan";
import { LibraryId as LibraryIdSchema } from "@lar-media/music-core/ids";
import { LIBRARY_HOME } from "@/lib/details";
import { useCore, useMusic, useRead } from "@/lib/platform";
import { countOf, formatCount } from "@lar-media/music-core/format";
import { useSetupProgress } from "@/session/session-phase";

const TICK_MS = 5000;

const useNow = (): number => {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);

    return () => clearInterval(timer);
  }, []);

  return now;
};

const NO_STATS: Home["stats"] = { tracks: 0, albums: 0, artists: 0, durationMs: 0 };

const RUNNING: FirstScan = { kind: "running", percent: null, left: null };

export default function Scan() {
  const { progress, setProgress } = useSetupProgress();

  const libraryId =
    progress === "none" || progress === "creatingOwner" || progress === "addingLibrary"
      ? null
      : LibraryIdSchema.make(progress.libraryId);

  const library = useRead(useCore().libraries.get, libraryId === null ? "skip" : { libraryId });
  const home = useRead(useMusic().library.home, LIBRARY_HOME);
  const now = useNow();
  const scan = library === undefined ? RUNNING : firstScan(library, now);
  const stats = home?.stats ?? NO_STATS;
  const leave = () => setProgress("none");

  if (scan.kind === "running") return <Reading scan={scan} stats={stats} onOpen={leave} />;

  if (scan.kind === "done" || libraryId === null) {
    return <Ready stats={stats} albums={home?.recentlyAdded ?? []} onListen={leave} />;
  }

  return (
    <Stopped
      scan={scan}
      libraryId={libraryId}
      added={stats.tracks}
      onUse={leave}
      onAnother={() => setProgress("addingLibrary")}
    />
  );
}

function Stat({
  value,
  noun,
  align,
}: {
  readonly value: number;
  readonly noun: string;
  readonly align: "items-start" | "items-end";
}) {
  return (
    <View className={align} accessible accessibilityLabel={countOf(value, noun)}>
      <Text variant="title">{formatCount(value)}</Text>
      <Text variant="secondary" tone="muted">
        {`${noun}s`}
      </Text>
    </View>
  );
}

function Reading({
  scan,
  stats,
  onOpen,
}: {
  readonly scan: Extract<FirstScan, { readonly kind: "running" }>;
  readonly stats: Home["stats"];
  readonly onOpen: () => void;
}) {
  const percent = scan.percent ?? 0;

  return (
    <Page
      title="Reading your library"
      bottom="plain"
      onBack={null}
      trailing={
        <View className="size-hit-target items-center justify-center">
          <Icon icon={Folder} />
        </View>
      }
    >
      <Text variant="mono" tone="muted">
        SETUP · 3 OF 3
      </Text>
      <Text variant="hero" accessibilityRole="header" className="pt-8 pb-6">
        {"A whole world.\nAlready yours."}
      </Text>
      <View className="flex-row items-baseline justify-between gap-4">
        <Text variant="figure">{`${String(percent)}%`}</Text>
        {scan.left === null ? null : (
          <Text variant="mono" tone="muted" className="flex-1 text-right">
            {scan.left}
          </Text>
        )}
      </View>
      <View
        className="mt-3 mb-6 h-2 overflow-hidden rounded-full bg-border"
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel="Scan progress"
        accessibilityValue={{ min: 0, max: 100, now: percent }}
      >
        <View className="h-2 rounded-full bg-accent" style={{ width: `${String(percent)}%` }} />
      </View>
      <View className="flex-row justify-between">
        <Stat value={stats.tracks} noun="song" align="items-start" />
        <Stat value={stats.albums} noun="album" align="items-start" />
        <Stat value={stats.artists} noun="artist" align="items-end" />
      </View>
      <Notice
        icon={Music}
        title="You can start listening now"
        body="Albums appear as they’re found. The scan continues in the background."
        className="mt-6"
      />
      <View className="pt-6">
        <Button label="Open my library" onPress={onOpen} />
      </View>
    </Page>
  );
}

function Ready({
  stats,
  albums,
  onListen,
}: {
  readonly stats: Home["stats"];
  readonly albums: ReadonlyArray<AlbumCard>;
  readonly onListen: () => void;
}) {
  const insets = useSafeAreaInsets();
  const covers = [albums[0] ?? null, albums[1] ?? null];

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      className="flex-1 bg-canvas"
      contentContainerClassName="px-page pb-row"
      style={{ paddingTop: insets.top }}
    >
      <View className="readable">
        <View className="min-h-row-touch flex-row items-center justify-between pt-2 pb-3">
          <Text variant="largeTitle" accessibilityRole="header">
            You’re ready
          </Text>
          <IconButton icon={Check} label="Done" onPress={onListen} />
        </View>
        <View
          className="flex-row items-center justify-center gap-3 py-row"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {covers.map((album, index) => (
            <Artwork
              key={album?.id ?? `placeholder-${String(index)}`}
              url={album?.artUrl ?? null}
              className="size-ios-160 rounded-mobile-card"
            />
          ))}
        </View>
        <Text variant="largeTitle">{"Meet your\ncollection again."}</Text>
        <Text tone="muted" className="pt-4 pb-8">
          {`${countOf(stats.tracks, "song")}. ${countOf(stats.albums, "album")}. All yours.`}
        </Text>
        <Button label="Let’s listen" icon={Play} iconFilled onPress={onListen} />
      </View>
    </ScrollView>
  );
}

function Stopped({
  scan,
  libraryId,
  added,
  onUse,
  onAnother,
}: {
  readonly scan: Extract<FirstScan, { readonly kind: "stopped" }>;
  readonly libraryId: LibraryId;
  /** Songs that made it in before the scan stopped. */
  readonly added: number;
  readonly onUse: () => void;
  /** Goes back to choosing a folder once the library is removed. */
  readonly onAnother: () => void;
}) {
  const core = useCore();
  const [pending, setPending] = useState<"resume" | "remove" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const folder = scan.folders[0] ?? "the folder";
  const anything = added > 0;

  const run = async (action: "resume" | "remove") => {
    setPending(action);
    setFailure(null);

    try {
      if (action === "resume") {
        await core.libraries.scan({ libraryId });
      } else {
        await core.libraries.remove({ libraryId });
        onAnother();
      }
    } catch (cause) {
      setFailure(accountFailureLine(cause));
    } finally {
      setPending(null);
    }
  };

  return (
    <Page
      title="The scan stopped"
      bottom="plain"
      onBack={null}
      trailing={
        <View className="size-hit-target items-center justify-center">
          <Icon icon={Folder} />
        </View>
      }
    >
      <Text variant="hero" accessibilityRole="header" className="pt-row pb-6">
        {anything ? "Your music\nis still here." : "Nothing could\nbe read yet."}
      </Text>
      <Notice
        icon={Info}
        title={added === 1 ? "1 song was added" : `${countOf(added, "song")} were added`}
        body={`The server can’t read ${folder} right now. Check that the folder is mounted and readable.`}
      />
      <View className="pt-6">
        <Button
          label="Resume scan"
          pendingLabel="Resuming…"
          icon={RotateCw}
          pending={pending === "resume"}
          disabled={pending === "remove"}
          onPress={() => void run("resume")}
        />
      </View>
      <View className="pt-3">
        {anything ? (
          <Button label="Use what’s there" variant="secondary" onPress={onUse} />
        ) : (
          <Button
            label="Choose another folder"
            pendingLabel="Removing…"
            variant="secondary"
            pending={pending === "remove"}
            disabled={pending === "resume"}
            onPress={() => void run("remove")}
          />
        )}
      </View>
      {failure === null ? null : (
        <Text
          variant="calloutMedium"
          tone="danger"
          className="pt-3"
          accessibilityLiveRegion="polite"
        >
          {failure}
        </Text>
      )}
    </Page>
  );
}
