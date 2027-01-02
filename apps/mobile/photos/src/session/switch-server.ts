import { sameServer } from "@lar-media/mobile-core/server";
import type { ConnectResult, ServerConnection } from "@lar-media/mobile-core/server";

import type { EntryLink } from "@/lib/entry-link";

import { keepsPhotos } from "./connections";

/** What leaving the server loses, as a sentence; null when it loses nothing. */
type Loss = () => Promise<string | null>;

/**
 * What the change from one server to another loses, with the `link` that opens there, as a sentence;
 * null when it loses nothing. At a second address of the same server the photos wait for their person.
 * An invite signs someone else in there, and then they go.
 */
export const lossBetween = async (
  from: ServerConnection,
  to: ServerConnection,
  link: EntryLink | null,
  loss: Loss,
): Promise<string | null> => {
  if (sameServer(from.mediaUrl, to.mediaUrl)) return null;

  return keepsPhotos(from, to) && link?.kind !== "invite" ? null : loss();
};

/** A change to the server at an address that the app opened, and what it takes. */
export interface SwitchServer {
  readonly from: ServerConnection;
  /** The link that opens on it; null for the address alone. */
  readonly link: EntryLink | null;
  readonly loss: Loss;
  /** Asks the person whether to switch, and says what that loses. */
  readonly ask: (losing: string | null) => Promise<boolean>;
  readonly find: () => Promise<ConnectResult>;
  /** Whether the app is still on `from`. */
  readonly isHere: () => boolean;
}

/**
 * Asks the person, and finds the server; null when they stay, or the app went elsewhere meanwhile.
 * They are asked before anything is asked of the server. While photos wait it is found first: only
 * then the app knows whether it is another address of the same one, which keeps them.
 */
export const agreedServer = async ({
  from,
  link,
  loss,
  ask,
  find,
  isHere,
}: SwitchServer): Promise<ConnectResult | null> => {
  const asksFirst = (await loss()) === null;

  if (asksFirst && !(await ask(null))) return null;

  const result = await find();

  if (!isHere()) return null;

  if (!result.ok) return result;

  const losing = await lossBetween(from, result.connection, link, loss);

  if (asksFirst && losing === null) return result;

  return (await ask(losing)) && isHere() ? result : null;
};
