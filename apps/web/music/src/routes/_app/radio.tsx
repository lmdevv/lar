import { useRadioLibrary } from "@lar-media/player/radio";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Grid2X2Icon, ListIcon, PlusIcon, RadioIcon, SearchIcon } from "lucide-react";
import { useState } from "react";

import { PageHeader } from "@/components/library/cards";
import { StationDialog } from "@/components/radio/station-dialog";
import type { StationAction } from "@/components/radio/station-dialog";
import { SavedStations, stationsPage } from "@/components/radio/stations";
import { readRadioView, writeRadioView, type RadioView } from "@/components/radio/view-preference";
import { Button, buttonClassName } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { preloadAllRows, useAllRows } from "@/lib/pages";
import { useMe, useMusic } from "@/lib/platform";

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

const frame =
  "mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 pt-6 pb-12 md:px-10 md:pt-8 lg:px-12";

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
  const [view, setView] = useState<RadioView>(readRadioView);
  const [action, setAction] = useState<StationAction | null>(null);
  const covers = view === "covers";

  const toggleView = () => {
    setView((current) => {
      const next: RadioView = current === "covers" ? "list" : "covers";
      writeRadioView(next);

      return next;
    });
  };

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
      ? "Find stations in Search or add a stream URL."
      : "Stations shared with you will appear here.",
    favorites: "Choose the heart on a station to add it to your favorites.",
    recent: "Your recently played stations will appear here.",
  }[filter];

  return (
    <div className={frame}>
      <PageHeader
        title="Radio"
        actions={
          <div className="flex items-center gap-1">
            <Link
              to="/search"
              search={{ scope: "radio" }}
              aria-label="Find stations"
              className={buttonClassName({
                variant: "ghost",
                className: "px-2 text-text hover:bg-surface",
              })}
            >
              <SearchIcon />
              <span className="hidden sm:inline">Find stations</span>
            </Link>
            {library.canManage ? (
              <Button
                variant="ghost"
                aria-label="Add station"
                className="px-2 text-text hover:bg-surface"
                onClick={() => setAction({ kind: "edit", station: null })}
              >
                <PlusIcon />
                <span className="hidden sm:inline">Add station</span>
              </Button>
            ) : null}
          </div>
        }
      />
      {library.error !== null && action === null ? (
        <p role="alert" className="text-base/sm text-danger">
          {library.error}
        </p>
      ) : null}
      <section aria-label="Your stations">
        <div className="flex items-center justify-between gap-1 border-b border-border">
          <Segmented
            label="Station list"
            options={filters}
            value={filter}
            onChange={setFilter}
            variant="underline"
          />
          <Tooltip label={covers ? "Show list" : "Show covers"}>
            <Button
              size="icon"
              variant="icon"
              aria-label={covers ? "Show list" : "Show covers"}
              onClick={toggleView}
            >
              {covers ? <ListIcon /> : <Grid2X2Icon />}
            </Button>
          </Tooltip>
        </div>
        {rows.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-12 text-center text-text-muted">
            <RadioIcon aria-hidden className="size-10" />
            <p className="text-base/base">{empty}</p>
          </div>
        ) : (
          <SavedStations stations={rows} library={library} open={setAction} covers={covers} />
        )}
      </section>
      {library.canManage ? (
        <StationDialog action={action} library={library} close={() => setAction(null)} />
      ) : null}
    </div>
  );
}
