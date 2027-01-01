import { Versions, type Playback } from "@lar-media/sdk/effect";
import {
  personalizedSubtitleLanguagePills,
  resolveSubtitleLanguage,
  subtitleLanguageName,
  usePlatform,
  usePlatformQuery,
  useSubtitleSearch,
} from "@lar-media/sdk/react";
import type { SavedSubtitleRow, SubtitleSearchState } from "@lar-media/sdk/react";
import { Search } from "lucide-react-native";
import { useState } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import type { MediaFileId, MediaVersion } from "@/lib/catalog";
import { useThemeColor } from "@/lib/theme-color";
import { useMediaServer } from "@/session/media-server";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";
import { TextField } from "./ui/text-field";
import { Text } from "./ui/text";
import { defaultVersion } from "./title/title-model";

type Target =
  | { readonly versions: ReadonlyArray<MediaVersion> }
  | {
      readonly fileId: MediaFileId;
      readonly compact?: boolean | undefined;
      readonly compactFill?: boolean | undefined;
      readonly label?: string | undefined;
      readonly onChange: (change: Playback.SubtitleChange) => void;
    };

/** Lets the viewer pick an edition on a detail page. The player always uses its active file. */
export function SubtitleSearch(target: Target) {
  const platform = usePlatform();
  const backgroundColor = useThemeColor("--color-bg");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<MediaFileId | null>(null);
  const versions = "versions" in target ? target.versions : [];

  const fileId =
    "fileId" in target
      ? target.fileId
      : (versions.find((v) => v.id === selected) ?? defaultVersion(versions))?.id;

  const list = usePlatformQuery(
    platform.movies.files.subtitles,
    ...(fileId === undefined ? (["skip"] as const) : ([{ fileId }] as const)),
  );

  if (fileId === undefined || list.status !== "success" || !list.data.canEdit) return null;

  const compact = "compact" in target && target.compact === true;
  const compactFill = "compactFill" in target ? target.compactFill !== false : true;
  const triggerLabel = "label" in target && target.label !== undefined ? target.label : "Find";

  return (
    <>
      {compact ? (
        <Pressable
          onPress={() => setOpen(true)}
          hitSlop={4}
          accessibilityRole="button"
          accessibilityLabel="Find subtitles"
          className={`h-9 flex-row items-center justify-center gap-1 rounded-control border border-dark-hairline bg-dark-text/6 px-2 active:opacity-70 ${
            compactFill ? "flex-1" : "shrink-0"
          }`}
        >
          <Icon icon={Search} tone="onMedia" size="caption" />
          <Text variant="label" tone="onMedia" numberOfLines={1} className="shrink">
            {triggerLabel}
          </Text>
        </Pressable>
      ) : (
        <Button
          label="Find subtitles"
          variant={"fileId" in target ? "onDark" : "secondary"}
          onPress={() => setOpen(true)}
        />
      )}
      <Modal
        visible={open}
        onRequestClose={() => setOpen(false)}
        supportedOrientations={["portrait", "landscape"]}
      >
        <SafeAreaProvider style={{ backgroundColor }}>
          <SafeAreaView style={{ flex: 1 }}>
            <View className="flex-row items-center justify-between px-5">
              <Text variant="heading">Find subtitles</Text>
              <Button label="Done" variant="plain" onPress={() => setOpen(false)} />
            </View>
            <ScrollView contentContainerClassName="gap-4 p-5" keyboardShouldPersistTaps="handled">
              {versions.length > 1
                ? versions.map((version) => (
                    <Button
                      key={version.id}
                      variant={version.id === fileId ? "primary" : "secondary"}
                      label={Versions.label(version)}
                      onPress={() => setSelected(version.id)}
                    />
                  ))
                : null}
              {open ? (
                <SearchResults
                  key={fileId}
                  fileId={fileId}
                  onChange={(change) => {
                    if ("onChange" in target) {
                      target.onChange(change);

                      if ("track" in change) setOpen(false);
                    }
                  }}
                />
              ) : null}
            </ScrollView>
          </SafeAreaView>
        </SafeAreaProvider>
      </Modal>
    </>
  );
}

