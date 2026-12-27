import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@lar-media/ui/components/dropdown-menu";
import { EllipsisVerticalIcon, ImageMinusIcon, ImagePlusIcon } from "lucide-react";

import { ICON_ACTION } from "@/view/icon-action";

/** What the menu offers for the open photo; null for what the person can't do with it. */
export interface MoreChoices {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAdd: (() => void) | null;
  readonly onRemove: (() => void) | null;
}

/** The button for what is done seldom with a photo, and its menu. */
export function MoreMenu({ open, onOpenChange, onAdd, onRemove }: MoreChoices) {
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
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
