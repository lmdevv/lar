import { Button } from "@lar-media/ui/components/button";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { Spinner } from "@lar-media/ui/components/spinner";
import { ArchiveIcon, HeartIcon, ImageIcon, Trash2Icon } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { ViewName } from "@/library/lists";
import type { ListFailure } from "@/library/photo-list";
import { UploadButton } from "@/upload/upload-button";

/** Each screen's name; the timeline is the app itself. */
export const TITLES = {
  timeline: undefined,
  favorites: "Favorites",
  archive: "Archive",
  trash: "Trash",
} as const satisfies Record<ViewName, string | undefined>;

/** What a screen's tab says, which never names a photo. */
export const tabTitle = (view: ViewName): string =>
  view === "timeline" ? "Lar Photos" : `${TITLES[view]} · Lar Photos`;

const EMPTY = {
  timeline: { title: "No photos yet", icon: ImageIcon },
  favorites: { title: "No favorites yet", icon: HeartIcon },
  archive: { title: "Nothing archived", icon: ArchiveIcon },
  trash: { title: "The trash is empty", icon: Trash2Icon },
} as const satisfies Record<ViewName, { readonly title: string; readonly icon: LucideIcon }>;

/** Said to a person who sees more libraries than one list of photos takes. */
const CROWDED = "There are too many photo libraries to show together";

function Centered({ children }: { readonly children: ReactNode }) {
  return <main className="flex grow items-center justify-center px-4 pb-16">{children}</main>;
}

/** A screen with no photos in it. */
export function NoPhotos({ view }: { readonly view: ViewName }) {
  const { title, icon: Icon } = EMPTY[view];

  return (
    <Centered>
      <CalmState
        visual={<Icon className="size-12 text-text-muted" strokeWidth={1.25} aria-hidden />}
        title={title}
        actions={view === "timeline" ? <UploadButton kind="button" /> : undefined}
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

/** A screen whose photos could not be listed. */
export function FailedPhotos({ failure }: { readonly failure: ListFailure }) {
  return (
    <Centered>
      {failure.kind === "crowded" ? (
        <CalmState title={CROWDED} />
      ) : (
        <CalmState
          title="Your photos didn't load"
          description={failure.message}
          actions={<Button onClick={failure.retry}>Try again</Button>}
        />
      )}
    </Centered>
  );
}

/** Says over the grid why it is not all there, and offers to try again where that can help. */
export function LoadTrouble({ failure }: { readonly failure: ListFailure }) {
  return (
    <div
      role="alert"
      className="fixed inset-x-0 bottom-(--toast-bottom) z-20 mx-auto flex w-fit max-w-vw-inset items-center gap-4 rounded-pill bg-surface-raised px-5 py-2 text-label/label font-medium shadow-overlay"
    >
      {failure.kind === "crowded" ? (
        CROWDED
      ) : (
        <>
          Some photos didn't load
          <Button size="xs" className="-mr-3 rounded-pill" onClick={failure.retry}>
            Try again
          </Button>
        </>
      )}
    </div>
  );
}
