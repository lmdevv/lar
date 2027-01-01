import type { GenericValidator, PropertyValidators } from "convex/values";

import type { Scope } from "./scopes.ts";

/** The domains: one folder each in the one Convex schema (ADR 0008). */
export const domains = ["core", "movies", "music"] as const;

/** A domain, the first part of every command name. */
export type Domain = (typeof domains)[number];

/**
 * How a command runs in Convex: a `query` reads and can be subscribed to, a `mutation` writes in
 * one transaction, and an `action` may call services outside Convex.
 */
export const commandKinds = ["query", "mutation", "action"] as const;

/** A command's kind: `query`, `mutation`, or `action`. */
export type CommandKind = (typeof commandKinds)[number];

/** What a command can do to what a person keeps, from least to most severe. */
export const doesLabels = ["reads", "adds", "edits", "deletes"] as const;

/**
 * What a command can do, so an agent or its client knows before running it:
 *
 * - `reads` changes nothing a person could notice.
 * - `adds` makes something new; changes only playback and personal listening or watching state
 *   (play, pause, seek, queue, progress, watched marks, likes, My List, ratings), even when it
 *   clears some of it; or starts work that changes no existing thing (a scan, diagnostics, a
 *   sign-in, a group session you start or join). Nothing else that exists is lost.
 * - `edits` changes a lasting thing that already exists: a name, metadata, settings, roles,
 *   permissions, a playlist's order, or one entry taken out of a list a person keeps.
 * - `deletes` removes a whole thing or wipes data: a playlist, library, person, session, key, link,
 *   download, or history.
 *
 * A command that can do more than one of these is labeled with the most severe, and a side effect
 * counts: a command that also signs someone out removes their session, so it `deletes`. Two things
 * do not count: upkeep the server also does on its own (a scan dropping what is gone from disk, a
 * backup pruning archives past retention, a person's provider details fetched again), and a
 * sign-in that replaces the caller's own earlier one.
 */
export type Does = (typeof doesLabels)[number];

/**
 * A command's name: its domain, its module path, and its function, such as `core.server.info`. The
 * Convex function is the same path with folders and a colon, `core/server:info`, and the clients
 * call it as `api.core.server.info`.
 */
export type CommandName = `${Domain}.${string}.${string}`;

/** One user, client, or agent action, declared once; the generator writes every entry point. */
export interface Command {
  readonly name: CommandName;
  readonly kind: CommandKind;
  readonly does: Does;
  /** Who may call it. The generator refuses a command without one. */
  readonly scope: Scope;
  /**
   * Refuses API-key sessions that hold the scope: a command that makes a credential, an account, a
   * link, or a role would let a leaked key outlive its own revocation (ADR 0004).
   */
  readonly refusesKeys?: true;
  /**
   * Where an agent may run it as a tool (`ToolReach` in `@lar-media/contracts/command-access`);
   * anywhere when left out. Anything that opens the server to the internet, such as the agents
   * setting or a key's internet switch, must be `never`: otherwise an agent holding only tools, a
   * prompt-injected one included, could open the server and hand out a key that works from the
   * internet, so only a person does that, with `lar` or the account client. `household` for one a
   * key used at the guest address must not reach.
   */
  readonly tool?: "household" | "never";
  /**
   * An app sends it on its own, at least sometimes, such as a playback position, a heartbeat, or
   * the player moving to the next song, or its answer serves only the page that asked, such as a
   * ticket to play a song. One still on its way then loses nothing a person keeps. The web apps ask
   * before a page closes while any other change waits for the server, so leave this out for whatever
   * else a person does. A command that only reads is one without saying so.
   */
  readonly background?: true;
  /** One line for the skill reference, CLI help, and the command menu. */
  readonly summary: string;
  /** The arguments, written as Convex `args`. */
  readonly args: PropertyValidators;
  readonly result: GenericValidator;
}

type Definition = Omit<Command, "name" | "kind" | "does">;

/** Declares a query: it reads state, and clients can subscribe to it. */
export const query = (name: CommandName, definition: Omit<Definition, "background">): Command => ({
  ...definition,
  name,
  kind: "query",
  does: "reads",
});

/** Declares a mutation: it changes state in one transaction, so it never only reads. */
export const mutation = (
  name: CommandName,
  definition: Definition & { readonly does: Exclude<Does, "reads"> },
): Command => ({
  ...definition,
  name,
  kind: "mutation",
});

/** Declares an action: it may call services outside Convex, such as a random source or the network. */
export const action = (
  name: CommandName,
  definition: Definition & { readonly does: Does },
): Command => ({
  ...definition,
  name,
  kind: "action",
});
