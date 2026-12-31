import { Brand } from "effect";

import type { Me } from "./me";
import type { PhaseInputs } from "./session-phase";

/** A user's id for a test. */
export const asUserId = Brand.nominal<Me["userId"]>();

/** Aiko, signed in with a session that may do everything a member may with photos. */
export const aiko: Me = {
  userId: asUserId("aiko"),
  username: "aiko",
  displayName: null,
  role: "member",
  sessionId: Brand.nominal<Me["sessionId"]>()("s1"),
  kind: "grant",
  scopes: ["account", "photos:read", "photos:play", "photos:edit"],
  device: null,
  internet: false,
};

/** What a server that knows Aiko has said once it answered everything. */
export const signedIn: PhaseInputs = {
  silent: false,
  auth: "signedIn",
  launch: "done",
  signingIn: false,
  hasOwner: true,
  me: aiko,
  retryMe: () => undefined,
  saved: false,
  refused: false,
  person: { userId: aiko.userId, username: "aiko" },
};
