import { defineAppHotkeys } from "@tanstack/react-hotkeys";

const PLAYER = "Player";

const BROWSING = "Browsing";

const COLLECTION_PAGE = "Album, playlist, or artist page";

const COMMAND_MENU = "Command menu";

const TRACK_MENU = "Track menu";

/**
 * Every keyboard shortcut in the web app, by action id, in the order Settings lists them. Components
 * bind an entry with TanStack's `useHotkey` and show it with `Keys`, so the key that runs an action
 * and the key drawn beside it come from the same declaration. An action with a second key has a
 * second entry with the same name and group, which Settings lists on the first one's row.
 */
export const HOTKEYS = defineAppHotkeys({
  "player.toggle": { hotkey: "Space", meta: { name: "Play or pause", group: PLAYER } },
  "player.next": { hotkey: "]", meta: { name: "Next song", group: PLAYER } },
  "player.next-arrow": { hotkey: "Shift+ArrowRight", meta: { name: "Next song", group: PLAYER } },
  "player.previous": { hotkey: "[", meta: { name: "Previous song", group: PLAYER } },
  "player.previous-arrow": {
    hotkey: "Shift+ArrowLeft",
    meta: { name: "Previous song", group: PLAYER },
  },
  "player.seek-back": {
    hotkey: "ArrowLeft",
    meta: { name: "Seek back 10 seconds", group: PLAYER },
  },
  "player.seek-forward": {
    hotkey: "ArrowRight",
    meta: { name: "Seek forward 10 seconds", group: PLAYER },
  },
  "player.volume-up": { hotkey: "ArrowUp", meta: { name: "Volume up", group: PLAYER } },
  "player.volume-down": { hotkey: "ArrowDown", meta: { name: "Volume down", group: PLAYER } },
  "radio.mute": { hotkey: "M", meta: { name: "Mute or unmute radio", group: PLAYER } },
  "radio.sleep": { hotkey: "T", meta: { name: "Radio sleep timer", group: PLAYER } },
  "radio.save-preview": { hotkey: "Shift+S", meta: { name: "Save radio preview", group: PLAYER } },
  "radio.return-to-queue": {
    hotkey: "Shift+Q",
    meta: { name: "Return to queue from radio", group: PLAYER },
  },
  "player.shuffle": { hotkey: "S", meta: { name: "Shuffle", group: PLAYER } },
  "player.like": {
    hotkey: "Shift+L",
    meta: { name: "Like or unlike the playing song", group: PLAYER },
  },
  "now-playing.toggle": { hotkey: "F", meta: { name: "Now Playing", group: PLAYER } },
  "queue.toggle": { hotkey: "Q", meta: { name: "Queue", group: PLAYER } },
  "lyrics.toggle": { hotkey: "L", meta: { name: "Lyrics", group: PLAYER } },
  "devices.toggle": { hotkey: "D", meta: { name: "Play on another device", group: PLAYER } },
  "queue.close": { hotkey: "Escape", meta: { name: "Close the queue", group: PLAYER } },
  "command-menu.toggle": {
    hotkey: "Mod+K",
    meta: { name: "Command menu: search and run any command", group: BROWSING },
  },
  "sidebar.toggle": {
    hotkey: "Mod+B",
    meta: { name: "Toggle sidebar", group: BROWSING },
  },
  "search.focus": { hotkey: "/", meta: { name: "Search", group: BROWSING } },
  "go.home": { hotkey: ["G", "H"], meta: { name: "Home", group: BROWSING } },
  "go.albums": { hotkey: ["G", "B"], meta: { name: "Albums", group: BROWSING } },
  "go.artists": { hotkey: ["G", "A"], meta: { name: "Artists", group: BROWSING } },
  "go.genres": { hotkey: ["G", "E"], meta: { name: "Genres", group: BROWSING } },
  "go.songs": { hotkey: ["G", "S"], meta: { name: "Songs", group: BROWSING } },
  "go.radio": { hotkey: ["G", "R"], meta: { name: "Internet radio", group: BROWSING } },
  "go.liked": { hotkey: ["G", "L"], meta: { name: "Liked songs", group: BROWSING } },
  "playlists.new": { hotkey: "N", meta: { name: "New playlist", group: BROWSING } },
  "collection.play": { hotkey: "Enter", meta: { name: "Play", group: COLLECTION_PAGE } },
  "collection.shuffle": {
    hotkey: "Shift+Enter",
    meta: { name: "Shuffle", group: COLLECTION_PAGE },
  },
  "collection.menu": {
    hotkey: ".",
    meta: { name: "More actions: queue, add to a playlist, copy link", group: COLLECTION_PAGE },
  },
  "command-menu.enter": {
    hotkey: "Enter",
    meta: { name: "Run the selected row's main action", group: COMMAND_MENU },
  },
  "command-menu.mod-enter": {
    hotkey: "Mod+Enter",
    meta: { name: "Run the selected row's second action", group: COMMAND_MENU },
  },
  "command-menu.shift-enter": {
    hotkey: "Shift+Enter",
    meta: { name: "Run the selected row's third action", group: COMMAND_MENU },
  },
  "command-menu.alt-enter": {
    hotkey: "Alt+Enter",
    meta: { name: "Run the selected row's fourth action", group: COMMAND_MENU },
  },
  "command-menu.shortcuts": {
    hotkey: "Mod+/",
    meta: { name: "Show shortcuts for the selected row", group: COMMAND_MENU },
  },
  "track-menu.play-next": {
    hotkey: "Shift+Enter",
    meta: { name: "Play the song next", group: TRACK_MENU },
  },
  "track-menu.add-to-queue": {
    hotkey: "Q",
    meta: { name: "Add the song to the queue", group: TRACK_MENU },
  },
  "track-menu.like": {
    hotkey: "Shift+L",
    meta: { name: "Like or unlike the song", group: TRACK_MENU },
  },
});

/** The id of a shortcut in {@link HOTKEYS}. */
export type HotkeyId = keyof typeof HOTKEYS;
