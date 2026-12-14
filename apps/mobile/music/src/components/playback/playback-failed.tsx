import { displayHost } from "@lar-media/mobile-core/server";
import { router } from "expo-router";
import { Server } from "lucide-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { SheetLayout } from "@/components/ui/sheet-layout";
import { Text } from "@/components/ui/text";
import { useConnection } from "@/session/connection";
import { usePlayer, usePlayerActions } from "@/player";

/** The failure sheet over Now Playing. */
export function PlaybackFailed() {
  const { status, error, mediaOnline, queue, index, repeat } = usePlayer();
  const { retry, next } = usePlayerActions();
  const { mediaUrl } = useConnection();
  const [retrying, setRetrying] = useState(false);

  if (retrying && status === "failed") setRetrying(false);

  useEffect(() => {
    if (retrying && (status === "playing" || status === "paused")) router.back();
  }, [retrying, status]);

  const heading = mediaOnline
    ? { title: "Couldn't play this song" }
    : {
        title: "Music is taking a moment",
        subtitle: "The media service isn’t responding. Your queue and place are saved.",
      };

  const canSkip =
    mediaOnline && (index < queue.length - 1 || (repeat === "all" && queue.length > 1));

  return (
    <SheetLayout {...heading}>
      {mediaOnline ? null : (
        <Notice
          icon={Server}
          title={`${displayHost(mediaUrl)} is connected`}
          body="Library browsing still works. Playback will return when the media service is available."
        />
      )}
      {error === null ? null : (
        <Text variant="secondary" tone="muted" className="pt-3" accessibilityLiveRegion="polite">
          {error}
        </Text>
      )}
      <View className="flex-row gap-3 pt-mobile-edge">
        <Button
          label="Try again"
          pendingLabel="Trying…"
          pending={retrying}
          className="flex-1"
          onPress={() => {
            setRetrying(true);
            retry();
          }}
        />
        {canSkip ? (
          <Button
            label="Skip to next"
            variant="secondary"
            className="flex-1"
            onPress={() => {
              void next();
              router.back();
            }}
          />
        ) : (
          <Button
            label="Browse music"
            variant="secondary"
            className="flex-1"
            onPress={() => {
              router.dismissAll();
              router.back();
              router.navigate("/(app)/(tabs)/(library)");
            }}
          />
        )}
      </View>
    </SheetLayout>
  );
}
