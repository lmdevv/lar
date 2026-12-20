import { Context, type Effect, Schema, type Scope, type Stream } from "effect";

/** Safe to send to listeners even when the station URL contains a secret. */
export class RadioError extends Schema.TaggedError<RadioError, { readonly brand: unique symbol }>()(
  "RadioError",
  {
    reason: Schema.Literals([
      "blocked",
      "dead",
      "geo-blocked",
      "drm",
      "timeout",
      "unsupported",
      "invalid-playlist",
      "capacity",
      "gone",
      "unavailable",
    ]),
  },
) {}

/** An open upstream response. Relative links resolve against the final URL. */
export interface Source {
  readonly url: string;
  readonly contentType: string;
  readonly metaint: number | null;
  readonly body: Stream.Stream<Uint8Array, RadioError>;
}

/** All outbound radio traffic passes through the same public-address checks. */
export interface Interface {
  readonly open: (
    url: string,
    mode: "station" | "manifest" | "segment" | "artwork",
  ) => Effect.Effect<Source, RadioError, Scope.Scope>;
  readonly validate: (url: string) => Effect.Effect<void, RadioError>;
}

/** Owns DNS resolution, redirect and playlist policy, and socket lifetime. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/RadioSource",
) {}
