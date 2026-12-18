import { useState } from "react";
import type { PlatformSdk } from "./platform/promise";
import { usePlatform } from "./react";

type Extras = PlatformSdk["movies"]["extras"];

type Changes = { title?: string; order?: number; kind?: Extra["kind"]; hidden?: boolean };

type TitleId = Parameters<Extras["list"]>[0]["titleId"];

/** A local bonus video as seen on the title page. */
export type Extra = Awaited<ReturnType<Extras["list"]>>["page"][number];

const labels = {
  trailer: "Trailer",
  featurette: "Featurette",
  "behind-the-scenes": "Behind the scenes",
  "deleted-scene": "Deleted scene",
  interview: "Interview",
  scene: "Scene",
  short: "Short",
  extra: "Extra",
} as const satisfies Record<Extra["kind"], string>;

const isKind = (value: string): value is Extra["kind"] => Object.hasOwn(labels, value);

/** The scanner's playable kinds in picker order. */
export const extraKinds = Object.entries(labels).flatMap(([value, label]) =>
  isKind(value) ? [{ value, label }] : [],
);

/** One list covers the open season and the rest of the show's extras. */
export function useExtras(extras: readonly Extra[], season: number | null) {
  const [editing, setEditing] = useState<Extra | null>(null);

  const rows = extras.map((extra) => ({
    extra,
    detail: [
      labels[extra.kind],
      extra.seasonNumber === null ? null : `Season ${extra.seasonNumber}`,
      extra.hidden ? "Hidden" : null,
    ]
      .filter(Boolean)
      .join(" · "),
  }));

  const current = season === null ? [] : rows.filter(({ extra }) => extra.seasonNumber === season);

  const groups = [
    { name: `Season ${season} extras`, rows: current },
    {
      name: "Extras",
      rows: season === null ? rows : rows.filter(({ extra }) => extra.seasonNumber !== season),
    },
  ].filter((group) => group.rows.length > 0);

  return { groups, editing, setEditing };
}

/** The edit form belongs to one file and sends only the fields its editor changed. */
export function useExtraDraft(titleId: TitleId, extra: Extra, close: () => void) {
  const { edit } = usePlatform().movies.extras;
  const [title, setTitle] = useState(extra.title);
  const [kind, setKind] = useState(extra.kind);
  const [order, setOrder] = useState(String(extra.order));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  const valid =
    title.trim() !== "" && /^-?\d+$/u.test(order) && Number.isSafeInteger(Number(order));

  const save = async (toggle: boolean) => {
    if (busy || !valid) return;
    setBusy(true);

    try {
      const changes: Changes = {};

      if (title !== extra.title) changes.title = title;

      if (kind !== extra.kind) changes.kind = kind;

      if (Number(order) !== extra.order) changes.order = Number(order);

      if (toggle) changes.hidden = !extra.hidden;

      await edit({ titleId, fileId: extra.fileId, ...changes });
      close();
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  return {
    title,
    setTitle,
    kind,
    setKind,
    order,
    setOrder,
    save,
    disabled: busy || !valid,
    failure,
  };
}
