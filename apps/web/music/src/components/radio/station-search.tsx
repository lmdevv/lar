import { useBroadcast, useRadioLibrary } from "@lar-media/player/radio";
import { CirclePlusIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { SectionHeader } from "@/components/library/cards";
import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { useAllRows } from "@/lib/pages";
import { useMusic } from "@/lib/platform";
import { foldSearchText } from "@/lib/search-text";
import { StationDialog, type StationAction } from "./station-dialog";
import { StationRow, SavedStations, stationsPage } from "./stations";

import jazz from "../../../../../../brand/radio/jazz.svg";
import ambient from "../../../../../../brand/radio/ambient.svg";
import soul from "../../../../../../brand/radio/soul.svg";
import indie from "../../../../../../brand/radio/indie.svg";

const genres = [
  { title: "Jazz", background: "#192e84", cover: jazz },
  { title: "Ambient", background: "#15453d", cover: ambient },
  { title: "Soul", background: "#a93924", cover: soul },
  { title: "Indie", background: "#513478", cover: indie },
] as const;

function Explore({ choose }: { readonly choose: (genre: string) => void }) {
  return (
    <section className="flex flex-col gap-4">
      <SectionHeader title="Explore stations" />
      <div className="grid max-w-4xl grid-cols-2 gap-3">
        {genres.map(({ title, cover, background }) => (
          <button
            key={title}
            type="button"
            onClick={() => choose(title)}
            style={{ backgroundColor: background }}
            className="group relative flex h-24 cursor-pointer items-end overflow-hidden rounded-md p-4 text-lg/md font-bold text-white outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <img
              src={cover}
              alt=""
              className="absolute -right-3 -bottom-3 size-20 rotate-12 rounded-md shadow-lg transition-transform group-hover:scale-105 sm:size-24"
            />
            <span className="relative">{title}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

/** Only the Radio scope asks the directory. Restricted listeners search their accessible stations locally. */
export function StationSearch({
  query,
  genre,
  choose,
}: {
  readonly query: string;
  readonly genre: string | undefined;
  readonly choose: (genre: string) => void;
}) {
  const stations = useAllRows(useMusic().radio.list, stationsPage);
  const library = useRadioLibrary(stations);
  const { search, searching, searchError, canManage } = library;
  const live = useBroadcast();
  const [action, setAction] = useState<StationAction | null>(null);
  const explore = !query && genre === undefined;

  useEffect(() => {
    if (canManage && !explore) void search(query, genre);
  }, [query, genre, search, canManage, explore]);

  if (!stations) {
    return explore && canManage ? (
      <div aria-hidden className="flex flex-col gap-4">
        <SkeletonLine className="font-sans text-lg/lg" bar="h-4 w-36" />
        <div className="grid max-w-4xl grid-cols-2 gap-3">
          {[0, 1, 2, 3].map((tile) => (
            <Skeleton key={tile} className="h-24 rounded-md" />
          ))}
        </div>
      </div>
    ) : (
      <div aria-hidden className="flex flex-col divide-y divide-border">
        {[0, 1, 2].map((row) => (
          <div key={row} className="flex items-center gap-3 py-2.5">
            <Skeleton className="size-12 shrink-0 rounded-md" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <SkeletonLine className="font-sans text-base/sm" bar="h-3 w-40 max-w-full" />
              <SkeletonLine className="font-sans text-sm/xs" bar="h-2.5 w-28" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (explore && canManage) return <Explore choose={choose} />;

  const matches = canManage && !explore ? library.results : null;
  const savedIds = new Set(stations.map((station) => station.stationuuid));
  const directory = matches?.filter((entry) => !savedIds.has(entry.stationuuid));
  const results = new Set(matches?.map((entry) => entry.stationuuid));
  const term = foldSearchText(query);

  const local = stations.filter(
    (station) =>
      (genre === undefined && foldSearchText(station.name).includes(term)) ||
      (station.stationuuid !== null && results.has(station.stationuuid)),
  );

  return (
    <>
      {library.error !== null && action === null ? (
        <p role="alert" className="text-danger">
          {library.error}
        </p>
      ) : null}
      {local.length > 0 ? (
        <section>
          <SectionHeader title="In your library" />
          <SavedStations stations={local} library={library} open={setAction} />
        </section>
      ) : null}

      {canManage && searchError !== null ? (
        <div className="flex items-center gap-3" role="alert">
          {searchError}
          <Button size="sm" onClick={() => void search(query, genre)}>
            Retry
          </Button>
        </div>
      ) : canManage && (searching || !directory) ? (
        <p role="status" className="text-text-muted">
          Searching Radio Browser…
        </p>
      ) : directory && directory.length > 0 ? (
        <section>
          <SectionHeader title="Radio Browser" />
          <ul>
            {directory.map((entry) => {
              const current = live?.station.stationuuid === entry.stationuuid;
              const active = current && live.canPause;

              const detail = [
                entry.country,
                entry.codec,
                entry.bitrate ? String(entry.bitrate) + " kbps" : null,
              ]
                .filter(Boolean)
                .join(" · ");

              return (
                <StationRow
                  key={entry.stationuuid}
                  name={entry.name}
                  stationuuid={entry.faviconUrl === null ? null : entry.stationuuid}
                  detail={detail}
                  active={active}
                  action={{
                    label: active ? "Pause preview" : "Preview",
                    disabled: library.busy,
                    run: () => (current ? void live.toggle() : void library.preview(entry)),
                  }}
                >
                  <Tooltip label="Save station">
                    <Button
                      variant="icon"
                      size="icon"
                      aria-label={"Save " + entry.name}
                      disabled={library.busy || library.pendingSaves.has(entry.stationuuid)}
                      onClick={() => void library.save(entry)}
                    >
                      <CirclePlusIcon />
                    </Button>
                  </Tooltip>
                </StationRow>
              );
            })}
          </ul>
        </section>
      ) : local.length === 0 ? (
        <p role="status" className="text-text-muted">
          No stations found. Try another name.
        </p>
      ) : null}
      {canManage ? (
        <StationDialog action={action} library={library} close={() => setAction(null)} />
      ) : null}
    </>
  );
}
