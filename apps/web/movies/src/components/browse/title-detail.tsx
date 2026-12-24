import type { MediaFile, MediaFileId, MediaVersion, TitleDetail } from "@/lib/catalog";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { KeyHint } from "@lar-media/ui/components/key-hint";
import { PlayGlyph } from "@lar-media/ui/components/icons";
import { unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { formatTimecode } from "@lar-media/ui/lib/timecode";
import { cn } from "@lar-media/ui/lib/utils";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  CheckIcon,
  ListPlusIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";

import { HOTKEYS } from "@/lib/hotkeys";
import { useShortcuts } from "@/lib/use-shortcuts";
import { toastFailure } from "@lar-media/ui/lib/failure";
import { formatRemaining } from "@/lib/format";
import { fileBadges } from "@/lib/media-facts";
import { useAddToSession } from "@/together/use-add-to-session";
import { useVersionChoice } from "@/playback/use-version-choice";

import { titleGuestTarget } from "@lar-media/sdk/react/guest-links";
import { useGuestLinkDialog } from "@lar-media/ui/lib/use-guest-links";
import { TitleGuestLinkDialog, TitleGuestLinks } from "../guests/guest-links";

import { SubtitleButton } from "../subtitle-search";
import { MemberEpisodes } from "./episodes";
import { LocalExtras } from "./local-extras";
import { playTarget, useMyListToggle, watchSearch } from "./play-target";
import type { MyListToggle, PlayTarget } from "./play-target";
import { CollectionRow, MoreLikeThis, TrailerButton, VersionSelect } from "./title-extras";
import { TitleView } from "./title-view";

const mainFile = (title: TitleDetail, chosen: MediaVersion | null): MediaFile | undefined =>
  title.files.find((file) => file.id === chosen?.id) ?? title.files[0];

const NO_VERSIONS: ReadonlyArray<MediaVersion> = [];

/**
 * The versions of what a title's Play button starts: a movie's, or the next episode of a show.
 * The server picks the episode by the same answers as the title's `nextEpisode`, so the two agree.
 */
const usePlayVersions = (title: TitleDetail): ReadonlyArray<MediaVersion> => {
  const platform = usePlatform();
  const versions = usePlatformQuery(platform.movies.titles.versions, { titleId: title.id });

  if (title.kind === "movie") return title.versions;

  return versions.status === "success" ? versions.data : NO_VERSIONS;
};

export function TitleDetailView({
  title,
  mayShareGuests,
  canManage,
}: {
  readonly title: TitleDetail;
  readonly canManage: boolean;
  readonly mayShareGuests: boolean;
}) {
  const platform = usePlatform();
  const editPermission = usePlatformQuery(platform.movies.segments.canEdit, { titleId: title.id });
  const canEdit = editPermission.status === "success" && editPermission.data;
  const guests = useGuestLinkDialog(mayShareGuests);
  const myList = useMyListToggle(title.id, title.inMyList, title.name);
  const versions = usePlayVersions(title);
  const versionChoice = useVersionChoice(versions);
  const file = mainFile(title, title.kind === "movie" ? versionChoice.chosen : null);
  const target = playTarget(title);

  const addToSession = useAddToSession(
    { titleId: title.id, episodeId: target.episodeId ?? null },
    title.name,
  );

  const navigate = useNavigate();
  const version = versions.length > 1 ? versionChoice.chosen?.id : undefined;

  const watch = (start: boolean): void =>
    void navigate({
      to: "/watch/$titleId",
      params: { titleId: title.id },
      search: watchSearch(target.episodeId, start, version),
    });

  useShortcuts([
    {
      hotkey: HOTKEYS["title.play"],
      callback: unlessYielding(() => watch(false)),
      options: { enabled: title.available },
    },
    {
      hotkey: HOTKEYS["title.play-from-start"],
      callback: unlessYielding(() => watch(true)),
      options: { enabled: title.available && target.resuming },
    },
    { hotkey: HOTKEYS["title.my-list"], callback: unlessYielding(() => void myList.toggle()) },
  ]);

  const shareGuests = mayShareGuests
    ? () =>
        guests.show({
          name: title.name,
          target: titleGuestTarget(title.id),
        })
    : null;

  const choices: MemberChoices = { title, target, version, myList, shareGuests, addToSession };

  return (
    <>
      <TitleView
        title={title}
        notice={title.available ? null : <MissingBanner title={title} canManage={canManage} />}
        badges={file === undefined ? [] : fileBadges(file)}
        actions={
          <TitleActions {...choices}>
            {canEdit && versionChoice.chosen !== null ? (
              <SubtitleButton fileId={versionChoice.chosen.id} contextLabel={title.name} />
            ) : null}
            <VersionSelect versions={versions} choice={versionChoice} />
          </TitleActions>
        }
        progress={<WatchProgress title={title} target={target} />}
        file={file}
        episodes={
          title.kind === "show" ? (
            <MemberEpisodes show={title} canEdit={canEdit} />
          ) : (
            <LocalExtras titleId={title.id} />
          )
        }
        rows={
          <>
            {title.collection === null ? null : <CollectionRow titleId={title.id} />}
            <MoreLikeThis titleId={title.id} />
          </>
        }
      />
      {mayShareGuests && guests.selected !== null ? (
        <TitleGuestLinkDialog selected={guests.selected} onClose={guests.close} />
      ) : null}
    </>
  );
}

/** What a member may do from a title's page besides choosing a version. */
interface MemberChoices {
  readonly title: TitleDetail;
  readonly target: PlayTarget;
  readonly version: MediaFileId | undefined;
  readonly myList: MyListToggle;
  /** Opens the guest link dialog; null when the member may not share with guests. */
  readonly shareGuests: (() => void) | null;
  /** Queues what the main button plays in the person's group session; null outside one. */
  readonly addToSession: (() => void) | null;
}

function TitleActions({
  title,
  target,
  version,
  myList,
  shareGuests,
  addToSession,
  children,
}: MemberChoices & { readonly children: ReactNode }) {
  return (
    <>
      <WatchLink title={title} target={target} version={version} start={false} />
      {target.resuming ? <WatchLink title={title} target={target} version={version} start /> : null}
      {children}
      {title.trailer === null ? null : <TrailerButton trailer={title.trailer} name={title.name} />}
      <KeyHint hotkey={HOTKEYS["title.my-list"].defaultHotkey} label={myListLabel(myList)}>
        <Button
          variant="icon"
          size="icon"
          className="size-12"
          aria-pressed={myList.inList}
          aria-label={myListLabel(myList)}
          onClick={() => void myList.toggle()}
        >
          {myList.inList ? <CheckIcon strokeWidth={1.75} /> : <PlusIcon strokeWidth={1.75} />}
        </Button>
      </KeyHint>
      <TitleGuestLinks onClick={shareGuests} />
      {addToSession === null ? null : (
        <Button variant="secondary" size="lg" onClick={addToSession}>
          <ListPlusIcon strokeWidth={1.75} aria-hidden />
          Add to Up next
        </Button>
      )}
    </>
  );
}

const myListLabel = (myList: MyListToggle): string =>
  myList.inList ? "Remove from My List" : "Add to My List";

function WatchLink({
  title,
  target,
  version,
  start,
}: {
  readonly title: TitleDetail;
  readonly target: PlayTarget;
  readonly version: MediaFileId | undefined;
  readonly start: boolean;
}) {
  const missing = !title.available;

  const link = (
    <Link
      to="/watch/$titleId"
      params={{ titleId: title.id }}
      search={watchSearch(target.episodeId, start, version)}
      aria-disabled={missing || undefined}
      tabIndex={missing ? -1 : undefined}
      onClick={(event) => {
        if (missing) event.preventDefault();
      }}
      className={cn(
        start
          ? buttonVariants({ variant: "secondary", size: "lg" })
          : buttonVariants({ size: "lg" }),
        missing && "pointer-events-none opacity-(--opacity-disabled)",
      )}
    >
      {start ? <RotateCcwIcon strokeWidth={1.75} aria-hidden /> : <PlayGlyph />}
      {start ? "Play from start" : target.label}
      {!start && target.resuming && target.positionMs !== null ? (
        <span className="font-mono text-caption/caption opacity-85">
          {formatTimecode(target.positionMs / 1000)}
        </span>
      ) : null}
    </Link>
  );

  return missing ? (
    link
  ) : (
    <KeyHint
      hotkey={HOTKEYS[start ? "title.play-from-start" : "title.play"].defaultHotkey}
      label={start ? "Play from start" : target.label}
    >
      {link}
    </KeyHint>
  );
}

const remainingMs = (title: TitleDetail, target: PlayTarget): number | null => {
  if (target.fraction === null || target.positionMs === null) return null;

  const duration =
    title.kind === "movie" ? title.progress?.durationMs : title.nextEpisode?.progress?.durationMs;

  return duration === undefined ? null : duration - target.positionMs;
};

function WatchProgress({
  title,
  target,
}: {
  readonly title: TitleDetail;
  readonly target: PlayTarget;
}) {
  if (target.fraction === null) return null;

  const remaining = remainingMs(title, target);

  return (
    <div className="flex w-full max-w-105 items-center gap-3">
      <div className="flex h-1 grow overflow-hidden rounded-bar bg-hairline">
        <div className="h-1 bg-accent" style={{ width: `${Math.round(target.fraction * 100)}%` }} />
      </div>
      {remaining === null ? null : (
        <span className="text-label/label text-text-muted">{formatRemaining(remaining)}</span>
      )}
    </div>
  );
}

function MissingBanner({
  title,
  canManage,
}: {
  readonly title: TitleDetail;
  readonly canManage: boolean;
}) {
  const platform = usePlatform();
  const scan = platform.core.libraries.scan;
  const [pending, setPending] = useState(false);

  const rescan = async (): Promise<void> => {
    setPending(true);

    try {
      await scan({ libraryId: title.libraryId });
      toast.success("Scanning the library");
    } catch (cause) {
      toastFailure(cause);
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      role="alert"
      className="flex w-full max-w-200 flex-wrap items-start gap-3.5 rounded-control border border-warning/45 py-4 pr-4 pl-4.5"
    >
      <TriangleAlertIcon className="size-5 shrink-0 text-warning" strokeWidth={1.75} aria-hidden />
      <div className="flex min-w-0 grow basis-0 flex-col gap-1.5">
        <p className="text-body/5 font-semibold text-text">File not found</p>
        <p className="text-label/label text-text-muted">
          The share may be offline, or the file was moved.
        </p>
      </div>
      {canManage ? (
        <button
          type="button"
          disabled={pending}
          onClick={() => void rescan()}
          className="flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-control bg-text pr-3.5 pl-3 text-label/caption font-semibold text-bg hover:bg-text/85 disabled:opacity-(--opacity-disabled)"
        >
          <RefreshCwIcon className="size-4" strokeWidth={1.75} aria-hidden />
          Rescan
        </button>
      ) : null}
    </div>
  );
}
