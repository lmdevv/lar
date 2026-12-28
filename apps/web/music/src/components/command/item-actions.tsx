import { usePlayer } from "@lar-media/player/react";
import { ariaKeyShortcuts, Keys } from "@lar-media/ui/components/keys";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  BlendIcon,
  CirclePlusIcon,
  KeyboardIcon,
  ListEndIcon,
  ListMusicIcon,
  ListPlusIcon,
  PauseIcon,
  PlayIcon,
  ShuffleIcon,
  StarIcon,
} from "lucide-react";
import type { RefObject } from "react";

import { usePlayAlbum, usePlayArtist, usePlayTracks } from "@/components/library/cards";
import { perform } from "@/components/player/player-actions";
import { useQueueActions } from "@/components/playlists/track-menu";
import { useUi } from "@/components/shell/ui-state";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { HOTKEYS } from "@/lib/hotkeys";
import type { AlbumCard as Album } from "@/lib/models";
import { useAction } from "@/lib/action";
import { readPages } from "@/lib/pages";
import { artistMix } from "@/lib/mix";
import { useMusic } from "@/lib/platform";
import { playableTracks } from "@/lib/playlist-entries";
import { useMixPlayer } from "@/lib/use-mix-player";
import { cn } from "@/lib/utils";

import { stationItemId, type Item, type StationSource } from "./items";
import { chordEntries } from "./menu-keys";
import type { ChordActions } from "./menu-keys";
import type { CommandRadioState } from "./use-menu-items";

const playIcon = <PlayIcon aria-hidden fill="currentColor" strokeWidth={0} />;

const pauseIcon = <PauseIcon aria-hidden fill="currentColor" strokeWidth={0} />;

const openIcon = <ArrowUpRightIcon aria-hidden />;

const shuffleIcon = <ShuffleIcon aria-hidden />;

const mixIcon = <BlendIcon aria-hidden />;

const playNextIcon = <ListEndIcon aria-hidden />;

const addToQueueIcon = <ListPlusIcon aria-hidden />;

const openQueueIcon = <ListMusicIcon aria-hidden />;

const saveIcon = <CirclePlusIcon aria-hidden />;

