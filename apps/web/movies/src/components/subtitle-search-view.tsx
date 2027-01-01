import {
  ALL_SUBTITLE_LANGUAGES_CODE,
  personalizedSubtitleLanguagePills,
  subtitleLanguageName,
} from "@lar-media/sdk/react";
import type {
  SavedSubtitleRow,
  SubtitleLanguagePill,
  SubtitleSearchState,
} from "@lar-media/sdk/react";
import { Spinner } from "@lar-media/ui/components/spinner";
import { cn } from "@lar-media/ui/lib/utils";
import { CheckIcon, DownloadIcon, SearchIcon, TimerIcon, TimerOffIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

const displayValueForCode = (code: string): string =>
  code === ALL_SUBTITLE_LANGUAGES_CODE ? "" : subtitleLanguageName(code);

export function SubtitleCloseButton({ onClose }: { readonly onClose: () => void }) {
  return (
    <button
      type="button"
      aria-label="Close"
      onClick={onClose}
      className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-inner text-text-muted transition-colors hover:bg-text/8 hover:text-text"
    >
      <XIcon className="size-4" strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/** How a saved subtitle is timed, and the switch between its synced and its original timing. */
function SubtitleTiming({
  track,
  state,
}: {
  readonly track: SavedSubtitleRow;
  readonly state: SubtitleSearchState;
}) {
  const timing = track.timing?.state ?? null;
  const switching = state.pending?.kind === "timing" && state.pending.id === track.id;

  if (timing === "pending" || switching)
    return (
      <span role="status" aria-label={`Syncing ${track.title}`} title="Syncing">
        <Spinner className="size-3" />
      </span>
    );

  if (timing === "fits" || (timing !== null && !state.canEdit)) return null;

  if (timing === "synced" || timing === "original") {
    const synced = timing === "synced";

    return (
      <button
        type="button"
        aria-label={`Synced timing for ${track.title}`}
        aria-pressed={synced}
        title={synced ? "Synced" : "Original timing"}
        disabled={state.busy}
        onClick={() => void state.setTiming(track.id, synced ? "original" : "synced")}
        className="inline-flex cursor-pointer items-center justify-center rounded-bar px-1 py-0.5 text-text-muted transition-colors hover:bg-text/8 hover:text-text disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
      >
        {synced ? (
          <TimerIcon className="size-3 text-success" strokeWidth={2} aria-hidden />
        ) : (
          <TimerOffIcon className="size-3" strokeWidth={2} aria-hidden />
        )}
      </button>
    );
  }

  return state.canEdit ? (
    <button
      type="button"
      aria-label={`Sync ${track.title}`}
      title={timing === "unproven" ? "No sync found. Try again" : "Sync"}
      disabled={state.busy}
      onClick={() => void state.setTiming(track.id, "check")}
      className="inline-flex cursor-pointer items-center justify-center rounded-bar px-1 py-0.5 text-text-muted transition-colors hover:bg-text/8 hover:text-text disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
    >
      <TimerIcon className="size-3" strokeWidth={2} aria-hidden />
    </button>
  ) : null;
}

export function SubtitleSearchView({
  state,
  compact = false,
  contextLabel,
  onClose,
}: {
  readonly state: SubtitleSearchState;
  readonly compact?: boolean | undefined;
  readonly contextLabel?: string | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const [query, setQuery] = useState(() => displayValueForCode(state.language));
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  if (dismissedError !== null && state.error === null) setDismissedError(null);

  const visibleError = state.error !== null && state.error !== dismissedError ? state.error : null;
  const trimmedQuery = query.trim();

  const pills = personalizedSubtitleLanguagePills({
    recent: state.recentLanguages,
    saved: state.savedRows.map((row) => row.language),
    query,
    limit: 6,
  });

  const activeCode = state.searched
    ? state.searchedLanguage
    : state.pending?.kind === "search"
      ? state.language
      : null;

  const submitSearch = (): void => {
    if (state.busy) return;

    setDismissedError(null);
    void state.search(query);
  };

  const selectPill = (pill: SubtitleLanguagePill): void => {
    if (state.busy) return;

    if (trimmedQuery !== "") setQuery("");

    setDismissedError(null);
    void state.search(pill.code);
  };

  const handleClear = (): void => {
    setQuery("");
    setDismissedError(state.error);
    state.setLanguage(ALL_SUBTITLE_LANGUAGES_CODE);
    inputRef.current?.focus();
  };

  const showResults = state.pending?.kind === "search" || state.searched;

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", compact && "gap-2")}>
      <form
        className={cn(
          "flex shrink-0 items-center gap-2.5",
          compact ? "rounded-control border border-hairline bg-surface px-2.5 py-2" : "px-4 py-3",
        )}
        onSubmit={(event) => {
          event.preventDefault();
          submitSearch();
        }}
      >
        <SearchIcon className="size-4 shrink-0 text-text-muted" strokeWidth={1.75} aria-hidden />
        <input
          ref={inputRef}
          type="text"
          aria-label="Language"
          placeholder="Type a language (English, Español, 日本語)…"
          autoComplete="off"
          spellCheck={false}
          value={query}
          disabled={state.busy}
          onChange={(event) => setQuery(event.target.value)}
          className={cn(
            "min-w-0 flex-1 bg-transparent font-sans text-text caret-accent outline-none placeholder:text-text-muted disabled:cursor-not-allowed disabled:opacity-(--opacity-disabled)",
            compact ? "text-label/label" : "text-body/label",
          )}
        />
        {query !== "" && !state.busy ? (
          <button
            type="button"
            aria-label="Clear language"
            onClick={handleClear}
            className="shrink-0 cursor-pointer rounded-inner px-1.5 py-0.5 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/8 hover:text-text"
          >
            Clear
          </button>
        ) : null}
        {contextLabel !== undefined && contextLabel !== "" ? (
          <span
            title={contextLabel}
            className="max-w-28 shrink-0 truncate text-caption/caption text-text-muted sm:max-w-42"
          >
            {contextLabel}
          </span>
        ) : null}
        {onClose === undefined ? null : <SubtitleCloseButton onClose={onClose} />}
      </form>

      <div
        role="group"
        aria-label="Quick picks"
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-1.5",
          compact ? "px-0.5 pb-1" : "px-4 pb-2.5",
        )}
      >
        {pills.length === 0 ? (
          <span className="text-caption/caption text-text-muted">
            No matching language. Press Enter to search.
          </span>
        ) : (
          pills.map((pill) => {
            const active = activeCode === pill.code;
            const showNative = trimmedQuery !== "" && pill.nativeName !== null;

            return (
              <button
                key={pill.code || "all"}
                type="button"
                disabled={state.busy}
                aria-pressed={active}
                onClick={() => selectPill(pill)}
                className={cn(
                  "cursor-pointer rounded-inner border px-2.5 py-1 text-caption/caption font-medium transition-colors disabled:pointer-events-none disabled:opacity-(--opacity-disabled)",
                  active
                    ? "border-text/20 bg-text/15 text-text"
                    : "border-transparent bg-text/6 text-text-muted hover:bg-text/10 hover:text-text",
                )}
              >
                {showNative ? `${pill.name} · ${pill.nativeName}` : pill.name}
              </button>
            );
          })
        )}
      </div>

      {visibleError === null ? null : (
        <div
          role="alert"
          className={cn(
            "shrink-0 rounded-control border border-danger/30 bg-danger/10 px-3 py-2 text-caption/caption text-danger",
            !compact && "mx-4 mb-2",
          )}
        >
          {visibleError}
        </div>
      )}

      {showResults ? (
        <div
          className={cn(
            "flex min-h-0 flex-col overflow-y-auto overscroll-contain",
            compact ? "max-h-56 gap-1 py-1" : "max-h-72 gap-0.5 px-2 pb-2",
          )}
        >
          {state.pending?.kind === "search" ? (
            <div
              role="status"
              className="flex items-center justify-center gap-2 px-3 py-4 text-label/label text-text-muted"
            >
              <Spinner />
              <span>Searching subtitles…</span>
            </div>
          ) : state.empty ? (
            <p role="status" className="px-3 py-4 text-center text-label/label text-text-muted">
              No matching subtitles found. Try another language or All languages.
            </p>
          ) : state.resultRows.length === 0 ? (
            <p className="px-3 py-4 text-center text-label/label text-text-muted">
              All matching subtitles are already on file.
            </p>
          ) : (
            state.resultRows.map((track) => {
              const downloading =
                state.pending?.kind === "download" && state.pending.providerId === track.providerId;

              return (
                <button
                  key={track.providerId}
                  type="button"
                  disabled={state.busy || !state.canEdit}
                  onClick={() => void state.download(track.providerId)}
                  className={cn(
                    "group/match flex w-full cursor-pointer items-center justify-between gap-3 rounded-control text-left transition-colors hover:bg-text/7 disabled:pointer-events-none disabled:opacity-(--opacity-disabled)",
                    compact ? "px-2 py-2" : "px-2.5 py-2",
                  )}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <span
                      title={track.title}
                      className="min-w-0 truncate text-label/label font-medium text-text"
                    >
                      {track.title}
                    </span>
                    <span className="shrink-0 text-caption/caption text-text-muted">
                      {subtitleLanguageName(track.language)}
                    </span>
                    {track.hearingImpaired ? (
                      <span className="shrink-0 rounded-bar bg-text/8 px-1.5 py-0.5 text-micro/caption font-medium text-text-muted">
                        SDH
                      </span>
                    ) : null}
                    {track.exact === true ? (
                      <span
                        title="Made for this file"
                        className="shrink-0 rounded-bar bg-success/15 px-1.5 py-0.5 text-micro/caption font-medium text-success"
                      >
                        Exact
                      </span>
                    ) : null}
                  </span>
                  {state.canEdit ? (
                    <span className="flex shrink-0 items-center gap-1.5 text-caption/caption font-medium text-text-muted transition-colors group-hover/match:text-text">
                      {downloading ? (
                        <>
                          <Spinner className="size-3.5" />
                          <span>Adding…</span>
                        </>
                      ) : (
                        <>
                          <DownloadIcon className="size-3.5" strokeWidth={1.75} aria-hidden />
                          <span>Add</span>
                        </>
                      )}
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      ) : null}

      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-hairline text-caption/caption text-text-muted",
          compact ? "pt-2" : "bg-text/2 px-4 py-2",
        )}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {state.savedRows.length > 0 ? (
            <>
              <span className="font-medium text-text-muted">On file</span>
              {state.savedRows.map((track) => {
                const removing = state.pending?.kind === "remove" && state.pending.id === track.id;

                return (
                  <span
                    key={track.id}
                    title={track.title}
                    className="inline-flex items-center gap-1 rounded-inner border border-hairline bg-surface-raised py-0.5 pr-1 pl-2 text-caption/caption font-medium text-text"
                  >
                    <CheckIcon
                      className="size-3 shrink-0 text-success"
                      strokeWidth={2.25}
                      aria-hidden
                    />
                    <span>
                      {subtitleLanguageName(track.language)}
                      {track.hearingImpaired ? " (SDH)" : ""}
                    </span>
                    <SubtitleTiming track={track} state={state} />
                    {state.canEdit ? (
                      <button
                        type="button"
                        aria-label={`Remove ${track.title}`}
                        disabled={state.busy}
                        onClick={() => void state.remove(track.id)}
                        className="ml-0.5 inline-flex cursor-pointer items-center justify-center rounded-bar px-1 py-0.5 text-text-muted transition-colors hover:bg-text/8 hover:text-text disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
                      >
                        {removing ? (
                          <span className="text-micro/caption">Removing…</span>
                        ) : (
                          <XIcon className="size-3" strokeWidth={2} aria-hidden />
                        )}
                      </button>
                    ) : null}
                  </span>
                );
              })}
            </>
          ) : (
            <span className="text-text-muted">No subtitles saved yet</span>
          )}
        </div>
        {state.canEdit ? (
          <span className="shrink-0 text-text-muted">Click any row to add</span>
        ) : null}
      </div>
    </div>
  );
}
