import { lyricsButton, lyricsOffer } from "@lar-media/player/lyrics";
import { usePlayer, usePositionReader } from "@lar-media/player/react";
import { isTypingTarget, shortcutOptions, unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { useHotkey, useHotkeys } from "@tanstack/react-hotkeys";
import { useNavigate } from "@tanstack/react-router";
import type { LinkProps } from "@tanstack/react-router";

import { useJoinedJam } from "@/components/jam/jam";
import { perform, steppedVolume } from "@/components/player/player-actions";
import { usePlayingLyrics } from "@/components/player/playing-lyrics";
import { HOTKEYS } from "@/lib/hotkeys";
import { useMe } from "@/lib/platform";
import { useLike } from "@/lib/use-like";

import { useUi } from "./ui-state";

const SEEK_STEP_MS = 10_000;

/** The id of the search field that `/` focuses. */
export const SEARCH_INPUT_ID = "search-input";

/**
 * Binds the global shortcuts in {@link HOTKEYS}. They fire whatever button has focus and yield
 * only to text fields, open menus and dialogs, and the keys a focused control uses itself. ⌘K
 * always toggles the command menu. D closes Play on, itself an overlay, unless you type in a field.
 * Each player key works only while its control is offered: shuffle outside a Jam, volume while
 * this browser plays, and lyrics while the song has some or they are open.
 */
export function KeyboardShortcuts() {
  const player = usePlayer();
  const positionMs = usePositionReader();
  const ui = useUi();
  const navigate = useNavigate();
  const like = useLike(player.track);
  const lyrics = lyricsButton(lyricsOffer(usePlayingLyrics()), ui.nowPlaying === "lyrics");
  const jam = useJoinedJam();
  const me = useMe();
  const live = player.radio !== null;
  const playable = !live && player.track !== null;
  const volumeOffered = live || (playable && player.remote === null);

  const seekBy = (deltaMs: number) => {
    const target = positionMs() + deltaMs;
    perform(player.seek(Math.min(Math.max(0, target), player.durationMs)));
  };

  const next = unlessYielding(() => perform(player.next()));
  const previous = unlessYielding(() => perform(player.previous()));

  const stepVolume = (direction: 1 | -1) =>
    unlessYielding(() => perform(player.setVolume(steppedVolume(player.volume, direction))));

  const go = (to: NonNullable<LinkProps["to"]>) => unlessYielding(() => void navigate({ to }));

  useHotkeys(
    [
      {
        hotkey: HOTKEYS["command-menu.toggle"],
        callback: (event) => {
          event.preventDefault();
          ui.setCommandOpen(!ui.commandOpen);
        },
      },
      {
        hotkey: HOTKEYS["sidebar.toggle"],
        callback: (event) => {
          if (ui.sidebarDrawerOpen) {
            if (isTypingTarget(event.target)) return;

            event.preventDefault();
            ui.setSidebarDrawerOpen(false);

            return;
          }

          unlessYielding(ui.toggleSidebar)(event);
        },
      },
      {
        hotkey: HOTKEYS["player.toggle"],
        callback: unlessYielding(() => perform(player.togglePlay())),
        options: { enabled: playable || live },
      },
      {
        hotkey: HOTKEYS["player.seek-back"],
        callback: unlessYielding(() => seekBy(-SEEK_STEP_MS)),
        options: { enabled: playable },
      },
      {
        hotkey: HOTKEYS["player.seek-forward"],
        callback: unlessYielding(() => seekBy(SEEK_STEP_MS)),
        options: { enabled: playable },
      },
      { hotkey: HOTKEYS["player.previous"], callback: previous, options: { enabled: playable } },
      {
        hotkey: HOTKEYS["player.previous-arrow"],
        callback: previous,
        options: { enabled: playable },
      },
      { hotkey: HOTKEYS["player.next"], callback: next, options: { enabled: playable } },
      { hotkey: HOTKEYS["player.next-arrow"], callback: next, options: { enabled: playable } },
      {
        hotkey: HOTKEYS["player.volume-up"],
        callback: stepVolume(1),
        options: { enabled: volumeOffered },
      },
      {
        hotkey: HOTKEYS["player.volume-down"],
        callback: stepVolume(-1),
        options: { enabled: volumeOffered },
      },
      {
        hotkey: HOTKEYS["player.shuffle"],
        callback: unlessYielding(() => perform(player.setShuffle(!player.shuffle))),
        options: { enabled: playable && jam === null },
      },
      {
        hotkey: HOTKEYS["player.like"],
        callback: unlessYielding(() => void like.toggle()),
        options: { enabled: playable },
      },
      {
        hotkey: HOTKEYS["queue.toggle"],
        callback: unlessYielding(ui.toggleQueue),
        options: { enabled: playable },
      },
      {
        hotkey: HOTKEYS["lyrics.toggle"],
        callback: unlessYielding(ui.toggleLyrics),
        options: { enabled: playable && !lyrics.disabled },
      },
      {
        hotkey: HOTKEYS["search.focus"],
        callback: unlessYielding(() => {
          const field = document.getElementById(SEARCH_INPUT_ID);

          if (field instanceof HTMLInputElement) field.focus();
          else void navigate({ to: "/search" });
        }),
      },
      { hotkey: HOTKEYS["go.home"], callback: go("/") },
      { hotkey: HOTKEYS["go.albums"], callback: go("/albums") },
      { hotkey: HOTKEYS["go.artists"], callback: go("/artists") },
      { hotkey: HOTKEYS["go.songs"], callback: go("/songs") },
      {
        hotkey: HOTKEYS["go.radio"],
        callback: go("/radio"),
        options: { enabled: me !== undefined && me.role !== "guest" },
      },
      { hotkey: HOTKEYS["go.liked"], callback: go("/liked") },
      {
        hotkey: HOTKEYS["playlists.new"],
        callback: unlessYielding(() => ui.openNewPlaylist()),
      },
      {
        hotkey: HOTKEYS["devices.toggle"],
        options: { enabled: !live },
        callback: (event) => {
          if (ui.playOn === null) {
            unlessYielding(ui.openPlayOn)(event);

            return;
          }

          if (isTypingTarget(event.target)) return;

          event.preventDefault();
          ui.closePlayOn();
        },
      },
    ],
    shortcutOptions,
  );

  return playable ? <SongNowPlayingShortcut /> : null;
}

function SongNowPlayingShortcut() {
  const { toggleNowPlaying } = useUi();
  useHotkey(HOTKEYS["now-playing.toggle"], unlessYielding(toggleNowPlaying), shortcutOptions);

  return null;
}
