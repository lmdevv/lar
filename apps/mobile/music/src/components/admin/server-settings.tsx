import { useReleaseNotice } from "@lar-media/mobile-core/release-notice";
import { router } from "expo-router";
import { Check, CircleArrowUp, FileText, ListOrdered, Monitor } from "lucide-react-native";
import { useState } from "react";
import { Linking, View } from "react-native";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Page } from "@/components/ui/page";
import { Row, RowChevron } from "@/components/ui/row";
import { SectionHeader } from "@/components/ui/section-header";
import { Switch } from "@/components/ui/switch";
import { Text } from "@/components/ui/text";
import { hostOf } from "@/lib/links";
import { useMusic, useRead } from "@/lib/platform";
import { useConnection } from "@/session/connection";

import { Failure } from "@/components/settings/failure";
import { useAction } from "@/components/settings/use-action";

function SettingSwitch({
  title,
  body,
  value,
  disabled,
  onValueChange,
}: {
  readonly title: string;
  readonly body: string;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onValueChange: (value: boolean) => void;
}) {
  return (
    <View className="min-h-ios-72 flex-row items-center gap-4 border-b border-border py-3">
      <View className="flex-1 gap-1">
        <Text variant="bodyMedium">{title}</Text>
        <Text variant="secondary" tone="muted">
          {body}
        </Text>
      </View>
      <Switch label={title} value={value} onValueChange={onValueChange} disabled={disabled} />
    </View>
  );
}

/** A newer Lar release the server found: its notes, its upgrade steps, and the pin for this install. */
function ReleaseNotice() {
  const notice = useReleaseNotice();

  if (notice === null) return null;

  return (
    <>
      <SectionHeader title="Update" />
      <Row
        leading={{ kind: "icon", icon: CircleArrowUp, tone: "muted" }}
        title={`Lar ${notice.release} is available`}
      />
      <Row
        leading={{ kind: "icon", icon: FileText, tone: "muted" }}
        title="Release notes"
        trailing={<RowChevron />}
        onPress={() => void Linking.openURL(notice.notesUrl)}
      />
      <Row
        leading={{ kind: "icon", icon: ListOrdered, tone: "muted" }}
        title="Upgrade steps"
        trailing={<RowChevron />}
        onPress={() => void Linking.openURL(notice.stepsUrl)}
      />
      {notice.pin === null ? null : (
        <View className="py-3">
          <Text variant="mono" selectable>
            {notice.pin}
          </Text>
        </View>
      )}
    </>
  );
}

export function ServerSettingsForm() {
  const { mediaUrl } = useConnection();
  const music = useMusic();
  const settings = useRead(music.lyrics.status, {});
  const artworkSettings = useRead(music.artists.artworkStatus, {});
  const action = useAction();
  const [remote, setRemote] = useState<boolean | null>(null);
  const [artworkRemote, setArtworkRemote] = useState<boolean | null>(null);
  const host = hostOf(mediaUrl);

  const save = () =>
    action.run(async () => {
      if (settings !== undefined && remote !== null && remote !== settings.remote) {
        await music.lyrics.configure({ remote });
      }

      if (
        artworkSettings !== undefined &&
        artworkRemote !== null &&
        artworkRemote !== artworkSettings.remote
      ) {
        await music.artists.configureArtwork({ remote: artworkRemote });
      }

      router.back();
    });

  const loading = settings === undefined || artworkSettings === undefined;
  const busy = loading || action.pending;

  return (
    <Page
      title="Server settings"
      bottom="plain"
      trailing={<IconButton icon={Check} label="Save settings" onPress={save} />}
    >
      <Row
        leading={{ kind: "icon", icon: Monitor, tone: "muted" }}
        title={host}
        subtitle="Self-hosted"
      />
      <ReleaseNotice />
      <SectionHeader title="Lyrics" />
      <SettingSwitch
        title="Look up lyrics online"
        body="Sends the title, artist, album, and length of songs without lyrics to LRCLIB."
        value={remote ?? settings?.remote ?? false}
        disabled={busy}
        onValueChange={setRemote}
      />
      <SectionHeader title="Artist artwork" />
      <SettingSwitch
        title="Look up artist artwork online"
        body="Fetches artist portraits and banners from online music databases."
        value={artworkRemote ?? artworkSettings?.remote ?? false}
        disabled={busy}
        onValueChange={setArtworkRemote}
      />
      <View className="pt-6">
        <Button
          label="Save settings"
          pendingLabel="Saving…"
          pending={action.pending}
          disabled={loading}
          onPress={save}
        />
      </View>
      <Failure message={action.failure} />
    </Page>
  );
}
