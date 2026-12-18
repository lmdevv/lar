import { useState } from "react";

import type { PlatformSdk } from "./platform/promise";
import { usePlatform, usePlatformQuery } from "./react";

type Lists = PlatformSdk["movies"]["playlists"];

/** The caller's current level on a playlist. */
export type VideoPlaylist = Awaited<ReturnType<Lists["list"]>>["page"][number];

/** An individual occurrence, including an opaque placeholder for restricted content. */
export type VideoEntry = Awaited<ReturnType<Lists["items"]>>["page"][number];

/** A playable successor, chosen after applying the caller's library access. */
export type Following = Awaited<ReturnType<Lists["following"]>>["page"][number];

/** Keep duplicate button presses from submitting an edit twice and surface server refusals. */
const usePlaylistAction = () => {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  const run = async <T,>(action: () => Promise<T>, done?: () => void) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);

    try {
      await action();
      done?.();
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  return { run, busy, failure };
};

/** Entry edits use stable anchors so a concurrent edit cannot target a different video. */
export const usePlaylistEntries = (playlist: VideoPlaylist, rows: readonly VideoEntry[]) => {
  const {
    movies: { playlists },
  } = usePlatform();

  const action = usePlaylistAction();
  const { playlistId } = playlist;

  const move = (index: number, offset: -1 | 1) => {
    const item = rows[index];

    if (item === undefined || rows[index + offset] === undefined) return;
    const after = rows[offset === 1 ? index + 1 : index - 2];
    const target = { playlistId, itemId: item.itemId };
    void action.run(() =>
      playlists.moveItem(after === undefined ? target : { ...target, afterItemId: after.itemId }),
    );
  };

  const remove = (itemId: VideoEntry["itemId"]) =>
    void action.run(() => playlists.removeItem({ playlistId, itemId }));

  return { ...action, move, remove };
};

/** A show can be added whole or narrowed to one season or episode. */
export const useVideoPicker = (playlistId: VideoPlaylist["playlistId"]) => {
  const { movies } = usePlatform();
  const action = usePlaylistAction();
  const [search, setSearch] = useState("");
  const [show, setShow] = useState<Following["video"]["titleId"]>();
  const [season, setSeason] = useState<number>();
  const query = search.trim();

  const results = usePlatformQuery(
    movies.titles.search,
    ...(query === "" || show !== undefined
      ? (["skip"] as const)
      : ([{ query, limit: 20 }] as const)),
  );

  const detail = usePlatformQuery(
    movies.titles.get,
    ...(show === undefined ? (["skip"] as const) : ([{ titleId: show }] as const)),
  );

  const choose = (id: typeof show) => {
    setShow(id);
    setSeason(undefined);
  };

  const add = (source: Omit<Parameters<Lists["add"]>[0], "playlistId">) =>
    void action.run(
      () => movies.playlists.add({ playlistId, ...source }),
      () => {
        choose(undefined);
        setSearch("");
      },
    );

  return {
    ...action,
    search,
    setSearch,
    choose,
    season,
    setSeason,
    add,
    show: detail.status === "success" ? detail.data : null,
    results: results.status === "success" ? results.data : [],
    empty: results.status === "success" && results.data.length === 0,
    failure:
      action.failure ??
      (results.status === "error"
        ? results.error
        : detail.status === "error"
          ? detail.error
          : null),
  };
};

/** Reads and edits the household grant separately from named shares. */
export const useVideoSharing = (playlistId: VideoPlaylist["playlistId"]) => {
  const {
    movies: { playlists },
  } = usePlatform();

  const action = usePlaylistAction();
  const state = usePlatformQuery(playlists.sharing, { playlistId });
  const shares = state.status === "success" ? state.data : null;
  const household = shares?.household === true;

  const toggle = () =>
    void action.run(() => playlists.visibility({ playlistId, household: !household }));

  const person = (userId: Parameters<Lists["share"]>[0]["userId"]) => {
    const role = shares?.people.find((row) => row.userId === userId)?.role;

    const set = (value: "viewer" | "collaborator") =>
      void action.run(() =>
        role === value
          ? playlists.unshare({ playlistId, userId })
          : playlists.share({ playlistId, userId, role: value }),
      );

    return { role, set };
  };

  return {
    ...action,
    household,
    toggle,
    person,
    ready: shares !== null,
    failure: action.failure ?? (state.status === "error" ? state.error : null),
  };
};

/** Create privately, or save both text fields together on an owned playlist. */
export const usePlaylistDetails = (
  playlist: VideoPlaylist | undefined,
  done: (id: VideoPlaylist["playlistId"] | null) => void,
) => {
  const {
    movies: { playlists },
  } = usePlatform();

  const action = usePlaylistAction();
  const [name, setName] = useState(playlist?.name ?? "");
  const [description, setDescription] = useState(playlist?.description ?? "");
  const [deleting, setDeleting] = useState(false);

  const save = () =>
    void action.run(async () => {
      if (playlist === undefined) {
        const created = await playlists.create({ name, description });
        done(created.playlistId);
      } else if (deleting) {
        await playlists.remove({ playlistId: playlist.playlistId });
        done(null);
      } else {
        await playlists.update({ playlistId: playlist.playlistId, name, description });
        done(playlist.playlistId);
      }
    });

  return { ...action, name, setName, description, setDescription, deleting, setDeleting, save };
};
