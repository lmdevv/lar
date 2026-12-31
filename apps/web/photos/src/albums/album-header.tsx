import type { Album } from "@lar-media/photos-core/album";
import { usePlatform } from "@lar-media/sdk/react";
import { Dialog, DialogContent } from "@lar-media/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@lar-media/ui/components/dropdown-menu";
import { toastFailure } from "@lar-media/ui/lib/failure";
import { useNavigate } from "@tanstack/react-router";
import { EllipsisVerticalIcon, PencilIcon, Trash2Icon, UserPlusIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { ICON_ACTION, IconAction } from "@/view/icon-action";
import { onDemand } from "@/view/on-demand";
import { Question } from "@/view/question";

import { AlbumFacts } from "./album-facts";
import { NameForm } from "./name-form";

const ShareAlbum = onDemand(async () => (await import("./share-album")).ShareAlbum);

/** The dialogs an album's owner opens from its header. */
type Asked = "rename" | "delete" | "share";

/** What an album's owner can do with it. */
function OwnerActions({ album }: { readonly album: Album }) {
  const { photos } = usePlatform();
  const navigate = useNavigate();
  const [asked, setAsked] = useState<Asked | null>(null);

  const dialogFor = (which: Asked) => ({
    open: asked === which,
    onOpenChange: (open: boolean) => setAsked(open ? which : null),
  });

  // Leaves too, and without waiting for the albums, as the person may be off before they are here.
  const remove = async (): Promise<void> => {
    void navigate({ to: "/albums", replace: true });

    try {
      await photos.albums.remove({ albumId: album.id });
      toast.success(`${album.name} deleted`);
    } catch (cause) {
      toastFailure(cause);
    }
  };

  return (
    <div className="flex shrink-0 items-center">
      <IconAction name="Share" icon={UserPlusIcon} onPress={() => setAsked("share")} />
      <DropdownMenu>
        <DropdownMenuTrigger aria-label="More" title="More" className={ICON_ACTION}>
          <EllipsisVerticalIcon className="size-5.5" strokeWidth={1.75} aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => setAsked("rename")}>
            <PencilIcon />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onClick={() => setAsked("delete")}>
            <Trash2Icon />
            Delete album
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog {...dialogFor("rename")}>
        <DialogContent title="Rename album" size="sm">
          <NameForm
            open={asked === "rename"}
            initial={album.name}
            action="Save"
            onSave={(name) => photos.albums.rename({ albumId: album.id, name })}
            onSaved={() => setAsked(null)}
          />
        </DialogContent>
      </Dialog>
      <Question
        {...dialogFor("delete")}
        title={`Delete ${album.name}?`}
        action="Delete"
        onConfirm={() => void remove()}
      >
        The photos stay where they are.
      </Question>
      <ShareAlbum album={album} {...dialogFor("share")} />
    </div>
  );
}

/**
 * An album's name and whose it is, over its photos, and what its owner can do with it.
 *
 * @param shown - How many photos are under it, once all of them are there.
 */
export function AlbumHeader({
  album,
  shown,
}: {
  readonly album: Album;
  readonly shown: number | null;
}) {
  return (
    <div data-slot="album-header" className="flex items-start gap-3 py-2 pl-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h1 className="text-title/title font-bold tracking-tight wrap-anywhere max-sm:text-heading/heading">
          {album.name}
        </h1>
        <AlbumFacts album={album} shown={shown} />
      </div>
      {album.access === "owner" ? <OwnerActions album={album} /> : null}
    </div>
  );
}
