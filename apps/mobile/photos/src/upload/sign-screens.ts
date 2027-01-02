/** The screens with the sign of the uploads in their bar: each tab's first one (`TabStack`). */
const SIGN_SCREENS: ReadonlySet<string> = new Set(["/", "/albums"]);

/** Whether the person can see the sign: an open photo covers the bar. */
export const showsSign = (path: string, isPhotoOpen: boolean): boolean =>
  SIGN_SCREENS.has(path) && !isPhotoOpen;
