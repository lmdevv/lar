/**
 * `@lar-media/sdk/react`: the SDK in React. `PlatformProvider` opens the platform deployment's client:
 * `usePlatform()` gives every command as a Promise method and `usePlatformQuery` follows a query.
 * Queries return a state instead of throwing; commands return Promises that reject with the SDK's
 * tagged errors.
 */
import { Struct } from "effect";
import { withoutFailed } from "@lar-media/contracts/artist-artwork";
import type { ArtistHeroInput } from "@lar-media/contracts/artist-artwork";
import { MediaFileId } from "@lar-media/contracts/ids";
import type { MediaCommandResult } from "@lar-media/contracts/media-commands";
import type { SubtitleChange } from "./playback";
import type { MediaServer } from "./media-server";
import type { ReactNode } from "react";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { AuthStatus } from "./auth";
import type { Id, Params, PromiseQuery } from "./platform/command";
import { createPlatform } from "./platform/promise";
import type { PlatformSdk } from "./platform/promise";
import * as QueryWatch from "./query-watch";
import type { QueryState } from "./query-watch";
import type { SaveAnswers } from "./platform/saved-answers";
import type { SharedStore } from "./shared-store";
import {
  ALL_SUBTITLE_LANGUAGES_CODE,
  friendlySubtitleError,
  personalizedSubtitleLanguagePills,
  recordRecentSubtitleLanguage,
  resolveSubtitleLanguage,
  subtitleLanguageName,
} from "./subtitle-languages";
import type { SubtitleLanguage, SubtitleLanguagePill } from "./subtitle-languages";
import type { KeyValueStore } from "./token-storage";

export type { QueryState } from "./query-watch";

export type { SaveAnswers, SavedAnswersFile } from "./platform/saved-answers";

export {
  ALL_SUBTITLE_LANGUAGES_CODE,
  personalizedSubtitleLanguagePills,
  resolveSubtitleLanguage,
  subtitleLanguageName,
};

export type { SubtitleLanguage, SubtitleLanguagePill };

const NO_FAILED_URLS: ReadonlySet<string> = new Set();

/**
 * `artist` with only the images that load, and the function that reports one that didn't. A
 * failure is kept by URL, so a new image is tried even where the old one failed.
 */
export const useLoadableArtist = (
  artist: ArtistHeroInput,
): readonly [loadable: ArtistHeroInput, markFailed: (url: string) => void] => {
  const [failed, setFailed] = useState(NO_FAILED_URLS);

  return [
    withoutFailed(artist, failed),
    (url) => setFailed((current) => (current.has(url) ? current : new Set([...current, url]))),
  ];
};

/** The session's status, read by every `usePlatformStatus` from one subscription. */
interface StatusStore {
  readonly subscribe: (onChange: () => void) => () => void;
  readonly read: () => AuthStatus;
}

interface OpenPlatform {
  readonly platform: PlatformSdk;
  readonly status: StatusStore;
}

const PlatformContext = createContext<OpenPlatform | null>(null);

const followStatus = (platform: PlatformSdk): StatusStore => {
  let status: AuthStatus = "loading";
  const listeners = new Set<() => void>();

  void platform.session.onStatus((next) => {
    status = next;

    for (const listener of listeners) listener();
  });

  return {
    subscribe: (onChange) => {
      listeners.add(onChange);

      return () => {
        listeners.delete(onChange);
      };
    },
    read: () => status,
  };
};

/** Props for `PlatformProvider`. */
export interface PlatformProviderProps {
  /** The platform deployment's URL. */
  readonly url: string;
  /** The media server's sign-in boundary, where every sign-in goes (ADR 0007). */
  readonly signInUrl: string;
  /**
   * Where the session lives: a `SharedStore` the origin's clients share, such as IndexedDB from
   * `openIndexedDb`, or a store this client owns. Pass the same object on every render: a new one
   * opens a new client and remounts the tree.
   */
  readonly storage: KeyValueStore | SharedStore;
  /**
   * The key the session is stored under; `lar.session` when omitted, which every client on the
   * origin shares, so one sign-in serves them all (ADR 0020).
   */
  readonly storageKey?: string;
  /**
   * The queries whose answers the client saves for the next launch, and where (`SaveAnswers`);
   * nothing is saved when omitted. Pass the same object on every render: a new one opens a new
   * client.
   */
  readonly saved?: SaveAnswers | undefined;
  readonly children: ReactNode;
}

