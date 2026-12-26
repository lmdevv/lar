import type { TrackId } from "@lar-media/music-core/models";
import type { Playlist } from "@lar-media/music-core/models";
import { canEditPlaylistItems } from "@/lib/capabilities";
import { router } from "expo-router";
import { Link, Lock, Plus, Share, Users } from "lucide-react-native";
import { View } from "react-native";

import { DetailHeader } from "@/components/browse/detail-header";
import { Artwork } from "@/components/ui/artwork";
import { Icon } from "@/components/ui/icon";
import { IconButton } from "@/components/ui/icon-button";
import { Notice } from "@/components/ui/notice";
import { Row } from "@/components/ui/row";
import { Text } from "@/components/ui/text";
import {
  accessLine,
  playlistMeta,
  playlistReach,
  reachLabel,
  sharedByLine,
} from "@lar-media/music-core/playlist-format";

import { PlayButtons } from "./play-buttons";
import type { PlayButtonsProps } from "./play-buttons";

const REACH_ICONS = { private: Lock, people: Users, link: Link } as const;

/** Opens the page that adds songs to a playlist. */
export const openAddSongs = (playlist: Pick<Playlist, "id">): void =>
  router.push({ pathname: "/playlist/[id]/add", params: { id: playlist.id } });

/** While the page draws a pressed row's card: its controls show muted and ignore presses. */
const PENDING = { disabled: true, accessibilityState: { disabled: true, busy: true } } as const;

function ReachRow({
  playlist,
  canShare,
  pending,
  className,
}: {
  readonly playlist: Playlist;
  readonly canShare: boolean;
  readonly pending: boolean;
  readonly className?: string;
}) {
  const reach = playlistReach(playlist);
  const wait = pending ? { ...PENDING, className: "opacity-muted" } : {};

  return (
    <View className={`flex-row items-center gap-2 ${className ?? ""}`}>
      <Icon icon={REACH_ICONS[reach]} tone="muted" size="meta" />
      <Text variant="secondary" tone="muted" className="flex-1">
        {reachLabel(reach)}
      </Text>
      {canShare ? (
        <IconButton
          icon={Share}
          label="Sharing"
          onPress={() =>
            router.push({ pathname: "/playlist/[id]/share", params: { id: playlist.id } })
          }
          {...wait}
        />
      ) : null}
      <IconButton icon={Plus} label="Add songs" onPress={() => openAddSongs(playlist)} {...wait} />
    </View>
  );
}

/**
 * C02's hero, privacy row, and Play and Shuffle; Share shows only to people who may share. While
 * `pending`, the page draws a pressed row's card: the name is busy and every control waits.
 */
export function OwnerHeader({
  playlist,
  canShare,
  trackIds,
  tablet,
  pending = false,
}: {
  readonly playlist: Playlist;
  readonly canShare: boolean;
  readonly trackIds: ReadonlyArray<TrackId>;
  /** The iPad's header, which carries the name; the page leaves it out of the bar to match. */
  readonly tablet: boolean;
  readonly pending?: boolean;
}) {
  const art = playlist.artUrls[0] ?? null;
  const meta = playlistMeta(playlist.trackCount, playlist.durationMs);

  if (tablet) {
    return (
      <DetailHeader
        art={{ url: art }}
        facts={meta}
        title={playlist.name}
        busy={pending}
        actions={
          <>
            <ReachRow playlist={playlist} canShare={canShare} pending={pending} />
            <PlayButtons
              trackIds={trackIds}
              second={{ kind: "shuffle" }}
              pending={pending}
              width="natural"
            />
          </>
        }
      >
        {playlist.description === null ? null : (
          <Text variant="body" tone="muted" numberOfLines={3}>
            {playlist.description}
          </Text>
        )}
      </DetailHeader>
    );
  }

  return (
    <>
      <View className="flex-row items-center gap-4 pb-4">
        <Artwork url={art} className="size-ios-128 rounded-lg" />
        <View className="min-w-0 flex-1 gap-2">
          <Text
            variant="title"
            numberOfLines={2}
            accessibilityRole="header"
            accessibilityState={{ busy: pending }}
          >
            {playlist.name}
          </Text>
          {playlist.description === null ? null : (
            <Text variant="callout" tone="muted" numberOfLines={3}>
              {playlist.description}
            </Text>
          )}
          <Text variant="mono" tone="muted">
            {meta}
          </Text>
        </View>
      </View>
      <ReachRow playlist={playlist} canShare={canShare} pending={pending} className="pb-4" />
      <PlayButtons
        trackIds={trackIds}
        second={{ kind: "shuffle" }}
        pending={pending}
        className="pb-3"
      />
    </>
  );
}

function AccessNotice({ playlist }: { readonly playlist: Playlist }) {
  const ownerName = playlist.owner?.name ?? "The owner";

  return playlist.access === "collaborator" ? (
    <Notice
      icon={Users}
      title="Build it together"
      body={`You can add, remove, and reorder songs. ${ownerName} manages sharing.`}
    />
  ) : (
    <Notice
      icon={Users}
      title="Listen along"
      body={`You can play this playlist. ${ownerName} chooses its songs.`}
    />
  );
}

/**
 * C11's owner row, the note on what the viewer may do, and Play beside Shuffle or Add songs. While
 * `pending`, the page draws a pressed row's card and Play and its partner wait.
 */
export function SharedHeader({
  playlist,
  trackIds,
  tablet,
  pending = false,
}: {
  readonly playlist: Playlist;
  readonly trackIds: ReadonlyArray<TrackId>;
  /** The iPad's header, which carries the name; the page leaves it out of the bar to match. */
  readonly tablet: boolean;
  readonly pending?: boolean;
}) {
  const art = playlist.artUrls[0] ?? null;

  const second: PlayButtonsProps["second"] = canEditPlaylistItems(playlist.access)
    ? { kind: "add", onPress: () => openAddSongs(playlist) }
    : { kind: "shuffle" };

  if (tablet) {
    return (
      <DetailHeader
        art={{ url: art }}
        facts={playlistMeta(playlist.trackCount, playlist.durationMs)}
        title={playlist.name}
        busy={pending}
        actions={
          <>
            <AccessNotice playlist={playlist} />
            <PlayButtons trackIds={trackIds} second={second} pending={pending} width="natural" />
          </>
        }
      >
        <Text variant="subtitle">{sharedByLine(playlist.owner)}</Text>
        <Text variant="callout" tone="muted">
          {accessLine(playlist.access)}
        </Text>
      </DetailHeader>
    );
  }

  return (
    <>
      <Row
        title={sharedByLine(playlist.owner)}
        subtitle={accessLine(playlist.access)}
        leading={{ kind: "art", url: art }}
      />
      <View className="pt-3">
        <AccessNotice playlist={playlist} />
      </View>
      <PlayButtons trackIds={trackIds} second={second} pending={pending} className="py-4" />
    </>
  );
}
