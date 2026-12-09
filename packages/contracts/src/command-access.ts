/**
 * Who may run a command of the one command list: the rule the core's guards apply on every call
 * (`convex/core/auth/caller.ts`), and the rule the agent tools apply to list what a caller may run.
 * Dependency-free, so the core's Convex functions import it as they are.
 */

/**
 * Whether a session holding the credential scopes `held` holds `scope`, the scope a command
 * declares: `public` needs no session, `signed-in` needs any live session, and any other scope
 * needs a session that holds it now.
 */
export const holdsScope = (held: ReadonlyArray<string>, scope: string): boolean =>
  scope === "public" || scope === "signed-in" || held.includes(scope);

/**
 * Whether a session of `kind`, as `core.auth.sessions.current` names it, was signed in with an API
 * key: the sessions a command declared with `refusesKeys` refuses.
 */
export const isKeySession = (kind: string): boolean => kind === "apiKey";

/**
 * Where an agent may run a command as a tool (`lar mcp`, and `/mcp` on the media service):
 *
 * - `anywhere`, through either door, as the caller's scopes allow.
 * - `household`, only through the household's address: a key used at the guest address
 *   (`/mcp` from the internet) is not offered it. For what a stolen internet key must never
 *   reach, such as a restore or an import that fetches any address the server can reach.
 * - `never`: no agent runs it, whoever signed in, so opening the server to the internet always
 *   takes a person, with `lar` or the account client.
 */
export const toolReaches = ["anywhere", "household", "never"] as const;

/** Where an agent may run a command as a tool: `anywhere`, `household`, or `never`. */
export type ToolReach = (typeof toolReaches)[number];

/** The door an agent's session came in at: `lar mcp` and the household's address are `household`. */
export type ToolDoor = "household" | "guest";

/** Whether a command of `reach` is a tool for an agent whose session came in at `door`. */
export const reachesTool = (reach: ToolReach, door: ToolDoor): boolean =>
  reach === "anywhere" || (reach === "household" && door === "household");