/**
 * Opens the platform client for the tree over its own WebSocket. The client is created and
 * disposed by one effect, so React's development double mount never leaves a disposed client in
 * use; children render once it exists.
 */
export const PlatformProvider = (props: PlatformProviderProps): ReactNode => {
  const { url, signInUrl, storage, storageKey, saved } = props;
  const [open, setOpen] = useState<OpenPlatform | null>(null);

  useEffect(() => {
    const platform = createPlatform({
      url,
      signInUrl,
      connection: "websocket",
      storage,
      storageKey,
      saved,
    });

    setOpen({ platform, status: followStatus(platform) });

    return () => {
      setOpen(null);
      void platform.dispose();
    };
  }, [url, signInUrl, storage, storageKey, saved]);

  if (open === null) return null;

  return <PlatformContext.Provider value={open}>{props.children}</PlatformContext.Provider>;
};

const openedOncePerClient = new WeakMap<PlatformSdk, OpenPlatform>();

const openOf = (platform: PlatformSdk): OpenPlatform => {
  const known = openedOncePerClient.get(platform);

  if (known !== undefined) return known;

  const open = { platform, status: followStatus(platform) };

  openedOncePerClient.set(platform, open);

  return open;
};

/** Props for `PlatformClientProvider`. */
export interface PlatformClientProviderProps {
  /** A client from `createPlatform` that the caller keeps open, and disposes if ever. */
  readonly platform: PlatformSdk;
  readonly children: ReactNode;
}

/**
 * Provides a platform client its caller opened, such as the one a web app's entry point opens for
 * the page's lifetime so its route loaders reach the same client as its screens.
 */
export const PlatformClientProvider = ({
  platform,
  children,
}: PlatformClientProviderProps): ReactNode => {
  const open = useMemo(() => openOf(platform), [platform]);

  return <PlatformContext.Provider value={open}>{children}</PlatformContext.Provider>;
};

/**
 * Every platform command as a Promise method, such as `usePlatform().core.server.info()`, and the
 * session. The same object for the provider's lifetime.
 *
 * @throws When used outside `PlatformProvider` or `PlatformClientProvider`, a programming error.
 */
export const usePlatform = (): PlatformSdk => useOpenPlatform().platform;

const useOpenPlatform = (): OpenPlatform => {
  const open = useContext(PlatformContext);

  if (open === null) throw new Error("usePlatform must be used inside PlatformProvider");

  return open;
};

// SAFETY: a type predicate, not checked by the compiler. An arguments object is never the string
// `"skip"`.
const isSkipped = <Args,>(params: Params<Args> | readonly ["skip"]): params is readonly ["skip"] =>
  params[0] === "skip";

/**
 * Follows a platform query, re-rendering on every change: `usePlatformQuery(platform.core.server.info)`.
 * Pass `"skip"` in place of the arguments to wait. Network failures and rate limiting retry with
 * backoff first; a failure carries `retry` for a Try again button.
 */
export const usePlatformQuery = <Args, Result>(
  method: PromiseQuery<Args, Result>,
  ...params: Params<Args> | readonly ["skip"]
): QueryState<Result> => {
  const key = isSkipped(params) ? null : JSON.stringify(params[0] ?? {});

  const watchFor = (): QueryWatch.QueryWatch<Result> =>
    isSkipped(params) ? QueryWatch.skipped : method.watch(...params);

  // State rather than a memo: React may drop a memo, which would restart a live subscription.
  const [held, setHeld] = useState(() => ({ method, key, watch: watchFor() }));
  let current = held;

  if (held.method !== method || held.key !== key) {
    current = { method, key, watch: watchFor() };
    setHeld(current);
  }

  const { watch } = current;

  return useSyncExternalStore(watch.subscribe, watch.getSnapshot, watch.getSnapshot);
};

