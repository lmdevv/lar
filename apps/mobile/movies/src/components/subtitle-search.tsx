import { Versions, type Playback } from "@lar-media/sdk/effect";
import { useSubtitleSearch } from "@lar-media/sdk/react";
import { useState } from "react";
import { Modal, ScrollView, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import type { MediaFileId, MediaVersion } from "@/lib/catalog";
import { useThemeColor } from "@/lib/theme-color";
import { useMediaServer } from "@/session/media-server";
import { Button } from "./ui/button";
import { TextField } from "./ui/text-field";
import { Text } from "./ui/text";
import { defaultVersion } from "./title/title-model";

type Target =
  | { readonly versions: ReadonlyArray<MediaVersion> }
  | { readonly fileId: MediaFileId; readonly onChange: (change: Playback.SubtitleChange) => void };

/** Lets the viewer pick an edition on a detail page. The player always uses its active file. */
export function SubtitleSearch(target: Target) {
  const backgroundColor = useThemeColor("--color-bg");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<MediaFileId | null>(null);
  const versions = "versions" in target ? target.versions : [];

  const fileId =
    "fileId" in target
      ? target.fileId
      : (versions.find((v) => v.id === selected) ?? defaultVersion(versions))?.id;

  if (fileId === undefined) return null;

  return (
    <>
      <Button
        label="Find subtitles"
        variant={"fileId" in target ? "onDark" : "secondary"}
        onPress={() => setOpen(true)}
      />
      <Modal
        visible={open}
        onRequestClose={() => setOpen(false)}
        supportedOrientations={["portrait", "landscape"]}
      >
        <SafeAreaProvider style={{ backgroundColor }}>
          <SafeAreaView style={{ flex: 1 }}>
            <View className="flex-row items-center justify-between px-5">
              <Text variant="heading">OpenSubtitles</Text>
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

function SearchResults({
  fileId,
  onChange,
}: {
  readonly fileId: MediaFileId;
  readonly onChange: (change: Playback.SubtitleChange) => void;
}) {
  const state = useSubtitleSearch(useMediaServer(), fileId, onChange);

  return (
    <>
      <TextField
        label="Language code (optional)"
        placeholder="en, fr…"
        value={state.language}
        maxLength={6}
        autoCapitalize="none"
        onChangeText={state.setLanguage}
        error={state.error}
      />
      <Button label="Search" busy={state.busy} onPress={() => void state.search()} />
      {state.empty ? <Text>No matches found.</Text> : null}
      {state.rows.map((track) => (
        <View key={track.providerId} className="gap-2">
          <Text>
            {track.language.toUpperCase()} · {track.title}
            {track.hearingImpaired ? " · SDH" : ""}
          </Text>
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
