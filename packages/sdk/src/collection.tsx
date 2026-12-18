import { useState } from "react";

import type { PlatformSdk } from "./platform/promise";
import { usePlatform, usePlatformQuery } from "./react";

type Collection = Awaited<ReturnType<PlatformSdk["movies"]["collections"]["get"]>>;

type Title = Collection["titles"][number];

/** Keeps the draft and its original revision together until the editor closes. */
export const useCollectionDraft = (collection: Collection | undefined) => {
  const { movies } = usePlatform();
  const [original] = useState(collection);
  const [name, setName] = useState(original?.name ?? "");
  const [overview, setOverview] = useState(original?.overview ?? "");
  const [titles, setTitles] = useState<ReadonlyArray<Title>>(original?.titles ?? []);
  const [artwork, setArtwork] = useState(original?.artworkTitleId ?? null);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const query = search.trim();

  const found = usePlatformQuery(
    movies.titles.search,
    ...(query === "" ? (["skip"] as const) : ([{ query, limit: 20 }] as const)),
  );

  const selected = new Set(titles.map((title) => title.id));

  const choices =
    found.status === "success" ? found.data.filter((title) => !selected.has(title.id)) : [];

  const move = (index: number, offset: -1 | 1) => {
    const title = titles[index];

    if (title !== undefined && titles[index + offset] !== undefined) {
      setTitles(titles.toSpliced(index, 1).toSpliced(index + offset, 0, title));
    }
  };

  const add = (title: Title) => {
    setTitles([...titles, title]);
    setSearch("");
  };

  const remove = (title: Title) => {
    setTitles(titles.filter((item) => item.id !== title.id));

    if (artwork === title.id) setArtwork(null);
  };

  const submit = async (action: "save" | "delete", done: (id: Collection["id"] | null) => void) => {
    if (busy || original?.revision === null) return;
    setBusy(true);
    setFailure(null);

    const values = {
      name,
      overview: overview.trim() || null,
      titleIds: titles.map((title) => title.id),
    };

    const fields =
      artwork === (original?.artworkTitleId ?? null)
        ? values
        : { ...values, artworkTitleId: artwork };

    try {
      if (original === undefined) {
        const created = await movies.collections.create(fields);
        done(created.collectionId);
      } else {
        const target = { collectionId: original.id, revision: original.revision };

        if (action === "delete") {
          await movies.collections.remove(target);
          done(null);
        } else {
          await movies.collections.edit({ ...fields, ...target });
          done(original.id);
        }
      }
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  return {
    name,
    setName,
    overview,
    setOverview,
    titles,
    search,
    setSearch,
    choices,
    noMatches: query !== "" && found.status === "success" && choices.length === 0,
    artwork,
    setArtwork,
    add,
    remove,
    move,
    submit,
    busy,
    canSave: !busy && name.trim() !== "" && titles.length > 0 && titles.length <= 200,
    failure: failure ?? (found.status === "error" ? found.error : null),
  };
};
