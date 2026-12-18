import type { SessionPrincipal, TicketAdmission, TicketRefused } from "@lar-media/contracts/ticket";
import { Context, type Effect, type Redacted } from "effect";

/** Only an already running HLS playback can continue on its original admission. */
export interface Grant {
  readonly principal: SessionPrincipal;
  readonly sessionEnded: Effect.Effect<void>;
  readonly admission: TicketAdmission;
}

/** Checks a personal play ticket against the station in the route. */
export interface Interface {
  readonly admit: (
    ticket: Redacted.Redacted,
    stationId: string,
    kind: "radio" | "radiotest",
    continuing?: TicketAdmission,
  ) => Effect.Effect<Grant, TicketRefused["reason"]>;
}

/** The media server's ticket verifier for radio. */
export class Service extends Context.Service<Service, Interface>()("@lar-media/server/RadioGate") {}
