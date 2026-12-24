import { COMMAND_MENU_KEYS } from "@lar-media/ui/lib/command-menu";
import { defineAppHotkeys } from "@tanstack/react-hotkeys";

const EVERYWHERE = "Everywhere";

const BROWSING = "Browsing";

const TITLE_PAGE = "Title page";

const PLAYER = "Player";

/** Every keyboard shortcut in the movies web app, by action id. */
export const HOTKEYS = defineAppHotkeys({
  ...COMMAND_MENU_KEYS,
  "command-menu.toggle": {
    hotkey: "Mod+K",
    meta: { name: "Search or jump to…", group: EVERYWHERE },
  },
  "search.open": { hotkey: "/", meta: { name: "Search", group: BROWSING } },
  "go.home": { hotkey: ["G", "H"], meta: { name: "Home", group: BROWSING } },
  "go.movies": { hotkey: ["G", "M"], meta: { name: "Movies", group: BROWSING } },
  "go.shows": { hotkey: ["G", "S"], meta: { name: "Shows", group: BROWSING } },
  "go.my-list": { hotkey: ["G", "L"], meta: { name: "My List", group: BROWSING } },
  "go.settings": { hotkey: ["G", ","], meta: { name: "Settings", group: BROWSING } },
  "rows.next": { hotkey: "J", meta: { name: "Next row", group: BROWSING } },
  "rows.previous": { hotkey: "K", meta: { name: "Previous row", group: BROWSING } },
  "title.play": { hotkey: "P", meta: { name: "Play or resume", group: TITLE_PAGE } },
  "title.play-from-start": {
    hotkey: "Shift+P",
    meta: { name: "Play from start", group: TITLE_PAGE },
  },
  "title.trailer": { hotkey: "T", meta: { name: "Watch the trailer", group: TITLE_PAGE } },
  "title.my-list": {
    hotkey: "L",
    meta: { name: "Add to or remove from My List", group: TITLE_PAGE },
  },
  "player.toggle": { hotkey: "Space", meta: { name: "Play or pause", group: PLAYER } },
  "player.toggle-k": { hotkey: "K", meta: { name: "Play or pause", group: PLAYER } },
  "player.back-10": { hotkey: "J", meta: { name: "Back 10 seconds", group: PLAYER } },
  "player.forward-10": { hotkey: "L", meta: { name: "Forward 10 seconds", group: PLAYER } },
  "player.back-5": { hotkey: "ArrowLeft", meta: { name: "Back 5 seconds", group: PLAYER } },
  "player.forward-5": {
    hotkey: "ArrowRight",
    meta: { name: "Forward 5 seconds", group: PLAYER },
  },
  "player.volume-up": { hotkey: "ArrowUp", meta: { name: "Volume up", group: PLAYER } },
  "player.volume-down": { hotkey: "ArrowDown", meta: { name: "Volume down", group: PLAYER } },
  "player.fullscreen": { hotkey: "F", meta: { name: "Full screen", group: PLAYER } },
  "player.skip-or-sleep": {
    hotkey: "S",
    meta: { name: "Skip segment or open sleep timer", group: PLAYER },
  },
  "player.undo-skip": { hotkey: "U", meta: { name: "Undo skip", group: PLAYER } },
  "player.mute": { hotkey: "M", meta: { name: "Mute", group: PLAYER } },
  "player.subtitles": { hotkey: "C", meta: { name: "Audio and subtitles", group: PLAYER } },
  "player.subtitles-toggle": {
    hotkey: "Shift+C",
    meta: { name: "Toggle subtitles", group: PLAYER },
  },
  "player.subtitles-earlier": {
    hotkey: "G",
    meta: { name: "Subtitles earlier", group: PLAYER },
  },
  "player.subtitles-later": { hotkey: "H", meta: { name: "Subtitles later", group: PLAYER } },
  "player.next-episode": { hotkey: "Control+]", meta: { name: "Next episode", group: PLAYER } },
  "player.episodes": { hotkey: "E", meta: { name: "Episodes", group: PLAYER } },
  "player.chapters": { hotkey: "B", meta: { name: "Chapters", group: PLAYER } },
  "player.speed": { hotkey: "V", meta: { name: "Playback speed", group: PLAYER } },
  "player.watch-together": { hotkey: "W", meta: { name: "Watch together", group: PLAYER } },
  "player.edit-segments": { hotkey: "X", meta: { name: "Edit segments", group: PLAYER } },
  "player.cast": { hotkey: "D", meta: { name: "Cast", group: PLAYER } },
  "player.sleep-timer": { hotkey: "Shift+S", meta: { name: "Sleep timer", group: PLAYER } },
  "player.picture-in-picture": {
    hotkey: "P",
    meta: { name: "Picture in picture", group: PLAYER },
  },
  "player.stream-info": { hotkey: "I", meta: { name: "Stream info", group: PLAYER } },
  "player.exit": { hotkey: "Escape", meta: { name: "Leave playback", group: PLAYER } },
});

/** The id of a shortcut in {@link HOTKEYS}. */
export type HotkeyId = keyof typeof HOTKEYS;
