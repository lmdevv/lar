/**
 * A link that waits for the server to say who is signed in, such as an invite or a reset link,
 * and what the app has done about it so far. Each app decides its links in its own step function;
 * this is what they share: how long a link waits before the app says the server isn't answering,
 * and that a new link starts its own wait.
 */
export interface LinkWait<L> {
  readonly link: L;
  /** It has waited `LINK_WAIT_MS` without the server's answer. */
  readonly waitedOut: boolean;
  /** The person was told the server isn't answering and the link opens once it does. */
  readonly told: boolean;
}

/**
 * How long a link waits before the app says the server isn't answering: as long as a launch waits
 * before calling the server unavailable. The link keeps waiting after that.
 */
export const LINK_WAIT_MS = 8000;

/** The wait kept for `link`, or a new one when `link` has replaced the link it was kept for. */
export const waitFor = <L>(kept: LinkWait<L> | null, link: L): LinkWait<L> =>
  kept !== null && kept.link === link ? kept : { link, waitedOut: false, told: false };
