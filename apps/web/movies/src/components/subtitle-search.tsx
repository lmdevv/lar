import { usePlatform, usePlatformQuery, useSubtitleSearch } from "@lar-media/sdk/react";
import type { Playback } from "@lar-media/sdk/effect";
import { useMediaServer } from "@lar-media/ui/components/error-reporting";
import { Button } from "@lar-media/ui/components/button";
import { Dialog, DialogContent, DialogBody } from "@lar-media/ui/components/dialog";
import { Input } from "@lar-media/ui/components/input";
import { CaptionsIcon } from "lucide-react";
import { useState } from "react";
import type { MediaFileId, TitleId, EpisodeId } from "@/lib/catalog";
import { useVersionChoice } from "@/playback/use-version-choice";
import { VersionSelect } from "./browse/title-extras";

/** Shared by the player and the edition chosen on the title page. */
export function SubtitleSearch({
  fileId,
  onChange,
}: {
  readonly fileId: MediaFileId;
  readonly onChange?: (change: Playback.SubtitleChange) => void;
}) {
  const state = useSubtitleSearch(useMediaServer(), fileId, onChange);

  return (
    <div className="flex flex-col gap-3">
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();

          if (!state.busy) void state.search();
        }}
      >
        <Input
          aria-label="Language code"
          placeholder="Language (en, fr…)"
          value={state.language}
          onChange={(event) => state.setLanguage(event.target.value)}
          maxLength={6}
          disabled={state.busy}
        />
        <Button type="submit" disabled={state.busy}>
          Search
        </Button>
      </form>
      {state.error === null ? null : <p role="alert">{state.error}</p>}
      {state.busy ? (
        <p role="status">Working…</p>
      ) : state.empty ? (
        <p role="status">No matches found.</p>
      ) : null}
      {state.rows.map((track) => (
        <div
          key={track.providerId}
          className="flex items-center justify-between gap-3 border-t border-hairline pt-2 text-label/label"
        >
          <span className="min-w-0 wrap-anywhere">
            {track.language.toUpperCase()} · {track.title}
            {track.hearingImpaired ? " · SDH" : ""}
          </span>
          {track.id !== null ? (
            state.canEdit ? (
              <Button
                variant="secondary"
                disabled={state.busy}
                onClick={() => void state.remove(track.id)}
              >
                Remove
              </Button>
            ) : (
              <span>Saved</span>
            )
          ) : state.canEdit ? (
            <Button
              variant="secondary"
              disabled={state.busy}
              onClick={() => void state.download(track.providerId)}
            >
              Download
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** Opening an episode fetches its editions only when requested. */
export function EpisodeSubtitles({
  titleId,
  episodeId,
}: {
  readonly titleId: TitleId;
  readonly episodeId: EpisodeId;
}) {
  const platform = usePlatform();
  const versions = usePlatformQuery(platform.movies.titles.versions, { titleId, episodeId });
  const choice = useVersionChoice(versions.status === "success" ? versions.data : []);

  return versions.status === "success" && choice.chosen !== null ? (
    <>
      <VersionSelect versions={versions.data} choice={choice} />
      <SubtitleSearch key={choice.chosen.id} fileId={choice.chosen.id} />
    </>
  ) : (
    <p>{versions.status === "loading" ? "Loading…" : "No file available."}</p>
  );
}

/** Search and manage the selected edition beside Play. */
export function SubtitleButton({ fileId }: { readonly fileId: MediaFileId }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        aria-label="Find subtitles"
        variant="icon"
        size="icon"
        className="size-12"
        onClick={() => setOpen(true)}
      >
        <CaptionsIcon aria-hidden />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="OpenSubtitles">
          <DialogBody>{open ? <SubtitleSearch fileId={fileId} key={fileId} /> : null}</DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
