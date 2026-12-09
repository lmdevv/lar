/**
 * Device sign-in codes as every Lar iOS app shows and takes them: Sign in with a code shows this
 * app's code for another device to approve, and Approve a device takes another device's code.
 */
import { useEffect, useState } from "react";

import { USER_CODE_LENGTH } from "./scanned-code";

/**
 * The code's characters in groups, one box each. Codes such as `BCDF-GHJK` split at their dashes;
 * a code without one stays a single group.
 */
export const codeGroups = (userCode: string): ReadonlyArray<ReadonlyArray<string>> =>
  userCode
    .trim()
    .toUpperCase()
    .split("-")
    .filter((group) => group !== "")
    .map((group) => group.split(""));

/** What VoiceOver reads for a code: its characters one by one, such as `B C D F, G H J K`. */
export const spokenCode = (userCode: string): string =>
  codeGroups(userCode)
    .map((group) => group.join(" "))
    .join(", ");

const SECOND_MS = 1000;

/** `Expires in 4:52`, counting down to `Expires in 0:00`. */
export const expiresInLine = (expiresAt: number, now: number): string => {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / SECOND_MS));
  const minutes = Math.floor(seconds / 60);

  return `Expires in ${String(minutes)}:${String(seconds % 60).padStart(2, "0")}`;
};

/**
 * The account client's page where a signed-in person approves `userCode`, with the code in it:
 * `<server>/device?code=HD5R-5GTL`. A Lar app's scanner reads it as the device's code.
 */
export const approvalLink = (mediaUrl: string, userCode: string): string =>
  `${mediaUrl}/device?code=${encodeURIComponent(userCode)}`;

/** The approval page as people read it, such as `cinema.home/device`: no scheme, no query. */
export const approvalAddress = (link: string): string =>
  link.replace(/^https?:\/\//u, "").replace(/[?#].*$/u, "");

/**
 * Approve a device's field: the code's characters as typed, upper-cased without spaces or the
 * dash, and at most `USER_CODE_LENGTH` of them.
 */
export const codeLetters = (typed: string): string =>
  typed
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]/gu, "")
    .slice(0, USER_CODE_LENGTH);

/** The letters typed so far as the field shows them, with the dash after the fourth: `HD5R-5G`. */
export const shownCode = (letters: string): string =>
  letters.length > 4 ? `${letters.slice(0, 4)}-${letters.slice(4)}` : letters;

/** The time now, read again every second while `active`, for a countdown on screen. */
export const useSecondClock = (active: boolean): number => {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!active) return undefined;

    const timer = setInterval(() => setNow(Date.now()), SECOND_MS);

    return () => clearInterval(timer);
  }, [active]);

  return now;
};