/**
 * The platform session's status: `loading` until the stored session has been read. Every caller
 * reads one subscription the provider holds, so a component that mounts later sees the status at
 * once.
 */
export const usePlatformStatus = (): AuthStatus => {
  const { status } = useOpenPlatform();

  return useSyncExternalStore(status.subscribe, status.read, status.read);
};

export type SubtitleSearchPending =
  | { readonly kind: "search" }
  | { readonly kind: "download"; readonly providerId: number }
  | { readonly kind: "remove"; readonly id: string }
  | { readonly kind: "timing"; readonly id: string };

/** A downloaded subtitle, and how the server times it. */
export type SavedSubtitleRow = Awaited<
  ReturnType<PlatformSdk["movies"]["files"]["subtitles"]>
>["tracks"][number];

export type SubtitleSearchRow =
  | SavedSubtitleRow
  | (MediaCommandResult<"subtitles.search">[number] & { readonly id: null });

const EMPTY_RECENT_LANGUAGES: ReadonlyArray<string> = [];

const sameLanguageList = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && left.every((code, index) => code === right[index]);

export interface SubtitleSearchState {
  readonly language: string;
  readonly setLanguage: (language: string) => void;
  readonly recentLanguages: ReadonlyArray<string>;
  readonly busy: boolean;
  readonly pending: SubtitleSearchPending | null;
  readonly search: (overrideLanguage?: string) => Promise<void>;
  readonly download: (providerId: number) => Promise<void>;
  readonly remove: (id: string) => Promise<void>;
  /** Times a saved subtitle again, or shows it with its synced or its original timing. */
  readonly setTiming: (id: string, to: "check" | "synced" | "original") => Promise<void>;
  readonly error: string | null;
  readonly canEdit: boolean;
  readonly empty: boolean;
  readonly searched: boolean;
  readonly searchedLanguage: string | null;
  readonly savedRows: ReadonlyArray<SavedSubtitleRow>;
  readonly resultRows: ReadonlyArray<MediaCommandResult<"subtitles.search">[number]>;
  readonly rows: ReadonlyArray<SubtitleSearchRow>;
}

