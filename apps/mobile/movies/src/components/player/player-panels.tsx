import type { NegotiateResponse } from "@lar-media/contracts/media-playback";
import { MediaLabels, Playback } from "@lar-media/sdk/effect";
import {
  Check,
  ChevronRight,
  Clock,
  Flame,
  Minus,
  Play,
  Plus,
  RotateCcw,
  Type,
} from "lucide-react-native";
import { useState } from "react";
import type { ReactNode } from "react";
import { FlatList, Pressable, ScrollView, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Image } from "@/components/ui/image";
import { Text } from "@/components/ui/text";
import type { AudioStream, PlayerEpisode } from "@lar-media/movies-core/catalog";
import { formatRuntime } from "@lar-media/movies-core/format";
import { formatClock } from "@lar-media/movies-core/player/clock";
import { QUALITY_OPTIONS } from "@lar-media/movies-core/player/quality";
import type { QualityChoice } from "@lar-media/movies-core/player/quality";
import type { ChapterRow } from "@lar-media/movies-core/player/scrubbing";
import { SUBTITLE_DELAY, formatSubtitleDelay } from "@lar-media/movies-core/player/subtitle-delay";
import { audioTrackLabels, subtitleTrackLabels } from "@lar-media/movies-core/player/tracks";

import { usePreferences, useUpdatePreferences } from "@/session/preferences";

import type { PlayerSnapshot } from "@lar-media/movies-core/player/playback-controller";
import { SidePanel } from "./side-panel";

