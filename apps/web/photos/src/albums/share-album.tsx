import { isShared } from "@lar-media/photos-core/album";
import type { Album } from "@lar-media/photos-core/album";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
} from "@lar-media/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@lar-media/ui/components/dropdown-menu";
import { Spinner } from "@lar-media/ui/components/spinner";
import { Switch } from "@lar-media/ui/components/switch";
import { toastFailure } from "@lar-media/ui/lib/failure";
import { retryOf, useAllPages } from "@lar-media/ui/lib/pages";
import { ChevronDownIcon, UserMinusIcon, UserPlusIcon } from "lucide-react";
import { useId, useState } from "react";

import { useAsk } from "@/view/ask";

type Person = Awaited<
  ReturnType<PlatformSdk["core"]["accounts"]["directory"]["list"]>
>["page"][number];

/** Someone an album is shared with by name, and whether they may change its photos. */
interface Sharer extends Pick<Person, "userId" | "name"> {
  readonly role: Role;
}

type Role = "viewer" | "collaborator";

const ROLES = {
  viewer: "Can view",
  collaborator: "Can edit",
} as const satisfies Record<Role, string>;

/** Runs one change at a time, and says why one failed. */
const useOneAtATime = () => {
  const [busy, setBusy] = useState(false);

  const run = async (change: () => Promise<null>): Promise<void> => {
    setBusy(true);

    try {
      await change();
    } catch (cause) {
      toastFailure(cause);
    } finally {
      setBusy(false);
    }
  };

  return { busy, run: (change: () => Promise<null>): void => void run(change) } as const;
};

/** Something the owner is about to do that ends what some people may change in an album. */
interface Lowering {
  readonly title: string;
  readonly action: string;
  /** Those who can't edit it from then on. */
  readonly people: ReadonlyArray<Sharer>;
  readonly change: () => Promise<null>;
}

/** What happens to the photos `lenders` put in an album, which the question names by itself. */
const whyAsked = (album: string, lenders: ReadonlyArray<Sharer>): string => {
  const [only] = lenders;

  return only !== undefined && lenders.length === 1
    ? `${only.name}'s own photos leave ${album}. Only ${only.name} can put them back.`
    : `The photos other people added from their own leave ${album}. Only they can put them back.`;
};

