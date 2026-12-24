/**
 * `@lar-media/sdk/react`: the SDK in React. `PlatformProvider` opens the platform deployment's client:
 * `usePlatform()` gives every command as a Promise method and `usePlatformQuery` follows a query.
 * Queries return a state instead of throwing; commands return Promises that reject with the SDK's
 * tagged errors.
 */
import { Struct } from "effect";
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
  DEFAULT_SUBTITLE_PILL_LANGUAGES,
  MAX_RECENT_SUBTITLE_LANGUAGES,
  SUBTITLE_LANGUAGES,
  filterSubtitleLanguages,
  friendlySubtitleError,
  personalizedSubtitleLanguagePills,
  recordRecentSubtitleLanguage,
  resolveSubtitleLanguage,
  subtitleLanguageName,
} from "./subtitle-languages";
import type {
  PersonalizedSubtitleLanguagePillsParams,
  ResolvedSubtitleLanguage,
  SubtitleLanguage,
  SubtitleLanguagePill,
} from "./subtitle-languages";
import type { KeyValueStore } from "./token-storage";

export type { QueryState } from "./query-watch";

export type { SaveAnswers, SavedAnswersFile } from "./platform/saved-answers";

export {
  ALL_SUBTITLE_LANGUAGES_CODE,
  DEFAULT_SUBTITLE_PILL_LANGUAGES,
  MAX_RECENT_SUBTITLE_LANGUAGES,
  SUBTITLE_LANGUAGES,
  filterSubtitleLanguages,
  friendlySubtitleError,
  personalizedSubtitleLanguagePills,
  recordRecentSubtitleLanguage,
  resolveSubtitleLanguage,
  subtitleLanguageName,
};

export type {
  PersonalizedSubtitleLanguagePillsParams,
  ResolvedSubtitleLanguage,
  SubtitleLanguage,
  SubtitleLanguagePill,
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

/** In-flight subtitle search, download, or removal action. */
export type SubtitleSearchPending =
  | { readonly kind: "search" }
  | { readonly kind: "download"; readonly providerId: number }
  | { readonly kind: "remove"; readonly id: string };

/** A saved subtitle track from Convex or an unsaved OpenSubtitles match (`id: null`). */
export type SubtitleSearchRow =
  | MediaCommandResult<"subtitles.download">
  | (MediaCommandResult<"subtitles.search">[number] & { readonly id: null });

const EMPTY_RECENT_LANGUAGES: ReadonlyArray<string> = [];

const sameLanguageList = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && left.every((code, index) => code === right[index]);

/** State and actions returned by `useSubtitleSearch`. */
export interface SubtitleSearchState {
  readonly language: string;
  readonly setLanguage: (language: string) => void;
  readonly recentLanguages: ReadonlyArray<string>;
  readonly busy: boolean;
  readonly pending: SubtitleSearchPending | null;
  readonly search: (overrideLanguage?: string) => Promise<void>;
  readonly download: (providerId: number) => Promise<void>;
  readonly remove: (id: string) => Promise<void>;
  readonly error: string | null;
  readonly canEdit: boolean;
  readonly empty: boolean;
  readonly searched: boolean;
  readonly searchedLanguage: string | null;
  readonly savedRows: ReadonlyArray<MediaCommandResult<"subtitles.download">>;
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
  const [language, setLanguage] = useState(ALL_SUBTITLE_LANGUAGES_CODE);

  const [optimisticRecent, setOptimisticRecent] = useState<{
    readonly base: ReadonlyArray<string>;
    readonly value: ReadonlyArray<string>;
  } | null>(null);

  const [results, setResults] = useState<{
    readonly filter: string;
    readonly matches: MediaCommandResult<"subtitles.search">;
  } | null>(null);

  const [pending, setPending] = useState<SubtitleSearchPending | null>(null);
  const [error, setError] = useState<string | null>(null);
  const savedRows = list.status === "success" ? list.data.tracks : [];

  const syncedRecent =
    settings.status === "success"
      ? settings.data.user.recentSubtitleLanguages
      : EMPTY_RECENT_LANGUAGES;

  const recentLanguages =
    optimisticRecent !== null && sameLanguageList(syncedRecent, optimisticRecent.base)
      ? optimisticRecent.value
      : syncedRecent;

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

    if (overrideLanguage !== undefined) setLanguage(filter);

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

      const next = recordRecentSubtitleLanguage(recentLanguages, track.language);

      if (!sameLanguageList(recentLanguages, next)) {
        setOptimisticRecent({ base: syncedRecent, value: next });
        void platform.core.settings
          .set({ recentSubtitleLanguages: [...next] })
          .catch(() => undefined);
      }

      onChange?.({ fileId, track });
    });

  const remove = (id: string): Promise<void> =>
    run({ kind: "remove", id }, async () => {
      await media.run("subtitles.remove", { ...target, id });
      onChange?.({ fileId, remove: id });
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
