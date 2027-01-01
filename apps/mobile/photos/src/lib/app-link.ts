/** Links the app is opened with, and where each of them goes. */
import { PHOTOS_ROUTES } from "@lar-media/contracts/app-routes";

/** The screens no link opens by itself. */
const CLOSED: ReadonlySet<string> = new Set([
  // Expo Router adds these, which are for no one who uses the app.
  "/+not-found",
  "/_sitemap",
  // An entry link is followed elsewhere, once it is known who is signed in.
  "/(entry)/invite/[code]",
  "/(entry)/reset/[token]",
  // The sheet over an open photo has nothing under it without one.
  "/(app)/photo-details",
]);

/** The other screens by the segments of their paths: `null` for one that is any text. */
const SCREENS = PHOTOS_ROUTES.filter((route) => !CLOSED.has(route)).map((route) =>
  route
    .split("/")
    .filter((segment) => segment !== "" && !segment.startsWith("("))
    .map((segment) => (segment.startsWith("[") ? null : segment)),
);

/** The segments of the path in an opened link, or in a path by itself. */
const segmentsOf = (link: string): ReadonlyArray<string> =>
  link
    .replace(/^[a-z][\w+.-]*:\/*/iu, "")
    .replace(/[?#].*$/su, "")
    .split("/")
    .filter((segment) => segment !== "");

/** Whether a link names a screen it opens. */
const isToScreen = (link: string): boolean => {
  const segments = segmentsOf(link);

  return SCREENS.some(
    (screen) =>
      screen.length === segments.length &&
      screen.every((segment, at) => segment === null || segment === segments[at]),
  );
};

/**
 * Where the app goes for a link it is opened with. For an entry link, and for one to nothing the app
 * has, it stays where it is, or starts at its first screen.
 *
 * @param isLaunch - Whether the link started the app.
 * @returns the path to open, or null to stay.
 */
export const pathFor = (link: string, isLaunch: boolean): string | null => {
  if (isToScreen(link)) return link;

  return isLaunch ? "/" : null;
};