function ChoiceRow({
  label,
  selected,
  onPress,
}: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      className={`min-h-12 flex-row items-center gap-2.5 rounded-control px-3 active:opacity-60 ${selected ? "bg-dark-text/8" : ""}`}
    >
      <View className="w-4 items-center">
        {selected ? <Icon icon={Check} tone="accent" size="chevron" /> : null}
      </View>
      <Text tone={selected ? "onMedia" : "darkMuted"} className="flex-1" numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

function DetailRow({
  leading,
  label,
  detail,
  selected = false,
  onPress,
}: {
  readonly leading?: ReactNode;
  readonly label: string;
  readonly detail: string | null;
  readonly selected?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={detail === null ? label : `${label}, ${detail}`}
      accessibilityState={{ selected }}
      className="min-h-14 flex-row items-center gap-3 active:opacity-60"
    >
      {leading}
      <Text tone="onMedia" className="flex-1" numberOfLines={1}>
        {label}
      </Text>
      {detail === null ? null : (
        <Text variant="secondary" tone="darkMuted">
          {detail}
        </Text>
      )}
      <View className="w-5 items-center">
        <Icon icon={ChevronRight} tone="darkMuted" size="chevron" />
      </View>
    </Pressable>
  );
}

function ColumnHeading({ children }: { readonly children: string }) {
  return (
    <Text variant="label" tone="darkMuted" accessibilityRole="header">
      {children}
    </Text>
  );
}

/** Scrim-free floating bar at the bottom of the video for syncing subtitle timing live. */
export function SubtitleTimingOverlay({
  delayMs,
  onDelay,
  onDone,
}: {
  readonly delayMs: number;
  readonly onDelay: (delayMs: number) => void;
  readonly onDone: () => void;
}) {
  const insets = useSafeAreaInsets();

  return (
    <View className="absolute inset-0" pointerEvents="box-none">
      <Pressable
        className="flex-1"
        onPress={onDone}
        accessibilityRole="button"
        accessibilityLabel="Back to Audio and Subtitles"
      />
      <Animated.View
        entering={FadeIn}
        exiting={FadeOut}
        className="items-center px-6"
        style={{ paddingBottom: Math.max(insets.bottom, 16) }}
      >
        <View
          accessibilityViewIsModal
          className="flex-row items-center gap-3 rounded-card border border-dark-hairline bg-dark-surface-raised px-4 py-2.5"
        >
          <View className="flex-row items-center gap-1 rounded-control border border-dark-hairline bg-dark-text/6 p-0.5">
            <Pressable
              onPress={() => onDelay(delayMs - SUBTITLE_DELAY.stepMs)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Subtitles earlier"
              className="size-8 items-center justify-center rounded-control active:opacity-60"
            >
              <Icon icon={Minus} tone="onMedia" size="chevron" />
            </Pressable>
            <View className="w-18 items-center">
              <Text variant="monoMedium" tone="onMedia">
                {formatSubtitleDelay(delayMs)}
              </Text>
            </View>
            <Pressable
              onPress={() => onDelay(delayMs + SUBTITLE_DELAY.stepMs)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Subtitles later"
              className="size-8 items-center justify-center rounded-control active:opacity-60"
            >
              <Icon icon={Plus} tone="onMedia" size="chevron" />
            </Pressable>
          </View>
          <Pressable
            disabled={delayMs === 0}
            onPress={() => onDelay(0)}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel="Reset delay"
            className={`size-8 items-center justify-center rounded-control active:opacity-60 ${delayMs === 0 ? "opacity-35" : ""}`}
          >
            <Icon icon={RotateCcw} tone="darkMuted" size="chevron" />
          </Pressable>
          <Pressable
            onPress={onDone}
            accessibilityRole="button"
            accessibilityLabel="Done"
            className="h-8.5 items-center justify-center rounded-control bg-accent px-3.5 active:opacity-80"
          >
            <Text variant="label" tone="onAccent">
              Done
            </Text>
          </Pressable>
        </View>
      </Animated.View>
    </View>
  );
}

const burnChipLabel = (
  subtitleId: string,
  subtitleDelivery: PlayerSnapshot["subtitleDelivery"],
  burnedInSubtitle: string | null,
): string => {
  if (subtitleDelivery === "burn" && burnedInSubtitle !== subtitleId) return "Burning…";

  if (subtitleDelivery !== "burn" && burnedInSubtitle === subtitleId) return "Switching…";

  return subtitleDelivery === "burn" ? "Burned" : "Burn";
};

const burnChipHint = (
  subtitleDelivery: PlayerSnapshot["subtitleDelivery"],
  canBurnIn: boolean,
): string | null => {
  if (subtitleDelivery === "unavailable" && canBurnIn)
    return "Unavailable on AirPlay · tap Burn to render in video";

  return null;
};

/** F02: tabbed Audio & Subtitles drawer with Header Underline tabs and pinned subtitle controls. */
export function AudioSubtitlesPanel({
  audio,
  audioStreamIndex,
  subtitles,
  subtitleId,
  subtitleDelivery,
  burnedInSubtitle,
  canBurnIn,
  subtitleBurnError,
  onBurnIn,
  search,
  subtitleDelayMs,
  onAudio,
  onSubtitle,
  onAppearance,
  onTiming,
  onClose,
}: {
  readonly audio: ReadonlyArray<AudioStream>;
  readonly audioStreamIndex: number | null;
  readonly subtitles: NegotiateResponse["subtitles"];
  readonly subtitleId: string | null;
  readonly subtitleDelivery: PlayerSnapshot["subtitleDelivery"];
  readonly burnedInSubtitle: string | null;
  readonly canBurnIn: boolean;
  readonly subtitleBurnError: string | null;
  readonly onBurnIn: (burn: boolean) => void;
  readonly search: ReactNode;
  readonly subtitleDelayMs: number;
  readonly onAudio: (streamIndex: number) => void;
  readonly onAppearance: (() => void) | null;
  readonly onTiming: (() => void) | null;
  readonly onSubtitle: (id: string | null) => void;
  readonly onClose: () => void;
}) {
  const [tab, setTab] = useState<"subtitles" | "audio">("subtitles");
  const audioLabels = audioTrackLabels(audio);
  const subtitleLabels = subtitleTrackLabels(subtitles);
  const selectedTrack = subtitles.find((track) => track.id === subtitleId) ?? null;

  const playingAudio =
    audioStreamIndex ?? audio.find((track) => track.default)?.index ?? audio[0]?.index;

  const isBurned = subtitleDelivery === "burn";
  const hasSelectedSubtitle = selectedTrack !== null && subtitleDelivery !== "off";
  const requiredBurn = hasSelectedSubtitle && Playback.needsSubtitleBurnIn(selectedTrack);

  const airPlayHint =
    hasSelectedSubtitle && !requiredBurn ? burnChipHint(subtitleDelivery, canBurnIn) : null;

  const headerTabs = (
    <View className="flex-row items-center gap-6" accessibilityRole="tablist">
      {(
        [
          ["subtitles", "Subtitles"],
          ["audio", "Audio"],
        ] as const
      ).map(([id, label]) => {
        const selected = tab === id;

        return (
          <Pressable
            key={id}
            onPress={() => setTab(id)}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            className="relative py-2.5 active:opacity-70"
          >
            <Text variant="bodyStrong" tone={selected ? "onMedia" : "darkMuted"}>
              {label}
            </Text>
            {selected ? (
              <View className="absolute right-0 bottom-0 left-0 h-0.5 rounded-pill bg-accent" />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );

  const showSubtitleFooter = tab === "subtitles" && (hasSelectedSubtitle || search !== null);

  return (
    <SidePanel
      title="Audio & Subtitles"
      header={headerTabs}
      widthClassName="w-100"
      onClose={onClose}
    >
      {tab === "subtitles" ? (
        <>
          <ScrollView className="flex-1" contentContainerClassName="gap-0.5 pb-2">
            <ChoiceRow
              label="Off"
              selected={subtitleId === null}
              onPress={() => onSubtitle(null)}
            />
            {subtitles.map((track, index) => (
              <ChoiceRow
                key={track.id}
                label={subtitleLabels[index] ?? ""}
                selected={track.id === subtitleId}
                onPress={() => onSubtitle(track.id)}
              />
            ))}
          </ScrollView>
          {showSubtitleFooter ? (
            <View className="gap-2 border-t border-dark-hairline pt-3">
              <View className="flex-row items-center gap-1.5">
                {requiredBurn ? (
                  <View className="h-9 flex-1 flex-row items-center gap-1.5 rounded-control border border-accent/25 bg-accent/10 px-2.5">
                    <Icon icon={Flame} tone="accent" size="caption" />
                    <Text variant="label" tone="accent" numberOfLines={1} className="flex-1">
                      {selectedTrack.kind === "bitmap" ? "Burned · Image" : "Burned · Styled"}
                    </Text>
                  </View>
                ) : hasSelectedSubtitle && canBurnIn ? (
                  <Pressable
                    onPress={() => onBurnIn(!isBurned)}
                    hitSlop={4}
                    accessibilityRole="button"
                    accessibilityLabel="Burn into video"
                    accessibilityState={{ selected: isBurned }}
                    className={`h-9 flex-1 flex-row items-center justify-center gap-1 rounded-control border px-1.5 active:opacity-70 ${
                      isBurned
                        ? "border-accent/40 bg-accent/18"
                        : "border-dark-hairline bg-dark-text/6"
                    }`}
                  >
                    <Icon icon={Flame} tone={isBurned ? "accent" : "onMedia"} size="caption" />
                    <Text
                      variant="label"
                      tone={isBurned ? "accent" : "onMedia"}
                      numberOfLines={1}
                      className="shrink"
                    >
                      {burnChipLabel(selectedTrack.id, subtitleDelivery, burnedInSubtitle)}
                    </Text>
                  </Pressable>
                ) : null}
                {onAppearance !== null ? (
                  <Pressable
                    onPress={onAppearance}
                    hitSlop={4}
                    accessibilityRole="button"
                    accessibilityLabel="Appearance"
                    className="h-9 flex-1 flex-row items-center justify-center gap-1 rounded-control border border-dark-hairline bg-dark-text/6 px-1.5 active:opacity-70"
                  >
                    <Icon icon={Type} tone="onMedia" size="caption" />
                    <Text variant="label" tone="onMedia" numberOfLines={1} className="shrink">
                      Style
                    </Text>
                  </Pressable>
                ) : null}
                {onTiming !== null ? (
                  <Pressable
                    onPress={onTiming}
                    hitSlop={4}
                    accessibilityRole="button"
                    accessibilityLabel={`Subtitle timing ${formatSubtitleDelay(subtitleDelayMs)}`}
                    className="h-9 flex-1 flex-row items-center justify-center gap-1 rounded-control border border-dark-hairline bg-dark-text/6 px-1.5 active:opacity-70"
                  >
                    <Icon icon={Clock} tone="onMedia" size="caption" />
                    <Text variant="mono" tone="onMedia" numberOfLines={1} className="shrink">
                      {formatSubtitleDelay(subtitleDelayMs).replace(" ", "")}
                    </Text>
                  </Pressable>
                ) : null}
                {search}
              </View>
              {airPlayHint === null ? null : (
                <Text variant="secondary" tone="darkMuted">
                  {airPlayHint}
                </Text>
              )}
              {!canBurnIn && subtitleDelivery === "unavailable" ? (
                <Text variant="secondary" tone="darkMuted">
                  This subtitle track is unavailable on AirPlay.
                </Text>
              ) : null}
              {subtitleBurnError === null ? null : (
                <Text variant="secondary" tone="darkDanger" accessibilityLiveRegion="polite">
                  {subtitleBurnError}
                </Text>
              )}
            </View>
          ) : null}
        </>
      ) : (
        <ScrollView className="flex-1" contentContainerClassName="gap-0.5 pb-2">
          {audio.map((track, index) => (
            <ChoiceRow
              key={track.index}
              label={audioLabels[index] ?? ""}
              selected={track.index === playingAudio}
              onPress={() => onAudio(track.index)}
            />
          ))}
        </ScrollView>
      )}
    </SidePanel>
  );
}

/** Changes the active cue while the player keeps showing the same track. */
export function SubtitleAppearancePanel({ onClose }: { readonly onClose: () => void }) {
  const { subtitleStyle } = usePreferences();
  const update = useUpdatePreferences();

  return (
    <SidePanel preview title="Appearance" widthClassName="w-80" onClose={onClose}>
      <ScrollView contentContainerClassName="gap-4">
        {Playback.SUBTITLE_APPEARANCE.map(({ field, label, options }) => (
          <View key={field} className="gap-2">
            <ColumnHeading>{label}</ColumnHeading>
            <View className="flex-row gap-1">
              {options.map((option) => (
                <Pressable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: subtitleStyle[field] === option }}
                  onPress={() => update({ subtitleStyle: { ...subtitleStyle, [field]: option } })}
                  className={`min-h-11 flex-1 items-center justify-center rounded-control active:opacity-60 ${subtitleStyle[field] === option ? "bg-accent" : "bg-dark-hairline"}`}
                >
                  <Text variant="label" tone="onMedia">
                    {option.charAt(0).toUpperCase() + option.slice(1)}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
        ))}
      </ScrollView>
    </SidePanel>
  );
}

/** F03: the quality cap, with the picture Auto sends once it fitted the stream to the connection. */
export function QualityPanel({
  quality,
  stream,
  onQuality,
  onClose,
}: {
  readonly quality: QualityChoice;
  /** The stream playing, whose answer on Auto says what Auto chose. */
  readonly stream: NegotiateResponse | null;
  readonly onQuality: (quality: QualityChoice) => void;
  readonly onClose: () => void;
}) {
  return (
    <SidePanel title="Playback Quality" widthClassName="w-100" onClose={onClose}>
      <ScrollView contentContainerClassName="gap-4">
        {QUALITY_OPTIONS.map((option) => (
          <DetailRow
            key={option.id}
            label={
              option.id === "auto" && quality === "auto"
                ? MediaLabels.autoQualityLabel(stream)
                : option.label
            }
            detail={option.id === quality ? "Selected" : option.rate}
            selected={option.id === quality}
            onPress={() => onQuality(option.id)}
          />
        ))}
      </ScrollView>
    </SidePanel>
  );
}

const SPEEDS: ReadonlyArray<number> = [0.5, 0.75, 1, 1.25, 1.5, 2];

/** `1×`, `1.25×`. */
export const speedLabel = (rate: number): string => `${String(rate)}×`;

/** Playback speed, as rows like Playback Quality's. */
export function SpeedPanel({
  rate,
  onRate,
  onClose,
}: {
  readonly rate: number;
  readonly onRate: (rate: number) => void;
  readonly onClose: () => void;
}) {
  return (
    <SidePanel title="Playback Speed" widthClassName="w-100" onClose={onClose}>
      <ScrollView contentContainerClassName="gap-2">
        {SPEEDS.map((speed) => (
          <ChoiceRow
            key={speed}
            label={speedLabel(speed)}
            selected={speed === rate}
            onPress={() => onRate(speed)}
          />
        ))}
      </ScrollView>
    </SidePanel>
  );
}

/** F04: the season's episodes, the one playing marked. */
export function EpisodesPanel({
  title,
  episodes,
  playingId,
  stillUrl,
  onEpisode,
  onClose,
}: {
  readonly title: string;
  readonly episodes: ReadonlyArray<PlayerEpisode>;
  readonly playingId: string;
  readonly stillUrl: (episode: PlayerEpisode) => string | undefined;
  readonly onEpisode: (episode: PlayerEpisode) => void;
  readonly onClose: () => void;
}) {
  return (
    <SidePanel title={title} widthClassName="w-117.5" onClose={onClose}>
      <FlatList
        data={episodes}
        keyExtractor={(episode) => episode.id}
        contentContainerClassName="gap-4"
        initialScrollIndex={Math.max(
          0,
          episodes.findIndex((episode) => episode.id === playingId),
        )}
        getItemLayout={(_data, index) => ({ length: 92, offset: 92 * index, index })}
        renderItem={({ item }) => {
          const playing = item.id === playingId;
          const runtime = item.runtimeMs === null ? null : formatRuntime(item.runtimeMs);
          const detail = [runtime, playing ? "Playing" : null].filter((part) => part !== null);
          const still = stillUrl(item);

          return (
            <Pressable
              onPress={() => onEpisode(item)}
              disabled={playing || !item.available}
              accessibilityRole="button"
              accessibilityLabel={`${String(item.episodeNumber)}. ${item.name}`}
              accessibilityState={{ selected: playing, disabled: !item.available }}
              className={`h-19 flex-row items-center gap-3 active:opacity-60 ${item.available ? "" : "opacity-40"}`}
            >
              <View className="h-19 w-32 overflow-hidden rounded-control bg-dark-surface">
                {still === undefined ? null : (
                  <Image source={{ uri: still }} contentFit="cover" className="absolute inset-0" />
                )}
                <View className="absolute bottom-2 left-2">
                  <Icon icon={Play} tone="onMedia" size="inline" filled />
                </View>
              </View>
              <View className="flex-1 gap-1">
                <Text variant="labelStrong" tone="onMedia" numberOfLines={1}>
                  {`${String(item.episodeNumber)}. ${item.name}`}
                </Text>
                {detail.length === 0 ? null : (
                  <Text variant="meta" tone="darkMuted" numberOfLines={1}>
                    {detail.join(" · ")}
                  </Text>
                )}
              </View>
            </Pressable>
          );
        }}
      />
    </SidePanel>
  );
}

/** F05: the file's chapters, each starting playback there. */
export function ChaptersPanel({
  chapters,
  onChapter,
  onClose,
}: {
  readonly chapters: ReadonlyArray<ChapterRow>;
  readonly onChapter: (chapter: ChapterRow) => void;
  readonly onClose: () => void;
}) {
  return (
    <SidePanel title="Chapters" widthClassName="w-110" onClose={onClose}>
      <ScrollView contentContainerClassName="gap-4">
        {chapters.map((chapter) => (
          <DetailRow
            key={`${String(chapter.startSeconds)}-${chapter.title}`}
            leading={<Icon icon={Play} tone="onMedia" size="inline" filled />}
            label={chapter.title}
            detail={formatClock(chapter.startSeconds)}
            onPress={() => onChapter(chapter)}
          />
        ))}
      </ScrollView>
    </SidePanel>
  );
}

/** F09 and F13: why playback stopped, and the ways on. */
export function ProblemPanel({
  title,
  description,
  primary,
  secondary,
  onClose,
}: {
  readonly title: string;
  readonly description: string;
  /** The main way on; `retry` draws the retry arrow before its label. */
  readonly primary: {
    readonly label: string;
    readonly retry: boolean;
    readonly onPress: () => void;
  };
  readonly secondary: { readonly label: string; readonly onPress: () => void } | null;
  readonly onClose: () => void;
}) {
  return (
    <SidePanel title={title} widthClassName="w-105" onClose={onClose}>
      <Text tone="darkMuted">{description}</Text>
      <View className="h-4" />
      {primary.retry ? (
        <Button label={primary.label} icon={RotateCcw} onPress={primary.onPress} />
      ) : (
        <Button label={primary.label} onPress={primary.onPress} />
      )}
      {secondary === null ? null : (
        <Button label={secondary.label} variant="onDark" onPress={secondary.onPress} />
      )}
    </SidePanel>
  );
}

/**
 * "Are you still watching?", over the paused player in place of autoplay's next episode. Closing
 * the panel keeps watching too, since someone is there to touch it; only I'm Done leaves.
 */
export function StillWatchingPanel({
  onContinue,
  onDone,
}: {
  readonly onContinue: () => void;
  readonly onDone: () => void;
}) {
  return (
    <SidePanel title="Are you still watching?" widthClassName="w-105" onClose={onContinue}>
      <Button label="Continue Watching" onPress={onContinue} />
      <Button label="I'm Done" variant="onDark" onPress={onDone} />
    </SidePanel>
  );
}
