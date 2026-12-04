import { usePlayer } from "@lar-media/player/react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/components/ui/dialog";
import { FieldLabel, Input } from "@/components/ui/input";
import { useNavigate } from "@tanstack/react-router";
import { Match } from "effect";
import { useState } from "react";
import type { FormEvent } from "react";

import { useUi } from "@/components/shell/ui-state";
import { useAction } from "@/lib/action";
import { formatCount } from "@/lib/format";
import { PLAYLIST_LIMIT } from "@/lib/models";
import type { TrackId } from "@/lib/models";
import { readPages } from "@/lib/pages";
import { useMusic } from "@/lib/platform";
import { createPlaylist } from "@/lib/playlist-adds";

import { startsWith } from "./start-with";
import type { StartWith } from "./start-with";

export function NewPlaylistDialog() {
  const { newPlaylist, closeNewPlaylist } = useUi();

  return (
    <Dialog
      open={newPlaylist !== null}
      onOpenChange={(open) => (open ? undefined : closeNewPlaylist())}
    >
      {newPlaylist === null ? null : (
        <NewPlaylistForm seed={newPlaylist.trackIds} onDone={closeNewPlaylist} />
      )}
    </Dialog>
  );
}

function NewPlaylistForm({
  seed,
  onDone,
}: {
  readonly seed: ReadonlyArray<TrackId>;
  readonly onDone: () => void;
}) {
  const navigate = useNavigate();
  const player = usePlayer();
  const music = useMusic();
  const [name, setName] = useState("");
  const [startWith, setStartWith] = useState<StartWith>(seed.length > 0 ? "selection" : "nothing");

  const [seedShown, setSeedShown] = useState(seed);

  if (seed !== seedShown) {
    setSeedShown(seed);
    setStartWith(seed.length > 0 ? "selection" : "nothing");
  }

  const [submit, pending] = useAction(
    async (): Promise<string> => {
      const trackIds: ReadonlyArray<TrackId> = await Match.value(startWith).pipe(
        Match.when("selection", () => Promise.resolve(seed)),
        Match.when("queue", () => Promise.resolve(player.queue.map((track) => track.id))),
        Match.when("liked", async () =>
          (
            await readPages(
              (paginationOpts) => music.likes.list({ paginationOpts }),
              PLAYLIST_LIMIT,
            )
          ).map((track) => track.id),
        ),
        Match.when("nothing", () => Promise.resolve([])),
        Match.exhaustive,
      );

      const trimmed = name.trim();

      const playlistId = await createPlaylist(music, {
        name: trimmed,
        trackIds: trackIds.slice(0, PLAYLIST_LIMIT),
      });

      onDone();
      await navigate({ to: "/playlists/$playlistId", params: { playlistId } });

      return trimmed;
    },
    { success: (created) => `Created ${created}` },
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (name.trim().length > 0) void submit();
  };

  return (
    <DialogContent title="New playlist" description="Private to you.">
      <form className="flex flex-col gap-6" onSubmit={onSubmit}>
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor="new-playlist-name">Name</FieldLabel>
          <Input
            id="new-playlist-name"
            required
            maxLength={120}
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="font-sans text-sm/xs font-medium text-text">Start with</span>
          <fieldset
            aria-label="Start with"
            className="m-0 flex min-w-0 flex-wrap gap-2 border-0 p-0"
          >
            {seed.length > 0 ? (
              <Chip selected={startWith === "selection"} onClick={() => setStartWith("selection")}>
                {seed.length === 1 ? "This song" : `These songs · ${formatCount(seed.length)}`}
              </Chip>
            ) : null}
            <Chip selected={startWith === "nothing"} onClick={() => setStartWith("nothing")}>
              Nothing
            </Chip>
            <Chip
              selected={startWith === "queue"}
              disabled={player.queue.length === 0}
              onClick={() => setStartWith("queue")}
            >
              Current queue · {formatCount(player.queue.length)}
            </Chip>
            <Chip selected={startWith === "liked"} onClick={() => setStartWith("liked")}>
              Liked songs
            </Chip>
          </fieldset>
        </div>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" type="button" />}>Cancel</DialogClose>
          <Button
            type="submit"
            variant="solid"
            disabled={name.trim().length === 0}
            pending={pending}
          >
            {pending ? "Creating…" : "Create"}
            <span aria-hidden className="font-mono text-xs/xs opacity-(--opacity-muted)">
              ↵
            </span>
          </Button>
        </DialogFooter>
        <output className="sr-only">
          {startsWith(startWith, seed.length, player.queue.length)}
        </output>
      </form>
    </DialogContent>
  );
}
