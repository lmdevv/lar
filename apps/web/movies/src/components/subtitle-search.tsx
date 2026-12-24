import { usePlatform, usePlatformQuery, useSubtitleSearch } from "@lar-media/sdk/react";
import type { Playback } from "@lar-media/sdk/effect";
import { Button } from "@lar-media/ui/components/button";
import { Dialog, DialogContent } from "@lar-media/ui/components/dialog";
import { useMediaServer } from "@lar-media/ui/components/error-reporting";
import { CaptionsIcon, XIcon } from "lucide-react";
import { useState } from "react";
import type { EpisodeId, MediaFileId, TitleId } from "@/lib/catalog";
import { useVersionChoice } from "@/playback/use-version-choice";
import { VersionSelect } from "./browse/title-extras";
import { SubtitleSearchView } from "./subtitle-search-view";

/** Shared by the player and the edition chosen on the title page. */
export function SubtitleSearch({
  fileId,
  compact = false,
  container,
  onChange,
  contextLabel,
  onClose,
}: {
  readonly fileId: MediaFileId;
  readonly compact?: boolean | undefined;
  readonly container?: HTMLElement | undefined;
  readonly onChange?: (change: Playback.SubtitleChange) => void;
  readonly contextLabel?: string | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const state = useSubtitleSearch(useMediaServer(), fileId, onChange);

  return (
    <SubtitleSearchView
      state={state}
      compact={compact}
      container={container}
      contextLabel={contextLabel}
      onClose={onClose}
    />
  );
}

/** Opening an episode fetches its editions only when requested. */
export function EpisodeSubtitles({
  titleId,
  episodeId,
  contextLabel,
  onClose,
}: {
  readonly titleId: TitleId;
  readonly episodeId: EpisodeId;
  readonly contextLabel?: string | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const platform = usePlatform();
  const versions = usePlatformQuery(platform.movies.titles.versions, { titleId, episodeId });
  const choice = useVersionChoice(versions.status === "success" ? versions.data : []);

  if (versions.status !== "success" || choice.chosen === null) {
    return (
      <div className="flex items-center justify-between gap-3 px-4 py-3 text-label/label text-text-muted">
        <span>{versions.status === "loading" ? "Loading…" : "No file available."}</span>
        {onClose === undefined ? null : (
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-inner text-text-muted transition-colors hover:bg-text/8 hover:text-text"
          >
            <XIcon className="size-4" strokeWidth={1.75} aria-hidden />
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {versions.data.length > 1 ? (
        <div className="shrink-0 border-b border-hairline bg-text/3 px-4 py-2.5">
          <VersionSelect versions={versions.data} choice={choice} />
        </div>
      ) : null}
      <SubtitleSearch
        key={choice.chosen.id}
        fileId={choice.chosen.id}
        contextLabel={contextLabel}
        onClose={onClose}
      />
    </div>
  );
}

/** Search and manage the selected edition beside Play. */
export function SubtitleButton({
  fileId,
  contextLabel,
}: {
  readonly fileId: MediaFileId;
  readonly contextLabel?: string | undefined;
}) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        title="Find subtitles"
        aria-label="Find subtitles"
        variant="icon"
        size="icon"
        className="size-12"
        onClick={() => setOpen(true)}
      >
        <CaptionsIcon aria-hidden />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          headless
          title="Find subtitles"
          className="max-h-[min(78dvh,var(--spacing-subtitle-dialog))] overflow-hidden border-text/15 bg-surface/92 backdrop-blur-xl"
        >
          {open ? (
            <SubtitleSearch
              fileId={fileId}
              key={fileId}
              contextLabel={contextLabel}
              onClose={() => setOpen(false)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
