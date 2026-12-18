import { playlistSearch } from "@/lib/catalog";
import { usePlatform } from "@lar-media/sdk/react";
import {
  usePlaylistDetails,
  usePlaylistEntries,
  useVideoPicker,
  useVideoSharing,
} from "@lar-media/sdk/react/video-playlist";
import type { VideoPlaylist, VideoEntry } from "@lar-media/sdk/react/video-playlist";
import { Button } from "@lar-media/ui/components/button";
import { TextField, FieldError } from "@lar-media/ui/components/text-field";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { preloadFirstPage, useAllPages, usePages } from "@lar-media/ui/lib/pages";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowDownIcon, ArrowUpIcon, PlayIcon, XIcon, ListVideoIcon } from "lucide-react";
import { useState } from "react";

import { GridHeader } from "@/components/browse/title-grid-page";
import { useScopes } from "@/session/session";

export const Route = createFileRoute("/_app/playlists")({
  head: () => ({ meta: [{ title: "Playlists · Lar Movies" }] }),
  loader: ({ context: { platform } }) =>
    preloadFirstPage(platform.movies.playlists.list, (paginationOpts) => ({ paginationOpts })),
  component: Playlists,
});

type Select = (id: VideoPlaylist["playlistId"] | null) => void;

function Playlists() {
  const { movies } = usePlatform();
  const lists = useAllPages(movies.playlists.list, (paginationOpts) => ({ paginationOpts }));
  const [selected, select] = useState<VideoPlaylist["playlistId"] | null>(null);
  const [creating, create] = useState(false);
  const editable = useScopes().has("movies:edit");

  const current =
    lists.status === "ready" ? lists.rows.find((row) => row.playlistId === selected) : undefined;

  return (
    <div className="mx-auto max-w-content px-4 md:px-page-gutter">
      <GridHeader
        title="Playlists"
        controls={editable ? <Button onClick={() => create(true)}>New playlist</Button> : undefined}
      />
      <div className="grid gap-8 md:grid-cols-[minmax(var(--spacing-56),1fr)_3fr]">
        <nav aria-label="Video playlists" className="flex flex-col gap-2">
          {lists.status === "failed" ? <FieldError>{lists.message}</FieldError> : null}
          {lists.status === "loading" ? "Loading…" : null}
          {lists.status === "ready" &&
            lists.rows.map((row) => (
              <button
                type="button"
                key={row.playlistId}
                className="flex cursor-pointer items-center gap-3 rounded-control px-4 py-3 text-left hover:bg-text/5 aria-current:bg-text/10"
                aria-current={row === current}
                onClick={() => {
                  create(false);
                  select(row.playlistId);
                }}
              >
                <ListVideoIcon aria-hidden className="size-5 shrink-0" />
                <span className="min-w-0">
                  <strong className="block truncate">{row.name}</strong>
                  <span className="text-label/label text-text-muted capitalize">{row.access}</span>
                </span>
              </button>
            ))}
        </nav>
        <div className="min-w-0">
          {creating ? (
            <Details
              playlist={undefined}
              done={(id) => {
                create(false);
                select(id);
              }}
              cancel={() => create(false)}
            />
          ) : current === undefined ? (
            <p className="text-text-muted">
              Choose a playlist or create one to watch movies and episodes together.
            </p>
          ) : (
            <Playlist
              key={current.playlistId}
              playlist={current}
              editable={editable}
              select={select}
            />
          )}
        </div>
      </div>
    </div>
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
    <form
      className="flex max-w-xl flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        draft.save();
      }}
    >
      {draft.deleting ? (
        <p>Delete “{playlist?.name}”? The videos stay in your library.</p>
      ) : (
        <>
          <TextField
            label="Name"
            value={draft.name}
            maxLength={120}
            onChange={(event) => draft.setName(event.target.value)}
          />
          <TextField
            label="Description"
            value={draft.description}
            maxLength={500}
            onChange={(event) => draft.setDescription(event.target.value)}
          />
        </>
      )}
      {draft.failure === null ? null : <FieldError>{describeFailure(draft.failure)}</FieldError>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={draft.busy || draft.name.trim() === ""}>
          {draft.deleting ? "Confirm deletion" : playlist === undefined ? "Create" : "Save"}
        </Button>
        <Button type="button" variant="subtle" onClick={cancel}>
          Cancel
        </Button>
        {playlist !== undefined && !draft.deleting ? (
          <Button type="button" variant="destructive" onClick={() => draft.setDeleting(true)}>
            Delete playlist
          </Button>
        ) : null}
      </div>
    </form>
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
    <section className="flex flex-col gap-4">
      <h2 className="text-heading/heading font-bold wrap-anywhere">{playlist.name}</h2>
      {playlist.description === null ? null : (
        <p className="text-text-muted wrap-anywhere">{playlist.description}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {edit ? (
          <Button
            aria-expanded={panel === "add"}
            onClick={() => setPanel(panel === "add" ? null : "add")}
          >
            Add videos
          </Button>
        ) : null}
        {owner ? (
          <>
            <Button variant="subtle" onClick={() => setPanel("edit")}>
              Edit playlist
            </Button>
            <Button
              variant="subtle"
              aria-expanded={panel === "share"}
              onClick={() => setPanel(panel === "share" ? null : "share")}
            >
              Share
            </Button>
          </>
        ) : null}
      </div>
      {edit && panel === "add" ? <Picker playlistId={playlistId} /> : null}
      {owner && panel === "share" ? <Sharing playlistId={playlistId} /> : null}
      {edits.failure === null ? null : <FieldError>{describeFailure(edits.failure)}</FieldError>}
      {list.status === "failed" ? (
        <FieldError>{list.message}</FieldError>
      ) : list.status === "ready" && rows.length === 0 ? (
        <p>No videos yet.</p>
      ) : null}
      <ol>
        {rows.map(({ itemId, video }, i) => (
          <li key={itemId} className="flex items-center gap-2 border-t border-hairline py-2">
            <span className="text-label/label text-text-muted">{i + 1}</span>
            {video?.available === true ? (
              <Link
                className="flex min-w-0 flex-1 items-center gap-2 rounded-control py-3 hover:underline"
                to="/watch/$titleId"
                params={{ titleId: video.titleId }}
                search={playlistSearch(itemId, video.episodeId)}
              >
                <PlayIcon aria-hidden className="size-4 shrink-0" />
                <span className="wrap-anywhere">{video.name}</span>
              </Link>
            ) : (
              <span className="flex-1 text-text-muted">{video?.name} Unavailable</span>
            )}
            {edit ? (
              <>
                <Button
                  variant="subtle"
                  size="icon"
                  aria-label={`Move entry ${i + 1} up`}
                  disabled={edits.busy || i === 0}
                  onClick={() => edits.move(i, -1)}
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  variant="subtle"
                  size="icon"
                  aria-label={`Move entry ${i + 1} down`}
                  disabled={edits.busy || i === rows.length - 1}
                  onClick={() => edits.move(i, 1)}
                >
                  <ArrowDownIcon />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove entry ${i + 1}`}
                  disabled={edits.busy}
                  onClick={() => edits.remove(itemId)}
                >
                  <XIcon />
                </Button>
              </>
            ) : null}
          </li>
        ))}
      </ol>
      {next?.kind === "more" ? (
        <Button variant="subtle" onClick={next.load}>
          Show more videos
        </Button>
      ) : null}
      {next?.kind === "failed" ? (
        <FieldError>
          {next.message}
          <Button onClick={next.retry}>Try again</Button>
        </FieldError>
      ) : null}
    </section>
  );
}

type Target = { readonly playlistId: VideoPlaylist["playlistId"] };

function Picker({ playlistId }: Target) {
  const picker = useVideoPicker(playlistId);
  const { show, season } = picker;

  return (
    <div className="flex flex-col gap-3 rounded-card bg-surface-raised p-4">
      {picker.failure === null ? null : <FieldError>{describeFailure(picker.failure)}</FieldError>}
      {show === null ? (
        <>
          <TextField
            label="Find a movie or show"
            value={picker.search}
            onChange={(e) => picker.setSearch(e.target.value)}
          />
          {picker.empty ? <p>No matches</p> : null}
          {picker.results.map((row) => (
            <Button
              key={row.id}
              variant="subtle"
              disabled={picker.busy}
              onClick={() =>
                row.kind === "show" ? picker.choose(row.id) : picker.add({ titleId: row.id })
              }
            >
              <span className="truncate">
                {row.kind === "show" ? "Browse" : "Add"} {row.name} {row.year}
              </span>
            </Button>
          ))}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <strong>{show.name}</strong>
            <Button variant="subtle" onClick={() => picker.choose(undefined)}>
              Back to search
            </Button>
            <Button disabled={picker.busy} onClick={() => picker.add({ titleId: show.id })}>
              Add entire show
            </Button>
          </div>
          <div className="flex flex-wrap gap-2">
            {show.seasons.map((s) => (
              <Button
                key={s.id}
                variant="subtle"
                aria-pressed={season === s.seasonNumber}
                onClick={() => picker.setSeason(s.seasonNumber)}
              >
                Season {s.seasonNumber}
              </Button>
            ))}
          </div>
          {season === undefined ? null : (
            <Episodes titleId={show.id} seasonNumber={season} picker={picker} />
          )}
        </>
      )}
    </div>
  );
}

function Episodes({
  titleId,
  seasonNumber,
  picker,
}: {
  readonly titleId: NonNullable<VideoEntry["video"]>["titleId"];
  readonly seasonNumber: number;
  readonly picker: ReturnType<typeof useVideoPicker>;
}) {
  const { movies } = usePlatform();

  const list = useAllPages(movies.titles.episodes, (paginationOpts) => ({
    titleId,
    seasonNumber,
    paginationOpts,
  }));

  return (
    <>
      <Button disabled={picker.busy} onClick={() => picker.add({ titleId, seasonNumber })}>
        Add season {seasonNumber}
      </Button>
      {list.status === "failed" ? <FieldError>{list.message}</FieldError> : null}
      {list.status === "ready"
        ? list.rows.map((row) => (
            <Button
              key={row.id}
              disabled={picker.busy}
              variant="subtle"
              onClick={() => picker.add({ titleId, episodeId: row.id })}
            >
              <span className="truncate">
                Add {row.episodeNumber}. {row.name}
              </span>
            </Button>
          ))
        : null}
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
    <div className="flex flex-col gap-3 rounded-card bg-surface-raised p-4">
      <p>
        Viewers can play videos they have access to. Collaborators can also add, remove and reorder
        entries. Select a role again to revoke it.
      </p>
      {share.failure === null ? null : <FieldError>{describeFailure(share.failure)}</FieldError>}
      <Button
        disabled={share.busy || !share.ready}
        variant="subtle"
        aria-pressed={share.household}
        onClick={share.toggle}
      >
        {share.household ? "Stop household sharing" : "Share with household"}
      </Button>
      {people.status === "failed" ? <FieldError>{people.message}</FieldError> : null}
      {people.status === "ready"
        ? people.rows.map((row) => {
            const person = share.person(row.userId);

            return (
              <div key={row.userId} className="flex flex-wrap items-center gap-2">
                <span className="mr-auto">{row.name}</span>
                {(["viewer", "collaborator"] as const).map((role) => (
                  <Button
                    key={role}
                    size="sm"
                    disabled={share.busy || !share.ready}
                    variant={person.role === role ? "primary" : "subtle"}
                    aria-label={`${role} for ${row.name}`}
                    aria-pressed={person.role === role}
                    onClick={() => person.set(role)}
                  >
                    {role}
                  </Button>
                ))}
              </div>
            );
          })
        : null}
    </div>
  );
}
