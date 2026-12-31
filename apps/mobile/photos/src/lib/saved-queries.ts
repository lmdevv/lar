/**
 * The queries a launch saves for the next one to show at once: the server's setup and who is
 * signed in, which decide the phase.
 */
export const SAVED_QUERIES = ["core.server.info", "core.auth.sessions.current"] as const;
