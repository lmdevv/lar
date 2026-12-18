import { useAllPages, usePages } from "@lar-media/mobile-core/pages";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { usePlatform } from "@lar-media/sdk/react";
import {
  usePlaylistDetails,
  usePlaylistEntries,
  useVideoPicker,
  useVideoSharing,
} from "@lar-media/sdk/react/video-playlist";
import type { VideoPlaylist } from "@lar-media/sdk/react/video-playlist";
import { router } from "expo-router";
import { ArrowUp, ArrowDown, X, ListVideo } from "lucide-react-native";
import { useState } from "react";
import { ScrollView, View, Pressable } from "react-native";
import { Button } from "@/components/ui/button";
import { ListRow } from "@/components/ui/list-row";
import { IconButton } from "@/components/ui/icon-button";
import { NavHeader } from "@/components/ui/nav-header";
import { Text } from "@/components/ui/text";
import { Screen, READABLE_COLUMN } from "@/components/ui/screen";
import { TextField } from "@/components/ui/text-field";
import { watchHref } from "@/lib/routes";
import { useMe } from "@/session/me";

type Select = (id: VideoPlaylist["playlistId"] | null) => void;

type Target = { readonly playlistId: VideoPlaylist["playlistId"] };

export default function Playlists() {
  const { movies } = usePlatform();
  const lists = useAllPages(movies.playlists.list, (paginationOpts) => ({ paginationOpts }));
  const [selected, select] = useState<VideoPlaylist["playlistId"] | null>(null);
  const [creating, create] = useState(false);
  const editable = useMe().scopes.includes("movies:edit");

  const current =
    lists.status === "ready" ? lists.rows.find((row) => row.playlistId === selected) : undefined;

  const close = () => {
    create(false);
    select(null);
  };

  return (
    <Screen
      header={
        <NavHeader
          title={creating ? "New Playlist" : (current?.name ?? "Playlists")}
          onBack={creating || current !== undefined ? close : () => router.back()}
        />
      }
    >
      <ScrollView
        key={creating ? "new" : (current?.playlistId ?? "list")}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName={`gap-3 px-5 py-4 ${READABLE_COLUMN}`}
      >
        {creating ? (
          <Details
            playlist={undefined}
            done={(id) => {
              create(false);
              select(id);
            }}
            cancel={close}
          />
        ) : current === undefined ? (
          <>
            {editable ? <Button label="New Playlist" onPress={() => create(true)} /> : null}
            {lists.status === "failed" ? <Text tone="danger">{lists.message}</Text> : null}
            {lists.status === "loading" ? <Text>Loading…</Text> : null}
            {lists.status === "ready" &&
              lists.rows.map((row) => (
                <ListRow
                  key={row.playlistId}
                  icon={ListVideo}
                  title={row.name}
                  subtitle={row.description ?? undefined}
                  detail={row.access}
                  onPress={() => select(row.playlistId)}
                />
              ))}
          </>
        ) : (
          <Playlist playlist={current} editable={editable} select={select} />
        )}
      </ScrollView>
    </Screen>
  );
}

function Details({
  playlist,
  done,
  cancel,
}: {
  readonly playlist: VideoPlaylist | undefined;
  readonly done: Select;
  readonly cancel: () => void;
}) {
  const draft = usePlaylistDetails(playlist, done);

  return (
    <>
      {draft.deleting ? (
        <Text>Delete “{playlist?.name}”? The videos stay in your library.</Text>
      ) : (
        <>
          <TextField label="Name" value={draft.name} maxLength={120} onChangeText={draft.setName} />
          <TextField
            label="Description"
            value={draft.description}
            maxLength={500}
            onChangeText={draft.setDescription}
          />
        </>
      )}
      {draft.failure === null ? null : <Text tone="danger">{describeFailure(draft.failure)}</Text>}
      <Button
        busy={draft.busy}
        disabled={draft.name.trim() === ""}
        label={draft.deleting ? "Confirm Deletion" : playlist === undefined ? "Create" : "Save"}
        onPress={draft.save}
      />
      <Button variant="secondary" onPress={cancel} label="Cancel" />
      {playlist !== undefined && !draft.deleting ? (
        <Button
          variant="destructive"
          onPress={() => draft.setDeleting(true)}
          label="Delete Playlist"
        />
      ) : null}
    </>
  );
}