/** Actions and keyboard hints for the current media result. */
export function ActionBar({
  actions,
  shortcutsOpen,
  onShortcutsOpenChange,
  shortcutIndex,
  footerRef,
}: {
  readonly actions: ChordActions;
  readonly shortcutsOpen: boolean;
  readonly onShortcutsOpenChange: (open: boolean) => void;
  readonly shortcutIndex: number;
  readonly footerRef: RefObject<HTMLDivElement | null>;
}) {
  const entries = chordEntries(actions);
  const primary = actions["command-menu.enter"];
  const secondary = entries.filter(({ chord }) => chord !== "command-menu.enter");
  const shortcutsHotkey = HOTKEYS["command-menu.shortcuts"].defaultHotkey;

  return (
    <div
      ref={footerRef}
      className="flex min-h-13 shrink-0 items-center gap-1 border-t border-border bg-surface px-3.5 py-2 max-sm:gap-0.5 max-sm:px-2.5"
    >
      <Popover open={shortcutsOpen} onOpenChange={onShortcutsOpenChange}>
        <Tooltip label="Keyboard shortcuts" shortcut={shortcutsHotkey} disabled={shortcutsOpen}>
          <PopoverTrigger
            aria-label="Keyboard shortcuts"
            aria-keyshortcuts={ariaKeyShortcuts(shortcutsHotkey)}
            className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors outline-none hover:bg-text/10 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 data-popup-open:bg-text/10 data-popup-open:text-text"
          >
            <KeyboardIcon aria-hidden className="size-4.5" />
          </PopoverTrigger>
        </Tooltip>
        <PopoverContent
          aria-label="Selected item shortcuts"
          side="top"
          align="start"
          sideOffset={8}
          initialFocus={false}
          className="w-53 gap-0.5 rounded-xl border border-text/15 p-1.5"
        >
          {entries.map(({ chord, action }, index) => (
            <button
              key={chord}
              type="button"
              disabled={action.disabled === true || action.pending === true}
              onClick={() => {
                onShortcutsOpenChange(false);
                action.run();
              }}
              className={cn(
                "flex h-9.5 w-full items-center gap-2.5 rounded-sm px-2.5 font-sans text-sm/xs font-medium text-text outline-none hover:bg-text/8 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-(--opacity-disabled) [&_svg]:size-4 [&_svg]:shrink-0",
                index === shortcutIndex && "bg-text/10",
              )}
            >
              {action.icon}
              <span className="truncate">{action.label}</span>
              <span className="grow" />
              <Keys aria-hidden hotkey={HOTKEYS[chord].defaultHotkey} />
            </button>
          ))}
        </PopoverContent>
      </Popover>

      <span className="grow" />

      {secondary.map(({ chord, action }) => (
        <Tooltip
          key={chord}
          label={action.label}
          shortcut={HOTKEYS[chord].defaultHotkey}
          disabled={shortcutsOpen}
        >
          <button
            type="button"
            aria-busy={action.pending === true || undefined}
            disabled={action.disabled === true || action.pending === true}
            onClick={() => {
              onShortcutsOpenChange(false);
              action.run();
            }}
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-sm px-2.5 font-sans text-xs/xs font-medium text-text/85 transition-colors outline-none hover:bg-text/10 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-(--opacity-disabled) max-sm:px-2 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:max-sm:hidden"
          >
            {action.icon}
            {action.label}
          </button>
        </Tooltip>
      ))}

      {primary === undefined ? null : (
        <Tooltip
          label={primary.label}
          shortcut={HOTKEYS["command-menu.enter"].defaultHotkey}
          disabled={shortcutsOpen}
        >
          <button
            type="button"
            aria-busy={primary.pending === true || undefined}
            disabled={primary.disabled === true || primary.pending === true}
            onClick={() => {
              onShortcutsOpenChange(false);
              primary.run();
            }}
            className="ml-1.5 inline-flex h-8 min-w-18 shrink-0 items-center justify-center rounded-sm bg-text px-3.5 font-sans text-xs/xs font-semibold text-text-inverse transition-colors outline-none hover:bg-text/85 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-(--opacity-disabled) max-sm:min-w-13 max-sm:px-2.5"
          >
            {primary.label}
          </button>
        </Tooltip>
      )}
    </div>
  );
}

const stationActions = (source: StationSource, radio: CommandRadioState): ChordActions => {
  const { library, broadcast } = radio;
  const station = source.kind === "directory" ? source.entry : source.station;

  const current =
    broadcast && stationItemId(broadcast.station) === stationItemId(station) ? broadcast : null;

  const playing = current?.canPause === true;

  const primary = {
    label: playing ? "Pause" : source.kind === "directory" && !current ? "Preview" : "Play",
    icon: playing ? pauseIcon : playIcon,
    disabled: library.busy && !current,
    run: () => {
      if (current) void current.toggle();
      else if (source.kind === "saved") library.tune(source.station);
      else if (source.kind === "directory") void library.preview(source.entry);
    },
  };

  if (source.kind === "saved") {
    const saved = source.station;

    return {
      "command-menu.enter": primary,
      "command-menu.mod-enter": {
        label: saved.favorite ? "Unfavorite" : "Favorite",
        icon: <StarIcon aria-hidden className={cn(saved.favorite && "fill-accent text-accent")} />,
        disabled: library.busy,
        run: () => void library.favorite(saved),
      },
    };
  }

  if (
    !library.canManage ||
    station.stationuuid === null ||
    (source.kind === "preview" && !source.station.preview)
  ) {
    return { "command-menu.enter": primary };
  }

  return {
    "command-menu.enter": primary,
    "command-menu.mod-enter": {
      label: "Save",
      icon: saveIcon,
      disabled: library.busy,
      pending: library.pendingSaves.has(station.stationuuid),
      run: () =>
        void (source.kind === "directory" ? library.save(source.entry) : library.savePreview()),
    },
  };
};

