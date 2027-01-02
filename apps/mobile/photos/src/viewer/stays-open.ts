/** The path of the sheet that lies over the viewer, with the details of its photo. */
const DETAILS = "/photo-details";

/**
 * Whether a photo opened at one path is still to be seen at another. The viewer covers every screen
 * but the sheet of its own photo, so one that a link opens would be there unseen.
 */
export const staysOpen = (openedAt: string, path: string): boolean =>
  path === openedAt || path === DETAILS;
