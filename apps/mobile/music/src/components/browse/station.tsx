import { type useRadioLibrary, useBroadcast, type SavedStation } from "@lar-media/player/radio";
import { requireNativeModule } from "expo";
import { File } from "expo-file-system";
import { AudioLines, Ellipsis, Heart } from "lucide-react-native";
import { useState } from "react";
import { ActionSheetIOS, Alert, Pressable, ScrollView, View } from "react-native";

import { StationArt } from "@/components/playback/live-radio";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { IconButton } from "@/components/ui/icon-button";
import { Page } from "@/components/ui/page";
import { Text } from "@/components/ui/text";
import type { ChipGroupProps } from "@/components/ui/chip";

/** Radio and Search share the same inline filter strip at every text size. */
export function StationTabs<Value extends string>({
  label,
  value,
  options,
  onChange,
}: ChipGroupProps<Value>) {
  return (
    <View className="min-w-0 border-b border-border">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        accessibilityRole="tablist"
        accessibilityLabel={label}
        contentContainerClassName="grow items-center gap-5"
      >
        {options.map((option) => {
          const selected = option.value === value;

          return (
            <Pressable
              key={option.value}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => onChange(option.value)}
              className={`min-h-hit-target justify-center border-b-2 active:opacity-60 ${selected ? "border-accent" : "border-transparent"}`}
            >
              <Text
                variant={selected ? "label" : "calloutMedium"}
                tone={selected ? "default" : "muted"}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

type Library = ReturnType<typeof useRadioLibrary>;

/** Edit an existing station without exposing its source URL, or add one. */
export function StationEditor({
  library,
  station,
  close,
}: {
  readonly library: Library;
  readonly station: SavedStation | null;
  readonly close: () => void;
}) {
  const [name, setName] = useState(station?.name ?? "");
  const [url, setUrl] = useState("");
  const [artwork, setArtwork] = useState<string | null | undefined>();
  const [upload, setUpload] = useState<"idle" | "reading" | "invalid">("idle");
  const cover = artwork === undefined ? (station?.artUrl ?? null) : artwork;
  const reading = upload === "reading";

  const pickArtwork = async () => {
    setUpload("reading");

    try {
      const picked = await File.pickFileAsync({ mimeTypes: ["image/jpeg", "image/png"] });

      if (!picked.canceled) {
        const processor = requireNativeModule<{ dataURL: (uri: string) => Promise<string> }>(
          "StationArtwork",
        );

        setArtwork(await processor.dataURL(picked.result.uri));
      }

      setUpload("idle");
    } catch {
      setUpload("invalid");
    }
  };

  return (
    <Page title={station ? "Edit station" : "Add station"} onBack={close}>
      <Field label="Station name" maxLength={120} value={name} onChangeText={setName} />
      <Field
        label="Stream URL"
        keyboardType="url"
        autoCapitalize="none"
        placeholder="https://"
        value={url}
        onChangeText={setUrl}
        helper={
          station
            ? "Leave blank to keep the current stream."
            : "Enter an HTTP or HTTPS stream, M3U or PLS playlist."
        }
      />
      <View className="gap-3 pt-5">
        <View className="flex-row items-center gap-3">
          <StationArt
            url={cover}
            stationuuid={url.trim() ? null : (station?.stationuuid ?? null)}
            name={name}
          />
          <Button
            className="flex-1"
            label="Choose artwork"
            variant="secondary"
            pending={reading}
            pendingLabel="Preparing artwork…"
            disabled={library.busy}
            onPress={() => void pickArtwork()}
          />
        </View>
        {upload === "invalid" ? (
          <Text accessibilityRole="alert" tone="danger">
            Couldn’t open artwork. Choose a readable PNG or JPEG.
          </Text>
        ) : (
          <Text variant="secondary" tone="muted">
            PNG or JPEG. We’ll crop and resize it to a square.
          </Text>
        )}
        {cover !== null ? (
          <Button
            variant="secondary"
            label="Remove artwork"
            disabled={reading || library.busy}
            onPress={() => {
              setArtwork(null);
              setUpload("idle");
            }}
          />
        ) : null}
        {library.error !== null ? (
          <Text accessibilityRole="alert" tone="danger">
            {library.error}
          </Text>
        ) : null}
        <Button
          label="Save station"
          pending={library.busy}
          disabled={reading || !name.trim() || (!station && !url.trim())}
          onPress={() =>
            void library.submit(station, name, url, artwork).then((saved) => {
              if (saved) close();

              return saved;
            })
          }
        />
        <Button label="Cancel" variant="secondary" onPress={close} />
      </View>
    </Page>
  );
}

/** Stations from the library and search results expose the same permitted actions. */
export function StationRow({
  grid = false,
  station,
  library,
  edit,
}: {
  readonly station: SavedStation;
  readonly library: Library;
  readonly edit: () => void;
  readonly grid?: boolean;
}) {
  const live = useBroadcast();
  const current = live?.station.id === station.id ? live : null;
  const playing = current?.canPause === true;

  const actions = [
    { title: "Edit station", run: edit },
    ...(station.ownerId === library.userId
      ? [
          { title: "Household can listen", run: () => library.share(station, "view") },
          { title: "Household can edit", run: () => library.share(station, "edit") },
          ...(station.shared
            ? [{ title: "Make private", run: () => library.share(station, "private") }]
            : []),
        ]
      : []),
    {
      title: "Remove station",
      run: () =>
        Alert.alert("Remove " + station.name + "?", undefined, [
          { text: "Cancel", style: "cancel" },
          { text: "Remove", style: "destructive", onPress: () => void library.remove(station) },
        ]),
    },
  ];

  const favorite = (
    <IconButton
      size="inline"
      label={(station.favorite ? "Unfavorite " : "Favorite ") + station.name}
      icon={Heart}
      filled={station.favorite}
      tone={station.favorite ? "accent" : "muted"}
      className={grid ? "bg-canvas/95" : ""}
      onPress={() => void library.favorite(station)}
    />
  );

  const manage =
    library.canManage && station.canEdit ? (
      <IconButton
        size="inline"
        label={"Manage " + station.name}
        icon={Ellipsis}
        onPress={() =>
          ActionSheetIOS.showActionSheetWithOptions(
            {
              title: station.name,
              options: [...actions.map((action) => action.title), "Cancel"],
              cancelButtonIndex: actions.length,
              destructiveButtonIndex: actions.length - 1,
            },
            (index) => actions[index]?.run(),
          )
        }
      />
    ) : null;

  const detail =
    current?.status === "playing"
      ? current.title === null
        ? "Live"
        : "Live · " + current.title
      : station.shared
        ? "Household"
        : "Private";

  return (
    <View
      className={grid ? "min-w-0" : "min-h-ios-72 flex-row items-center border-b border-border"}
    >
      <Pressable
        className={
          grid
            ? "gap-2 active:opacity-60"
            : "min-w-0 flex-1 flex-row items-center gap-3 py-3 active:opacity-60"
        }
        accessibilityRole="button"
        accessibilityLabel={(playing ? "Pause " : "Play ") + station.name}
        accessibilityHint={detail}
        onPress={() => (current === null ? library.tune(station) : void current.toggle())}
      >
        <StationArt
          url={station.artUrl}
          stationuuid={station.stationuuid}
          size={grid ? "grid" : "row"}
          name={station.name}
        />
        <View className={grid ? (manage === null ? "" : "pr-hit-target") : "min-w-0 flex-1"}>
          <View className="flex-row items-center gap-1">
            <Text variant={grid ? "label" : "bodyStrong"} numberOfLines={1} className="shrink">
              {station.name}
            </Text>
            {playing ? <Icon icon={AudioLines} tone="accent" size="meta" /> : null}
          </View>
          <Text variant="secondary" numberOfLines={1} tone={playing ? "accent" : "muted"}>
            {detail}
          </Text>
        </View>
      </Pressable>
      {grid ? <View className="absolute right-1 top-1">{favorite}</View> : favorite}
      {grid ? <View className="absolute bottom-0 right-0">{manage}</View> : manage}
    </View>
  );
}
