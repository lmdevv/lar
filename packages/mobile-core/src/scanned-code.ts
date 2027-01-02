/**
 * What a QR code a Lar app scans holds: an invite link, a device's sign-in code, or a server's
 * address. A scan reads them in that order, since invite and device links are addresses too. Each
 * app parses its own invite links, which differ in their app scheme, and passes the parser in.
 * Parsed with patterns rather than `URL`, whose query support React Native only partly implements.
 */
import { normalizeServerUrl } from "./server";
import { parseTvSetupLink } from "./tv-setup-link";
import type { TvSetupLink } from "./tv-setup-link";

/** Characters in a device user code, such as `HD5R5GTL` without its dash. */
export const USER_CODE_LENGTH = 8;

/**
 * The code as the server shows it, `HD5R-5GTL`, when `text` holds exactly eight code characters
 * (spaces and the dash aside); null for fewer or more, so a longer code is never cut to another.
 */
export const formatUserCode = (text: string): string | null => {
  const clean = text.toUpperCase().replaceAll(/[^A-Z0-9]/gu, "");

  return clean.length === USER_CODE_LENGTH ? `${clean.slice(0, 4)}-${clean.slice(4)}` : null;
};

/** What a scanned QR code holds. */
export type ScannedCode<Invite> =
  | { readonly kind: "invite"; readonly invite: Invite }
  /** An Apple TV's local setup QR link (`movies://set-up-tv?...` or `music://set-up-tv?...`). */
  | { readonly kind: "tv"; readonly tv: TvSetupLink }
  /**
   * A device's sign-in code, from the device's approval link or bare. `server` is the server the
   * link names, null for a bare code.
   */
  | { readonly kind: "device"; readonly userCode: string; readonly server: string | null }
  /** A server's address, `http` or `https`, with no query or fragment. */
  | { readonly kind: "server"; readonly server: string }
  | { readonly kind: "unknown" };

const DEVICE_LINK =
  /^(?<server>https?:\/\/[^?#\s]*?)\/device\/?\?(?:[^#]*&)?code=(?<code>[^&#]*)(?:[&#].*)?$/iu;

const BARE_CODE = /^[a-z\d]{4}-?[a-z\d]{4}$/iu;

const ADDRESS = /^https?:\/\/[^?#\s]+$/iu;

const decode = (text: string): string | null => {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
};

const deviceCode = (text: string): ScannedCode<never> | null => {
  const link = DEVICE_LINK.exec(text)?.groups;

  if (link !== undefined) {
    const server = normalizeServerUrl(link["server"] ?? "");
    const userCode = formatUserCode(decode(link["code"] ?? "") ?? "");

    return server === null || userCode === null ? null : { kind: "device", userCode, server };
  }

  const userCode = BARE_CODE.test(text) ? formatUserCode(text) : null;

  return userCode === null ? null : { kind: "device", userCode, server: null };
};

/**
 * What the scanned `data` holds: an invite link `parseInvite` reads, else a device approval link
 * such as `https://cinema.home/device?code=HD5R-5GTL` or a bare code such as `HD5R-5GTL`, else a
 * server address such as `http://192.168.1.20:8096`, else nothing Lar reads.
 */
export const readScannedCode = <Invite>(
  data: string,
  parseInvite: (text: string) => Invite | null,
): ScannedCode<Invite> => {
  const text = data.trim();
  const invite = parseInvite(text);

  if (invite !== null) return { kind: "invite", invite };

  const tv = parseTvSetupLink(text);

  if (tv !== null) return { kind: "tv", tv };

  const device = deviceCode(text);

  if (device !== null) return device;

  const server = ADDRESS.test(text) ? normalizeServerUrl(text) : null;

  return server === null ? { kind: "unknown" } : { kind: "server", server };
};
