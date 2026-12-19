import { useBroadcast, useRadioLibrary } from "@lar-media/player/radio";
import type { SavedStation } from "@lar-media/player/radio";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { createFileRoute } from "@tanstack/react-router";
import {
  CheckIcon,
  HeartIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RadioIcon,
  SearchIcon,
  Trash2Icon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";

import { PlayingBars } from "@/components/library/artwork";
import { PageHeader, SectionHeader } from "@/components/library/cards";
import { StationDialog } from "@/components/radio/station-dialog";
import type { StationAction } from "@/components/radio/station-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { placeholderGradient } from "@/lib/art";
import { plural } from "@/lib/format";
import { preloadAllRows, useAllRows } from "@/lib/pages";
import { useMe, useMusic } from "@/lib/platform";

const stationsPage = (paginationOpts: PageOpts) => ({ paginationOpts });

/** The station list sets the layout. Recent plays can arrive after it. */
export const Route = createFileRoute("/_app/radio")({
  loader: async ({ context: { platform } }) => {
    const me = platform.core.auth.sessions.current.watch({}).getSnapshot();

    if (me.status === "success" && me.data.role === "guest") return;
    void platform.music.radio.recent.preload({});
    await preloadAllRows(platform.music.radio.list, stationsPage);
  },
  component: RadioPage,
});

const filters = [
  { value: "all", label: "All stations" },
  { value: "favorites", label: "Favorites" },
  { value: "recent", label: "Recent" },
] as const;

type Library = ReturnType<typeof useRadioLibrary>;

function StationIcon({ name, artUrl }: { readonly name: string; readonly artUrl: string | null }) {
  return (
    <span
      className="relative grid size-12 shrink-0 place-items-center overflow-hidden rounded-md"
      style={{ backgroundImage: placeholderGradient(name) }}
    >
      <RadioIcon aria-hidden className="size-6 text-white drop-shadow-sm" />
      {artUrl !== null ? (
        <img src={artUrl} alt="" className="absolute inset-0 size-full object-cover" />
      ) : null}
    </span>
  );
}

function Row({
  name,
  cover,
  detail,
  active,
  action,
  children,
}: {
  readonly name: string;
  readonly cover?: string | null;
  readonly detail: string;
  readonly active: boolean;
  readonly action?: { readonly label: string; readonly run: () => void };
  readonly children: ReactNode;
}) {
  const label = (
    <>
      <StationIcon name={name} artUrl={cover ?? null} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-center gap-2">
          <span className="truncate font-sans text-base/sm font-semibold text-text">{name}</span>
          {active ? <PlayingBars /> : null}
        </span>
        <span className="truncate font-sans text-sm/xs text-text-muted">{detail}</span>
      </span>
    </>
  );

  const layout = "flex min-w-0 flex-1 items-center gap-3 text-left";

  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border py-3 last:border-none">
      {action ? (
        <button
          type="button"
          className={
            layout +
            " group cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          }
          aria-label={action.label}
          onClick={action.run}
        >
          {label}
          <PlayIcon
            aria-hidden
            fill="currentColor"
            className="size-4 shrink-0 text-text-muted group-hover:text-accent"
          />
        </button>
      ) : (
        <div className={layout}>{label}</div>
      )}
      <div className="flex items-center gap-1">{children}</div>
    </li>
  );
}

function Directory({
  library,
  stations,
  showSaved,
}: {
  readonly library: Library;
  readonly stations: ReadonlyArray<SavedStation>;
  readonly showSaved: () => void;
}) {
  const [query, setQuery] = useState("");
  const [show, setShow] = useState(false);
  const live = useBroadcast();
  const results = show ? library.results : null;

  const save = async (entry: Parameters<Library["save"]>[0]) => {
    if (await library.save(entry)) showSaved();
  };

  return (
    <section aria-label="Discover stations" className="flex flex-col gap-4">
      <form
        role="search"
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setShow(true);
          void library.search(query);
        }}
      >
        <Input
          type="search"
          aria-label="Search stations"
          placeholder="Search Radio Browser"
          fieldClassName="min-w-0 flex-1 rounded-full"
          start={<SearchIcon aria-hidden />}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button type="submit" variant="solid" disabled={library.busy}>
          Search
        </Button>
      </form>
      {results ? (
        <div>
          <div className="flex items-center justify-between gap-2">
            <SectionHeader title="Radio Browser" />
            <Button
              size="icon"
              variant="icon"
              aria-label="Close results"
              onClick={() => setShow(false)}
            >
              <XIcon />
            </Button>
          </div>
          {results.length === 0 ? (
            <p role="status" className="text-base/sm text-text-muted">
              No stations found. Try another name.
            </p>
          ) : null}
          <ul>
            {results.map((entry) => {
              const saved = stations.find((station) => station.stationuuid === entry.stationuuid);

              const active =
                live?.station.stationuuid === entry.stationuuid && live.status === "playing";

              const detail = [
                entry.country,
                entry.codec,
                entry.bitrate ? String(entry.bitrate) + " kbps" : null,
              ]
                .filter(Boolean)
                .join(" · ");

              return (
                <Row
                  key={entry.stationuuid}
                  name={entry.name}
                  detail={detail}
                  active={active}
                  cover={saved?.artUrl ?? null}
                >
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-label={saved ? "Listen to " + entry.name : "Preview " + entry.name}
                    disabled={library.busy}
                    onClick={() => (saved ? library.tune(saved) : void library.preview(entry))}
                  >
                    <PlayIcon fill="currentColor" />
                    {saved ? "Play" : "Preview"}
                  </Button>
                  {saved ? (
                    <span className="inline-flex items-center gap-1 px-2 text-sm/xs text-text-muted">
                      <CheckIcon className="size-4" />
                      Saved
                    </span>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      aria-label={"Save " + entry.name}
                      disabled={library.busy}
                      onClick={() => void save(entry)}
                    >
                      <PlusIcon />
                      Save
                    </Button>
                  )}
                </Row>
              );
            })}
          </ul>
        </div>
      ) : show && library.busy ? (
        <p role="status" className="text-base/sm text-text-muted">
          Searching Radio Browser…
        </p>
      ) : null}
    </section>
  );
}

