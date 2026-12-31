import { mayFill } from "@lar-media/photos-core/album";
import type { PhotosView, ViewName } from "@lar-media/photos-core/lists";
import type { ListFailure } from "@lar-media/photos-core/photo-list";
import { Button } from "@lar-media/ui/components/button";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { Spinner } from "@lar-media/ui/components/spinner";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { Link } from "@tanstack/react-router";
import { ArchiveIcon, HeartIcon, ImageIcon, ImagesIcon, Trash2Icon } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { UploadButton } from "@/upload/upload-button";

/** Each screen's name, over it and on its tab; the timeline is the app itself. */
export const TITLES = {
  timeline: undefined,
  favorites: "Favorites",
  archive: "Archive",
  trash: "Trash",
} as const satisfies Record<ViewName, string | undefined>;

const EMPTY = {
  timeline: { title: "No photos yet", icon: ImageIcon },
  favorites: { title: "No favorites yet", icon: HeartIcon },
  archive: { title: "Nothing archived", icon: ArchiveIcon },
  trash: { title: "The trash is empty", icon: Trash2Icon },
} as const satisfies Record<ViewName, { readonly title: string; readonly icon: LucideIcon }>;

/** Said to a person who sees more libraries than one list of photos takes. */
const CROWDED = "There are too many photo libraries to show together";

/** What stands alone in the middle of a screen. */
export function Centered({ children }: { readonly children: ReactNode }) {
  return <main className="flex grow items-center justify-center px-4 pb-16">{children}</main>;
}

const EMPTY_ALBUM = { title: "No photos in it yet", icon: ImagesIcon } as const;

/** The way to a screen's first photos: upload some, or pick them on the timeline for an album. */
const wayToFill = ({ name, album }: PhotosView): ReactNode => {
  if (name === "timeline") return <UploadButton kind="button" />;

  return album !== null && mayFill(album) ? (
    <Link to="/" className={buttonVariants({ variant: "subtle" })}>
      Pick photos
    </Link>
  ) : undefined;
};

/** A screen or an album with no photos in it. */
export function NoPhotos({ view }: { readonly view: PhotosView }) {
  const { album } = view;
  const { title, icon: Icon } = album === null ? EMPTY[view.name] : EMPTY_ALBUM;

  return (
    <Centered>
      <CalmState
        visual={<Icon className="size-12 text-text-muted" strokeWidth={1.25} aria-hidden />}
        title={title}
        actions={wayToFill(view)}
      />
    </Centered>
  );
}

/** A screen until the server says what it holds. */
export function WaitingPhotos() {
  return (
    <Centered>
      <Spinner label="Loading" className="size-6" />
    </Centered>
  );
}

/** A screen whose photos, or whatever else `title` says, could not be listed. */
export function FailedPhotos({
  title = "Your photos didn't load",
  failure,
}: {
  readonly title?: string;
  readonly failure: ListFailure;
}) {
  return (
    <Centered>
      {failure.kind === "crowded" ? (
        <CalmState title={CROWDED} />
      ) : (
        <CalmState
          title={title}
          description={failure.message}
          actions={<Button onClick={failure.retry}>Try again</Button>}
        />
      )}
    </Centered>
  );
}

/** Says over the grid why it is not all there, and offers to try again where that can help. */
export function LoadTrouble({
  title = "Some photos didn't load",
  failure,
}: {
  readonly title?: string;
  readonly failure: ListFailure;
}) {
  return (
    <div
      role="alert"
      className="fixed inset-x-0 bottom-(--toast-bottom) z-20 mx-auto flex w-fit max-w-vw-inset items-center gap-4 rounded-pill bg-surface-raised px-5 py-2 text-label/label font-medium shadow-overlay"
    >
      {failure.kind === "crowded" ? (
        CROWDED
      ) : (
        <>
          {title}
          <Button size="xs" className="-mr-3 rounded-pill" onClick={failure.retry}>
            Try again
          </Button>
        </>
      )}
    </div>
  );
}