const TIMING_LABELS = {
  fits: "",
  pending: " · Syncing",
  synced: " · Synced",
  original: " · Original timing",
  unproven: " · No sync found",
} as const;

/** Switches a saved subtitle between its synced and its original timing, or asks for a sync. */
function TimingButton({
  track,
  state,
}: {
  readonly track: SavedSubtitleRow;
  readonly state: SubtitleSearchState;
}) {
  const timing = track.timing?.state;

  if (timing === "pending" || timing === "fits") return null;

  const to = NEXT_TIMING[timing ?? "unproven"];

  return (
    <Button
      disabled={state.busy}
      label={TIMING_ACTIONS[to]}
      variant="secondary"
      onPress={() => void state.setTiming(track.id, to)}
    />
  );
}

/** What the button asks for while a subtitle is timed as the key says. */
const NEXT_TIMING = { synced: "original", original: "synced", unproven: "check" } as const;

const TIMING_ACTIONS = {
  check: "Sync",
  synced: "Use synced timing",
  original: "Use original timing",
} as const;

function SearchResults({
  fileId,
  onChange,
}: {
  readonly fileId: MediaFileId;
  readonly onChange: (change: Playback.SubtitleChange) => void;
}) {
  const state = useSubtitleSearch(useMediaServer(), fileId, onChange);

  const pills = personalizedSubtitleLanguagePills({
    recent: state.recentLanguages,
    saved: state.savedRows.map((row) => row.language),
    query: state.language,
    limit: 6,
  });

  const pendingResolved =
    state.pending?.kind === "search" ? resolveSubtitleLanguage(state.language) : null;

  const activeCode = state.searched
    ? state.searchedLanguage
    : pendingResolved?.ok === true
      ? pendingResolved.code
      : null;

  return (
    <>
      <TextField
        label="Language (optional)"
        placeholder="English, Spanish, en…"
        value={state.language}
        autoCapitalize="none"
        onChangeText={state.setLanguage}
        error={state.error}
      />
      {pills.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="gap-2"
        >
          {pills.map((pill) => {
            const active = activeCode === pill.code;

            return (
              <Pressable
                key={pill.code || "all"}
                accessibilityRole="button"
                accessibilityState={{ selected: active, disabled: state.busy }}
                disabled={state.busy}
                onPress={() => void state.search(pill.code)}
                className={`rounded-pill border px-3.5 py-2 ${
                  active ? "border-text bg-surface-raised" : "border-hairline bg-surface"
                } ${state.busy ? "opacity-40" : ""}`}
              >
                <Text variant="label" tone={active ? "default" : "muted"}>
                  {pill.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
      <Button label="Search" busy={state.busy} onPress={() => void state.search()} />
      {state.empty ? <Text>No matches found.</Text> : null}
      {state.rows.map((track) => (
        <View key={track.providerId} className="gap-2">
          <Text>
            {subtitleLanguageName(track.language)} · {track.title}
            {track.hearingImpaired ? " · SDH" : ""}
            {track.exact === true ? " · Exact" : ""}
            {track.id === null ? "" : TIMING_LABELS[track.timing?.state ?? "fits"]}
          </Text>
          {track.id !== null && state.canEdit ? <TimingButton track={track} state={state} /> : null}
          {track.id !== null ? (
            state.canEdit ? (
              <Button
                disabled={state.busy}
                label="Remove"
                variant="destructive"
                onPress={() => void state.remove(track.id)}
              />
            ) : (
              <Text>Saved</Text>
            )
          ) : state.canEdit ? (
            <Button
              disabled={state.busy}
              label="Download"
              variant="secondary"
              onPress={() => void state.download(track.providerId)}
            />
          ) : null}
        </View>
      ))}
    </>
  );
}