/** One person an album is shared with, and what they may do in it. */
function SharerRow({
  sharer: { name, role },
  busy,
  onRole,
  onRemove,
}: {
  readonly sharer: Sharer;
  readonly busy: boolean;
  readonly onRole: (role: Role) => void;
  readonly onRemove: () => void;
}) {
  return (
    <li className="flex min-h-11 items-center justify-between gap-3">
      <span className="min-w-0 truncate text-body/body">{name}</span>
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={busy}
          aria-label={`${name}: ${ROLES[role]}`}
          className="flex h-10 shrink-0 cursor-pointer items-center gap-1 rounded-control px-2 text-label/label text-text-muted transition-colors hover:bg-text/6 hover:text-text"
        >
          {ROLES[role]}
          <ChevronDownIcon className="size-4" strokeWidth={1.75} aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuRadioGroup
            value={role}
            onValueChange={(next: Role) => {
              if (next !== role) onRole(next);
            }}
          >
            {(["viewer", "collaborator"] as const).map((each) => (
              <DropdownMenuRadioItem key={each} value={each} closeOnClick>
                {ROLES[each]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuItem variant="destructive" onClick={onRemove}>
            <UserMinusIcon />
            Remove
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

/**
 * Who sees an album its owner shares: everyone on the server, or people by name, each of whom may
 * only look or also add and remove photos. Every change counts at once, but for one that takes
 * someone's photos out of the album, which asks first.
 */
function Sharing({ album }: { readonly album: Album }) {
  const { core, photos } = usePlatform();
  const { busy, run } = useOneAtATime();
  const ask = useAsk();
  const { id: albumId, owner } = album;
  const everyone = useId();

  const grants = useAllPages(core.permissions.grants.list, (paginationOpts) => ({
    resource: { type: "photoAlbum" as const, id: albumId },
    paginationOpts,
  }));

  const directory = useAllPages(core.accounts.directory.list, (paginationOpts) => ({
    paginationOpts,
  }));

  const retry = retryOf(grants) ?? retryOf(directory);

  if (retry !== null) {
    return (
      <DialogBody>
        <p className="text-body/body text-text-muted">This didn't load</p>
        <Button size="dialog" variant="ghost" className="self-start" onClick={retry}>
          Try again
        </Button>
      </DialogBody>
    );
  }

  if (grants.status !== "ready" || directory.status !== "ready") {
    return (
      <DialogBody className="items-center">
        <Spinner label="Loading" className="size-6" />
      </DialogBody>
    );
  }

  const names = new Map(directory.rows.map(({ userId, name }) => [userId, name]));

  const sharers = grants.rows.flatMap(({ principal, level }): ReadonlyArray<Sharer> =>
    principal.kind === "user" && principal.userId !== owner?.id
      ? [
          {
            userId: principal.userId,
            name: names.get(principal.userId) ?? principal.username,
            role: level === "view" ? "viewer" : "collaborator",
          },
        ]
      : [],
  );

  const shared = new Set(sharers.map(({ userId }) => userId));

  const others = directory.rows
    .filter(({ userId }) => !shared.has(userId))
    .toSorted((one, other) => one.name.localeCompare(other.name));

  /**
   * Does it, or asks first when any of its people have photos in the album that go with it. Either
   * comes too when this dialog is closed before the server has said which.
   */
  const lower = (lowering: Lowering): void =>
    run(async () => {
      const answers = await Promise.all(
        lowering.people
          .filter(({ role }) => role === "collaborator")
          .map(async (sharer) => {
            const { lends } = await photos.albums.lends({ albumId, userId: sharer.userId });

            return lends ? [sharer] : [];
          }),
      );

      const lenders = answers.flat();

      if (lenders.length === 0) return lowering.change();

      ask({
        title: lowering.title,
        words: whyAsked(album.name, lenders),
        action: lowering.action,
        onConfirm: () => run(lowering.change),
      });

      return null;
    });

  const turnInto = (sharer: Sharer, role: Role): void => {
    const change = () =>
      photos.albums.share({ albumId, principal: { kind: "user", userId: sharer.userId, role } });

    if (role === "collaborator") run(change);
    else {
      lower({
        title: `Make ${sharer.name} a viewer?`,
        action: "Change",
        people: [sharer],
        change,
      });
    }
  };

  const household = { albumId, principal: { kind: "household" } } as const;

  return (
    <>
      <DialogBody>
        <p className="text-body/body text-text-muted">
          Everyone in the album sees its photos, and those added later.
        </p>
        <div className="flex items-center justify-between gap-4 text-body/body">
          <label htmlFor={everyone} className="grow cursor-pointer">
            Everyone on this server
          </label>
          <Switch
            id={everyone}
            checked={album.visibility === "shared"}
            disabled={busy}
            onCheckedChange={(on) =>
              run(() => (on ? photos.albums.share(household) : photos.albums.unshare(household)))
            }
          />
        </div>
        {sharers.length === 0 ? null : (
          <ul aria-label="People" className="-my-2 flex flex-col">
            {sharers.map((sharer) => (
              <SharerRow
                key={sharer.userId}
                sharer={sharer}
                busy={busy}
                onRole={(role) => turnInto(sharer, role)}
                onRemove={() =>
                  lower({
                    title: `Remove ${sharer.name}?`,
                    action: "Remove",
                    people: [sharer],
                    change: () =>
                      photos.albums.unshare({
                        albumId,
                        principal: { kind: "user", userId: sharer.userId },
                      }),
                  })
                }
              />
            ))}
          </ul>
        )}
        {others.length === 0 ? null : (
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={busy}
              render={<Button variant="subtle" size="dialog" className="self-start" />}
            >
              <UserPlusIcon strokeWidth={1.75} aria-hidden />
              Add someone
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {others.map(({ userId, name }) => (
                <DropdownMenuItem
                  key={userId}
                  // With no role someone new only looks, and one added meanwhile keeps what they may.
                  onClick={() =>
                    run(() => photos.albums.share({ albumId, principal: { kind: "user", userId } }))
                  }
                >
                  {name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </DialogBody>
      <DialogFooter>
        {isShared(album) ? (
          <Button
            variant="destructive"
            size="dialog"
            disabled={busy}
            className="mr-auto"
            onClick={() =>
              lower({
                title: "Stop sharing?",
                action: "Stop sharing",
                people: sharers,
                change: () => photos.albums.unshare({ albumId }),
              })
            }
          >
            Stop sharing
          </Button>
        ) : null}
        <DialogClose render={<Button size="dialog" />}>Done</DialogClose>
      </DialogFooter>
    </>
  );
}

/** The dialog in which an album's owner says who sees it. */
export function ShareAlbum({
  album,
  open,
  onOpenChange,
}: {
  readonly album: Album;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={`Share ${album.name}`} size="sm">
        <Sharing album={album} />
      </DialogContent>
    </Dialog>
  );
}