/** Resolves actions for the clicked or selected item, including clicks before hover takes effect. */
export const useItemActions = (onClose: () => void, radio: CommandRadioState | null) => {
  const player = usePlayer();
  const ui = useUi();
  const navigate = useNavigate();
  const music = useMusic();
  const playAlbum = usePlayAlbum();
  const playArtist = usePlayArtist();
  const play = usePlayTracks();
  const { reading: readingMix, playMixFromMenu } = useMixPlayer();
  const { playNext, addToQueue } = useQueueActions();

  const [queueAlbum, pending] = useAction(async (album: Album) => {
    const tracks = await readPages(
      (paginationOpts) => music.albums.tracks({ albumId: album.id, paginationOpts }),
      album.trackCount,
    );

    playNext(tracks);
  });

  return (item: Item): ChordActions => {
    switch (item.kind) {
      case "action":
        return { "command-menu.enter": { label: item.label, run: item.run } };
      case "station":
        return radio ? stationActions(item.source, radio) : {};
      case "now": {
        const playing = player.status === "playing";

        return {
          "command-menu.enter": {
            label: playing ? "Pause" : "Resume",
            icon: playing ? pauseIcon : playIcon,
            run: () => perform(player.togglePlay()),
          },
          "command-menu.mod-enter": {
            label: "Open queue",
            icon: openQueueIcon,
            run: () => {
              onClose();
              ui.openQueue();
            },
          },
        };
      }

      case "track": {
        const { track, tracks } = item;

        return {
          "command-menu.enter": {
            label: "Play",
            icon: playIcon,
            run: () => {
              onClose();
              void play(tracks, { index: Math.max(0, tracks.indexOf(track)) });
            },
          },
          "command-menu.shift-enter": {
            label: "Add to queue",
            icon: addToQueueIcon,
            run: () => addToQueue([track]),
          },
          "command-menu.alt-enter": {
            label: "Play next",
            icon: playNextIcon,
            run: () => playNext([track]),
          },
        };
      }

      case "playlist":
      case "album":
      case "artist": {
        const open = () => {
          onClose();

          if (item.kind === "album")
            void navigate({ to: "/albums/$albumId", params: { albumId: item.album.id } });
          else if (item.kind === "artist")
            void navigate({ to: "/artists/$artistId", params: { artistId: item.artist.id } });
          else
            void navigate({
              to: "/playlists/$playlistId",
              params: { playlistId: item.playlist.id },
            });
        };

        const start = (shuffle: boolean) => {
          onClose();

          if (item.kind === "album") void playAlbum(item.album.id, shuffle);
          else if (item.kind === "artist") void playArtist(item.artist.id, shuffle);
          else {
            const tracks = readPages(
              (paginationOpts) =>
                music.playlists.items({ playlistId: item.playlist.id, paginationOpts }),
              item.playlist.trackCount,
            ).then(playableTracks);

            void play(tracks, { shuffle });
          }
        };

        const disabled = item.kind === "playlist" && !item.playlist.trackCount;

        const collection: ChordActions = {
          "command-menu.enter": { label: "Open", icon: openIcon, run: open },
          "command-menu.mod-enter": {
            label: "Play",
            icon: playIcon,
            disabled,
            run: () => start(false),
          },
          "command-menu.shift-enter": {
            label: "Shuffle",
            icon: shuffleIcon,
            disabled,
            run: () => start(true),
          },
        };

        if (item.kind === "artist") {
          return {
            ...collection,
            "command-menu.alt-enter": {
              label: "Play mix",
              icon: mixIcon,
              pending: readingMix !== null,
              run: () => {
                onClose();
                playMixFromMenu(artistMix(item.artist));
              },
            },
          };
        }

        if (item.kind !== "album") return collection;

        return {
          ...collection,
          "command-menu.alt-enter": {
            label: "Play next",
            icon: playNextIcon,
            pending,
            run: () => void queueAlbum(item.album),
          },
        };
      }

      default:
        return {};
    }
  };
};