/** Subtitle controls for one mounted edition. A search only runs on an explicit request. */
export function useSubtitleSearch(
  media: MediaServer,
  fileId: Id<"mediaFiles">,
  onChange?: (change: SubtitleChange) => void,
): SubtitleSearchState {
  const platform = usePlatform();
  const list = usePlatformQuery(platform.movies.files.subtitles, { fileId });
  const settings = usePlatformQuery(platform.core.settings.get, {});
  const [language, setLanguageState] = useState(ALL_SUBTITLE_LANGUAGES_CODE);

  const [optimisticRecent, setOptimisticRecent] = useState<{
    readonly base: ReadonlyArray<string>;
    readonly value: ReadonlyArray<string>;
    readonly inFlight: boolean;
  } | null>(null);

  const [results, setResults] = useState<{
    readonly filter: string;
    readonly matches: MediaCommandResult<"subtitles.search">;
  } | null>(null);

  const [pending, setPending] = useState<SubtitleSearchPending | null>(null);
  const [error, setError] = useState<string | null>(null);
  const savedRows = list.status === "success" ? list.data.tracks : [];
  const settingsReady = settings.status === "success";

  const syncedRecent = settingsReady
    ? settings.data.user.recentSubtitleLanguages
    : EMPTY_RECENT_LANGUAGES;

  const syncedRecentRef = useRef(syncedRecent);
  syncedRecentRef.current = syncedRecent;
  const settingsReadyRef = useRef(settingsReady);
  settingsReadyRef.current = settingsReady;

  const showOptimistic =
    optimisticRecent !== null &&
    !sameLanguageList(syncedRecent, optimisticRecent.value) &&
    (optimisticRecent.inFlight || sameLanguageList(syncedRecent, optimisticRecent.base));

  const recentLanguages = showOptimistic ? optimisticRecent.value : syncedRecent;

  const recentLanguagesRef = useRef(recentLanguages);
  recentLanguagesRef.current = recentLanguages;
  const recentWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightWritesRef = useRef(0);

  const setLanguage = (next: string): void => {
    setLanguageState(next);

    if (next === ALL_SUBTITLE_LANGUAGES_CODE) setError(null);
  };

  const target = { fileId: MediaFileId.make(fileId) };

  const run = async (action: SubtitleSearchPending, operation: () => Promise<void>) => {
    setPending(action);
    setError(null);

    try {
      await operation();
    } catch (cause) {
      setError(friendlySubtitleError(cause));
    } finally {
      setPending(null);
    }
  };

  const search = async (overrideLanguage?: string): Promise<void> => {
    const resolved = resolveSubtitleLanguage(overrideLanguage ?? language);

    if (!resolved.ok) {
      setError(resolved.message);

      return;
    }

    const filter = resolved.code;

    if (overrideLanguage !== undefined) setLanguageState(filter);

    await run({ kind: "search" }, async () => {
      setResults(null);

      const matches = await media.run(
        "subtitles.search",
        filter === ALL_SUBTITLE_LANGUAGES_CODE ? target : { ...target, language: filter },
      );

      setResults({ filter, matches });
    });
  };

  const download = (providerId: number): Promise<void> =>
    run({ kind: "download", providerId }, async () => {
      const filter = results?.filter ?? ALL_SUBTITLE_LANGUAGES_CODE;
      const params = { ...target, providerId };

      const track = await media.run(
        "subtitles.download",
        filter === ALL_SUBTITLE_LANGUAGES_CODE ? params : { ...params, language: filter },
      );

      const current = recentLanguagesRef.current;
      const next = recordRecentSubtitleLanguage(current, track.language);

      if (!sameLanguageList(current, next)) {
        recentLanguagesRef.current = next;

        if (settingsReadyRef.current) {
          inFlightWritesRef.current += 1;
          setOptimisticRecent({ base: syncedRecentRef.current, value: next, inFlight: true });
          recentWriteChainRef.current = recentWriteChainRef.current
            .catch(() => undefined)
            .then(() => platform.core.settings.set({ recentSubtitleLanguages: [...next] }))
            .then(() => {
              inFlightWritesRef.current -= 1;

              if (inFlightWritesRef.current === 0) {
                setOptimisticRecent((cur) =>
                  cur?.value === next
                    ? { base: syncedRecentRef.current, value: next, inFlight: false }
                    : cur,
                );
              }

              return undefined;
            })
            .catch(() => {
              inFlightWritesRef.current -= 1;
              setOptimisticRecent((cur) => (cur?.value === next ? null : cur));
            });
        } else {
          setOptimisticRecent({ base: syncedRecentRef.current, value: next, inFlight: false });
        }
      }

      onChange?.({ fileId, track });
    });

  const remove = (id: string): Promise<void> =>
    run({ kind: "remove", id }, async () => {
      await media.run("subtitles.remove", { ...target, id });
      onChange?.({ fileId, remove: id });
    });

  const setTiming = (id: string, to: "check" | "synced" | "original"): Promise<void> =>
    run({ kind: "timing", id }, async () => {
      await (to === "check"
        ? media.run("subtitles.sync", { ...target, id })
        : media.run("subtitles.timing", { ...target, id, timing: to }));
    });

  const resultRows = (results?.matches ?? []).filter(
    (match) => !savedRows.some((track) => track.providerId === match.providerId),
  );

  return {
    language,
    setLanguage,
    recentLanguages,
    busy: pending !== null,
    pending,
    search,
    download,
    remove,
    setTiming,
    error: list.status === "error" ? "Could not read subtitles." : error,
    canEdit: list.status === "success" && list.data.canEdit,
    empty: results?.matches.length === 0,
    searched: results !== null,
    searchedLanguage: results?.filter ?? null,
    savedRows,
    resultRows,
    rows: [...savedRows, ...resultRows.map((match) => Struct.assign(match, { id: null }))],
  };
}
