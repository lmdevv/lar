import type { TitleId } from "@lar-media/contracts/ids";
import type { ScannedExtra, ScannedFile } from "@lar-media/contracts/models/scan";

import { MediaName, parseMediaPath, videoLocation } from "../library/media-naming.ts";

const claim = (map: Map<string, TitleId | null>, key: string, id: TitleId) => {
  map.set(key, map.has(key) && map.get(key) !== id ? null : id);
};

/** Match only inside this scan root. Editions and episodes of one title agree on its id. */
export const resolveExtras = (
  root: string,
  parents: ReadonlyMap<string, TitleId>,
  extras: ReadonlyMap<string, ScannedFile | null>,
) => {
  const items: ScannedExtra[] = [];
  const detached: string[] = [];

  if (extras.size === 0) return { items, detached };
  const prefix = root.replace(/\/+$/u, "") + "/";
  const owners = new Map<string, TitleId | null>();
  const stems = new Map<string, TitleId | null>();

  for (const [path, id] of parents) {
    if (!path.startsWith(prefix) || extras.has(path)) continue;
    const relative = path.slice(prefix.length);
    const name = parseMediaPath(relative);

    if (MediaName.guards.Extra(name)) continue;
    const { folder, parent, stem, season } = videoLocation(relative);
    claim(owners, folder, id);
    claim(stems, folder + "/" + stem.toLowerCase(), id);

    if (MediaName.guards.Episode(name) && season !== undefined) claim(owners, parent, id);
  }

  for (const [path, file] of extras) {
    if (!path.startsWith(prefix)) continue;
    const relative = path.slice(prefix.length);
    const name = parseMediaPath(relative);

    if (!MediaName.guards.Extra(name) || name.kind === "sample") continue;
    const { folder, stem, season } = videoLocation(relative);
    const base = stem.replace(/-[a-z]+$/i, "");
    const exact = base === stem ? undefined : stems.get(folder + "/" + base.toLowerCase());
    const titleId = exact === undefined ? owners.get(folder) : exact;

    if (titleId == null) {
      if (parents.has(path)) detached.push(path);
    } else if (file !== null || titleId !== parents.get(path)) {
      items.push({
        path,
        file,
        titleId,
        title: name.title,
        kind: name.kind,
        seasonNumber: season ?? null,
      });
    }
  }

  return { items, detached };
};
