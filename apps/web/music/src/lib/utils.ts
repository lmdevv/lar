import { createCn } from "cn/config";

const BORDER_WIDTHS = ["hairline", "field"];

/** tailwind-merge's border-width groups (`border-w`, `border-w-t`, …) with the token widths. */
const borderWidthGroups = Object.fromEntries(
  ["", "x", "y", "t", "r", "b", "l"].map((side) => [
    side === "" ? "border-w" : `border-w-${side}`,
    [{ [side === "" ? "border" : `border-${side}`]: BORDER_WIDTHS }],
  ]),
);

/**
 * Joins class names and resolves Tailwind conflicts. It knows the token names in
 * `styles/music.css`, so `text-md` merges as a font size (not a colour) and `border-hairline` as a
 * border width.
 */
export const cn = createCn({
  extend: {
    theme: {
      text: ["md", "display", "lyric"],
      leading: ["xs", "sm", "base", "md", "lg", "xl", "2xl", "display"],
      tracking: ["display", "mono"],
      "font-weight": ["regular", "heavy"],
      shadow: [
        "dialog",
        "popover",
        "menu",
        "toast",
        "segment",
        "cover",
        "glass",
        "command",
        "art-preview",
        "now-playing-art",
        "now-playing-art-sm",
        "drop-before",
        "drop-after",
      ],
      spacing: [
        "row",
        "row-touch",
        "dvh-inset",
        "dvh-inset-sm",
        "dvh-message",
        "dvh-device-list",
        "now-playing-cover",
        "now-playing-queue-art",
      ],
      container: ["sidebar", "dialog", "content", "vw-inset"],
      blur: ["scrim"],
    },
    classGroups: {
      ...borderWidthGroups,
    },
  },
});