function SavedRow({
  library,
  station,
  open,
}: {
  readonly library: Library;
  readonly station: SavedStation;
  readonly open: (action: StationAction) => void;
}) {
  const live = useBroadcast();
  const edit = library.canManage && station.canEdit;
  const favorite = station.favorite ? "Unfavorite" : "Favorite";

  return (
    <Row
      name={station.name}
      cover={station.artUrl}
      active={live?.station.id === station.id && live.status === "playing"}
      detail={station.shared ? "Household" : "Private"}
      action={{ label: "Play " + station.name, run: () => library.tune(station) }}
    >
      <Tooltip label={favorite}>
        <Button
          variant="icon"
          size="icon"
          aria-pressed={station.favorite}
          aria-label={favorite + " " + station.name}
          disabled={library.busy}
          onClick={() => void library.favorite(station)}
        >
          <HeartIcon
            fill={station.favorite ? "currentColor" : "none"}
            className={station.favorite ? "text-accent" : "text-text-muted"}
          />
        </Button>
      </Tooltip>
      {edit && station.ownerId === library.userId ? (
        <Tooltip label="Household access">
          <Button
            variant="icon"
            size="icon"
            aria-label={"Share " + station.name}
            onClick={() => open({ kind: "share", station })}
          >
            <UsersIcon />
          </Button>
        </Tooltip>
      ) : null}
      {edit ? (
        <>
          <Tooltip label="Edit station">
            <Button
              variant="icon"
              size="icon"
              aria-label={"Edit " + station.name}
              onClick={() => open({ kind: "edit", station })}
            >
              <PencilIcon />
            </Button>
          </Tooltip>
          <Tooltip label="Remove station">
            <Button
              variant="icon"
              size="icon"
              aria-label={"Remove " + station.name}
              onClick={() => open({ kind: "remove", station })}
            >
              <Trash2Icon />
            </Button>
          </Tooltip>
        </>
      ) : null}
    </Row>
  );
}

const frame =
  "mx-auto flex w-full max-w-5xl flex-col gap-8 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12";

function RadioPage() {
  const me = useMe();

  if (me?.role === "guest")
    return (
      <div className={frame}>
        <PageHeader title="Radio" />
        <p>Radio is available to household members.</p>
      </div>
    );

  return <Stations />;
}

function Stations() {
  const library = useRadioLibrary();
  const stations = useAllRows(useMusic().radio.list, stationsPage);
  const [filter, setFilter] = useState<(typeof filters)[number]["value"]>("all");
  const [action, setAction] = useState<StationAction | null>(null);

  if (!stations)
    return (
      <div className={frame}>
        <PageHeader title="Radio" />
        <Skeleton className="h-12 w-full" />
      </div>
    );

  const rows = {
    all: stations,
    favorites: stations.filter((station) => station.favorite),
    recent: library.recent,
  }[filter];

  const empty = {
    all: library.canManage
      ? "Search Radio Browser or add a stream URL to get started."
      : "Stations shared with you will appear here.",
    favorites: "Choose the heart on a station to add it to your favorites.",
    recent: "Your recently played stations will appear here.",
  }[filter];

  return (
    <div className={frame}>
      <PageHeader
        title="Radio"
        eyebrow={plural(stations.length, "saved station")}
        actions={
          library.canManage ? (
            <Button variant="outline" onClick={() => setAction({ kind: "edit", station: null })}>
              <PlusIcon />
              Add station
            </Button>
          ) : null
        }
      />
      {library.canManage ? (
        <Directory library={library} stations={stations} showSaved={() => setFilter("all")} />
      ) : null}
      {library.error !== null && action === null ? (
        <p role="alert" className="text-base/sm text-danger">
          {library.error}
        </p>
      ) : null}
      <section aria-label="Your stations" className="flex flex-col gap-3">
        <Segmented
          label="Station list"
          options={filters}
          value={filter}
          onChange={setFilter}
          className="self-start"
        />
        {rows.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-12 text-center text-text-muted">
            <RadioIcon aria-hidden className="size-10" />
            <p className="text-base/base">{empty}</p>
          </div>
        ) : (
          <ul>
            {rows.map((station) => (
              <SavedRow key={station.id} station={station} library={library} open={setAction} />
            ))}
          </ul>
        )}
      </section>
      {library.canManage ? (
        <StationDialog action={action} library={library} close={() => setAction(null)} />
      ) : null}
    </div>
  );
}
