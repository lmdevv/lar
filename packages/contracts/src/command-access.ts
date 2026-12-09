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
