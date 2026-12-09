import { Option } from "effect";

import { parseAppId } from "./brands";
import type { AppId } from "./brands";
import { parseServerOrigin } from "./server-address";
import type { ServerOrigin } from "./server-address";

/**
 * What the setup page shows: the address field, filled in with a server when there is one, or
 * that the saved server can't be reached, with Retry and Change server.
 */
export type SetupState =
  | { readonly kind: "connect"; readonly server: ServerOrigin | null }
  | { readonly kind: "unreachable"; readonly server: ServerOrigin };

/** The setup page of one app in one state. */
export interface SetupPage {
  readonly app: AppId;
  readonly state: SetupState;
}

/** The query string the app loads its setup page with, such as `app=movies&state=connect`. */
export const setupSearch = (page: SetupPage): string => {
  const query = new URLSearchParams({ app: page.app, state: page.state.kind });

  if (page.state.server !== null) query.set("server", page.state.server);

  return query.toString();
};

/** Reads the setup page's query string, as {@link setupSearch} writes it; null when it is not one. */
export const parseSetupQuery = (search: string): SetupPage | null => {
  const query = new URLSearchParams(search);
  const app = parseAppId(query.get("app") ?? "");
  const server = Option.getOrNull(parseServerOrigin(query.get("server") ?? ""));
  const state = query.get("state");

  if (app === null) return null;

  if (state === "connect") return { app, state: { kind: "connect", server } };

  if (state === "unreachable" && server !== null)
    return { app, state: { kind: "unreachable", server } };

  return null;
};
