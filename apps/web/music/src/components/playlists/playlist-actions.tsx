import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/components/ui/dialog";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { FieldLabel, Input } from "@/components/ui/input";
import { useAllPages } from "@lar-media/ui/lib/pages";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { useMatch, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import type { FormEvent } from "react";

import { useAction } from "@/lib/action";
import type { Playlist, UserId } from "@/lib/models";
import { PAGE_ROWS } from "@/lib/pages";
import { can, canManagePlaylist } from "@/lib/permissions";
import { useMe, useMusic } from "@/lib/platform";

import { ShareDialog } from "./share-dialog";

/** A dialog opened from a playlist's header or context menu. */
export type PlaylistDialog = "edit" | "share" | "delete" | "leave";

const sharedPlaylistsPage = (paginationOpts: PageOpts) => ({ paginationOpts });

/** Whether the signed-in person may share `playlist` with others. */
export const useCanShare = (playlist: Playlist): boolean => {
  const me = useMe();

  return canManagePlaylist(playlist.access) && me !== undefined && can(me.role, "share");
};

/**
 * Playlist-specific menu items for both the header dropdown and context menus: owners get edit,
 * share (when their role allows sharing), and delete; recipients of a directly shared playlist get
 * leave.
 */
export function PlaylistMenuItems({
  playlist,
  open,
}: {
  readonly playlist: Playlist;
  readonly open: (dialog: PlaylistDialog) => void;
}) {
  const canManage = canManagePlaylist(playlist.access);
  const canShare = useCanShare(playlist);

  if (canManage) {
    return (
      <>
        <DropdownMenuItem onClick={() => open("edit")}>Edit details…</DropdownMenuItem>
        {canShare ? (
          <DropdownMenuItem onClick={() => open("share")}>Share…</DropdownMenuItem>
        ) : null}
        <DropdownMenuItem tone="danger" onClick={() => open("delete")}>
          Delete playlist…
        </DropdownMenuItem>
      </>
    );
  }

  return <LeaveItem playlist={playlist} open={open} />;
}

/** Leave, offered for a playlist shared with you by name. */
function LeaveItem({
  playlist,
  open,
}: {
  readonly playlist: Playlist;
  readonly open: (dialog: PlaylistDialog) => void;
}) {
  const music = useMusic();
  const paged = useAllPages(music.playlists.shared, sharedPlaylistsPage, PAGE_ROWS);

  const sharedWithMe =
    paged.status === "ready" && paged.next.kind === "done" ? paged.rows : undefined;

  return sharedWithMe?.some((entry) => entry.id === playlist.id) === true ? (
    <DropdownMenuItem tone="danger" onClick={() => open("leave")}>
      Leave playlist…
    </DropdownMenuItem>
  ) : null;
}

/**
 * The edit, share, delete, and leave dialogs for a playlist. Mount outside any menu portal so
 * closing the menu never unmounts the opened dialog.
 */
export function PlaylistDialogs({
  playlist,
  dialog,
  setDialog,
}: {
  readonly playlist: Playlist;
  readonly dialog: PlaylistDialog | null;
  readonly setDialog: (dialog: PlaylistDialog | null) => void;
}) {
  const me = useMe();

  const props = (name: PlaylistDialog) => ({
    playlist,
    open: dialog === name,
    onOpenChange: (open: boolean) => setDialog(open ? name : null),
  });

  if (!canManagePlaylist(playlist.access)) {
    return me === undefined ? null : <LeaveDialog {...props("leave")} me={me.userId} />;
  }

  return (
    <>
      <EditDialog {...props("edit")} />
      {can(me?.role ?? "guest", "share") ? <ShareDialog {...props("share")} /> : null}
      <DeleteDialog {...props("delete")} />
    </>
  );
}

function EditDialog({
  playlist,
  open,
  onOpenChange,
}: {
  readonly playlist: Playlist;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? <EditForm playlist={playlist} onDone={() => onOpenChange(false)} /> : null}
    </Dialog>
  );
}

function EditForm({
  playlist,
  onDone,
}: {
  readonly playlist: Playlist;
  readonly onDone: () => void;
}) {
  const update = useMusic().playlists.update;
  const [name, setName] = useState(playlist.name);
  const [description, setDescription] = useState(playlist.description ?? "");

  const [submit, pending] = useAction(
    async () => {
      await update({
        playlistId: playlist.id,
        name: name.trim(),
        description: description.trim(),
      });
      onDone();
    },
    { success: () => "Saved the playlist" },
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };

  return (
    <DialogContent title="Edit details">
      <form className="flex flex-col gap-6" onSubmit={onSubmit}>
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor="playlist-name">Name</FieldLabel>
          <Input
            id="playlist-name"
            required
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor="playlist-description">Description</FieldLabel>
          <Input
            id="playlist-description"
            maxLength={500}
            placeholder="Add an optional description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </div>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" type="button" />}>Cancel</DialogClose>
          <Button
            type="submit"
            variant="solid"
            disabled={name.trim().length === 0}
            pending={pending}
          >
            Save
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function DeleteDialog({
  playlist,
  open,
  onOpenChange,
}: {
  readonly playlist: Playlist;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const remove = useMusic().playlists.remove;
  const navigate = useNavigate();
  const viewing = useMatch({ from: "/_app/playlists/$playlistId", shouldThrow: false });

  const [submit, pending] = useAction(
    async () => {
      onOpenChange(false);

      if (viewing?.params.playlistId === playlist.id) await navigate({ to: "/playlists" });

      await remove({ playlistId: playlist.id });
    },
    { success: () => `Deleted ${playlist.name}` },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={`Delete ${playlist.name}?`}
        description={
          playlist.sharedWithPeople || playlist.visibility === "shared"
            ? "The playlist is removed for everyone it's shared with. Your songs stay in the library."
            : "The playlist is removed. Your songs stay in the library."
        }
      >
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
          <Button variant="danger" pending={pending} onClick={() => void submit()}>
            Delete playlist
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function LeaveDialog({
  playlist,
  me,
  open,
  onOpenChange,
}: {
  readonly playlist: Playlist;
  readonly me: UserId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const unshare = useMusic().playlists.unshare;
  const navigate = useNavigate();
  const viewing = useMatch({ from: "/_app/playlists/$playlistId", shouldThrow: false });

  const [submit, pending] = useAction(
    async () => {
      onOpenChange(false);

      if (viewing?.params.playlistId === playlist.id) await navigate({ to: "/playlists" });

      await unshare({ playlistId: playlist.id, userId: me });
    },
    { success: () => `Left ${playlist.name}` },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={`Leave ${playlist.name}?`}
        description={`It leaves your Shared with you list. ${playlist.owner?.name ?? "The owner"} can share it with you again.`}
      >
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
          <Button variant="danger" pending={pending} onClick={() => void submit()}>
            Leave playlist
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
