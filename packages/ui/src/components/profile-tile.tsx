import { cn } from "@lar-media/ui/lib/utils";
import { LockIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { Avatar } from "./avatar";

const tileClassName =
  "group/tile flex w-35 shrink-0 cursor-pointer flex-col items-center gap-2.5 rounded-poster font-sans outline-none md:w-40 md:gap-3.5";

const squareClassName = "size-26 rounded-pill md:size-40 md:rounded-poster";

const ringClassName =
  "transition-shadow group-hover/tile:ring-3 group-hover/tile:ring-accent group-hover/tile:ring-offset-3 group-hover/tile:ring-offset-page group-focus-visible/tile:ring-3 group-focus-visible/tile:ring-accent group-focus-visible/tile:ring-offset-3 group-focus-visible/tile:ring-offset-page";

const nameClassName =
  "text-lead/body font-semibold text-text transition-colors md:text-heading/heading md:font-medium md:text-text-muted md:group-hover/tile:font-semibold md:group-hover/tile:text-text md:group-focus-visible/tile:font-semibold md:group-focus-visible/tile:text-text";

/**
 * A profile on the "Who's watching?" picker: a 160px square avatar and the name, with a lock under
 * profiles that need a PIN. Hover and keyboard focus draw the red ring. Below `md` it is the iOS
 * tile: a 104px circle with the name in full contrast.
 */
export function ProfileTile({
  name,
  locked = false,
  ...props
}: Omit<ComponentProps<"button">, "className" | "type"> & {
  readonly name: string;
  readonly locked?: boolean;
}) {
  return (
    <button type="button" data-slot="profile-tile" className={tileClassName} {...props}>
      <Avatar name={name} size="xl" className={cn(squareClassName, ringClassName)} />
      <span className={nameClassName}>{name}</span>
      <span className="flex h-4 items-center justify-center text-text-muted">
        {locked ? (
          <>
            <LockIcon className="size-4" strokeWidth={1.75} aria-hidden />
            <span className="sr-only">PIN required</span>
          </>
        ) : null}
      </span>
    </button>
  );
}
