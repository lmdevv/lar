import type { PictureFile } from "@lar-media/photos-core/tile";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@lar-media/ui/components/dropdown-menu";
import { EllipsisVerticalIcon, FileVideoIcon, ImageMinusIcon, ImagePlusIcon } from "lucide-react";

import { ICON_ACTION } from "@/view/icon-action";
import { useSaving } from "@/view/use-saving";

/** What the menu offers for the open photo; null for what the person can't do with it. */
export interface MoreChoices {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAdd: (() => void) | null;
  readonly onRemove: (() => void) | null;
  /** The clip of a Live Photo, to save. */
  readonly clip: PictureFile | null;
}

/** Saves the clip of a Live Photo, as the bar's Download saves the photo. */
function SaveClip({ file }: { readonly file: PictureFile }) {
  const { onClick } = useSaving(file);

  return (
    <DropdownMenuItem onClick={onClick}>
      <FileVideoIcon />
      Download clip
    </DropdownMenuItem>
  );
}

/** The button for what is done seldom with a photo, and its menu. */
export function MoreMenu({ open, onOpenChange, onAdd, onRemove, clip }: MoreChoices) {
  return (
    <DropdownMenu open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DropdownMenuTrigger aria-label="More" title="More" className={ICON_ACTION}>
        <EllipsisVerticalIcon className="size-5.5" strokeWidth={1.75} aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {onAdd === null ? null : (
          <DropdownMenuItem onClick={onAdd}>
            <ImagePlusIcon />
            Add to album
          </DropdownMenuItem>
        )}
        {onRemove === null ? null : (
          <DropdownMenuItem onClick={onRemove}>
            <ImageMinusIcon />
            Remove from album
          </DropdownMenuItem>
        )}
        {clip === null ? null : <SaveClip file={clip} />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