function Playlist({
  playlist,
  editable,
  select,
}: {
  readonly playlist: VideoPlaylist;
  readonly editable: boolean;
  readonly select: Select;
}) {
  const { movies } = usePlatform();
  const { playlistId } = playlist;

  const list = usePages(movies.playlists.items, (paginationOpts) => ({
    playlistId,
    paginationOpts,
  }));

  const rows = list.status === "ready" ? list.rows : [];
  const next = list.status === "ready" ? list.next : null;
  const edits = usePlaylistEntries(playlist, rows);
  const [panel, setPanel] = useState<"edit" | "share" | "add" | null>(null);
  const owner = editable && playlist.access === "owner";
  const edit = editable && playlist.access !== "viewer";

  if (owner && panel === "edit")
    return (
      <Details
        playlist={playlist}
        done={(id) => {
          setPanel(null);
          select(id);
        }}
        cancel={() => setPanel(null)}
      />
    );

  return (
    <>
      {playlist.description === null ? null : <Text tone="muted">{playlist.description}</Text>}
      {edit ? (
        <Button label="Add Videos" onPress={() => setPanel(panel === "add" ? null : "add")} />
      ) : null}
      {owner ? (
        <View className="flex-row gap-2">
          <Button
            className="flex-1"
            variant="secondary"
            label="Edit Playlist"
            onPress={() => setPanel("edit")}
          />
          <Button
            className="flex-1"
            variant="secondary"
            label="Share"
            onPress={() => setPanel(panel === "share" ? null : "share")}
          />
        </View>
      ) : null}
      {edit && panel === "add" ? <Picker playlistId={playlistId} /> : null}
      {owner && panel === "share" ? <Sharing playlistId={playlistId} /> : null}
      {edits.failure === null ? null : <Text tone="danger">{describeFailure(edits.failure)}</Text>}
      {list.status === "failed" ? (
        <Text tone="danger">{list.message}</Text>
      ) : list.status === "ready" && rows.length === 0 ? (
        <Text>No videos yet.</Text>
      ) : null}
      {rows.map(({ itemId, video }, i) => (
        <View key={itemId} className="flex-row items-center gap-2">
          <View className="flex-1">
            {video?.available === true ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Play ${video.name}`}
                className="py-3 active:opacity-60"
                onPress={() =>
                  router.push(
                    watchHref({
                      titleId: video.titleId,
                      playlistItem: itemId,
                      episodeId: video.episodeId ?? undefined,
                      start: "beginning",
                    }),
                  )
                }
              >
                <Text variant="labelStrong">
                  {i + 1}. {video.name}
                </Text>
              </Pressable>
            ) : (
              <Text tone="muted">{video?.name} Unavailable</Text>
            )}
          </View>
          {edit ? (
            <>
              <IconButton
                label={`Move entry ${i + 1} up`}
                icon={ArrowUp}
                disabled={edits.busy || i === 0}
                onPress={() => edits.move(i, -1)}
              />
              <IconButton
                label={`Move entry ${i + 1} down`}
                icon={ArrowDown}
                disabled={edits.busy || i === rows.length - 1}
                onPress={() => edits.move(i, 1)}
              />
              <IconButton
                label={`Remove entry ${i + 1}`}
                icon={X}
                disabled={edits.busy}
                onPress={() => edits.remove(itemId)}
              />
            </>
          ) : null}
        </View>
      ))}
      {next?.kind === "more" ? (
        <Button variant="secondary" label="Show More Videos" onPress={next.load} />
      ) : null}
      {next?.kind === "failed" ? (
        <>
          <Text tone="danger">{next.message}</Text>
          <Button label="Try Again" onPress={next.retry} />
        </>
      ) : null}
    </>
  );
}

function Picker({ playlistId }: Target) {
  const picker = useVideoPicker(playlistId);
  const { show, season } = picker;
  const { movies } = usePlatform();

  const episodes = useAllPages(
    movies.titles.episodes,
    show === null || season === undefined
      ? "skip"
      : (paginationOpts) => ({ titleId: show.id, seasonNumber: season, paginationOpts }),
  );

  return (
    <>
      {picker.failure === null ? null : (
        <Text tone="danger">{describeFailure(picker.failure)}</Text>
      )}
      {show === null ? (
        <>
          <TextField
            label="Find a movie or show"
            value={picker.search}
            onChangeText={picker.setSearch}
          />
          {picker.empty ? <Text>No matches</Text> : null}
          {picker.results.map((row) => (
            <ListRow
              key={row.id}
              title={`${row.kind === "show" ? "Browse" : "Add"} ${row.name} ${row.year ?? ""}`}
              disabled={picker.busy}
              onPress={() =>
                row.kind === "show" ? picker.choose(row.id) : picker.add({ titleId: row.id })
              }
            />
          ))}
        </>
      ) : (
        <>
          <Text variant="heading">{show.name}</Text>
          <Button
            label="Back to Search"
            variant="secondary"
            onPress={() => picker.choose(undefined)}
          />
          <Button
            disabled={picker.busy}
            onPress={() => picker.add({ titleId: show.id })}
            label="Add Entire Show"
          />
          {show.seasons.map((s) => (
            <ListRow
              key={s.id}
              title={`Season ${s.seasonNumber}`}
              selected={season === s.seasonNumber}
              onPress={() => picker.setSeason(s.seasonNumber)}
            />
          ))}
          {season === undefined ? null : (
            <Button
              disabled={picker.busy}
              onPress={() => picker.add({ titleId: show.id, seasonNumber: season })}
              label={`Add Season ${season}`}
            />
          )}
          {episodes.status === "failed" ? <Text tone="danger">{episodes.message}</Text> : null}
          {episodes.status === "ready"
            ? episodes.rows.map((row) => (
                <ListRow
                  key={row.id}
                  disabled={picker.busy}
                  title={`Add ${row.episodeNumber}. ${row.name}`}
                  onPress={() => picker.add({ titleId: show.id, episodeId: row.id })}
                />
              ))
            : null}
        </>
      )}
    </>
  );
}

function Sharing({ playlistId }: Target) {
  const { core } = usePlatform();

  const people = useAllPages(core.accounts.directory.list, (paginationOpts) => ({
    paginationOpts,
  }));

  const share = useVideoSharing(playlistId);

  return (
    <>
      <Text>
        Viewers can play videos they have access to. Collaborators can also add, remove and reorder
        entries. Select a role again to revoke it.
      </Text>
      {share.failure === null ? null : <Text tone="danger">{describeFailure(share.failure)}</Text>}
      <Button
        disabled={share.busy || !share.ready}
        variant="secondary"
        onPress={share.toggle}
        label={share.household ? "Stop Household Sharing" : "Share with Household"}
      />
      {people.status === "failed" ? <Text tone="danger">{people.message}</Text> : null}
      {people.status === "ready"
        ? people.rows.map((row) => {
            const person = share.person(row.userId);

            return (
              <View key={row.userId} className="gap-2">
                <Text>{row.name}</Text>
                <View className="flex-row gap-2">
                  {(["viewer", "collaborator"] as const).map((role) => (
                    <Button
                      key={role}
                      className="flex-1"
                      disabled={share.busy || !share.ready}
                      variant={person.role === role ? "primary" : "secondary"}
                      accessibilityLabel={`${role} for ${row.name}`}
                      accessibilityState={{ selected: person.role === role }}
                      onPress={() => person.set(role)}
                      label={role === "viewer" ? "Viewer" : "Collaborator"}
                    />
                  ))}
                </View>
              </View>
            );
          })
        : null}
    </>
  );
}
