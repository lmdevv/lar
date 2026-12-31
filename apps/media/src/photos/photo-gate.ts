import type { PhotoFile } from "@lar-media/contracts/photo-seal";
import type { SessionPrincipal, TicketRefused } from "@lar-media/contracts/ticket";
import { Context, type Effect, type Redacted } from "effect";

/** A request for photos with a good pass: whose it is, and when to stop answering it. */
interface Grant {
  readonly principal: SessionPrincipal;
  /** Completes once the session that got the pass ends. */
  readonly sessionEnded: Effect.Effect<void>;
}

/**
 * Checks what a photo's address carries, before the core is asked about the photo, and says when a
 * session that sends or gets one ends (ADR 0032).
 */
export interface Interface {
  /** Admits the pass of a live session of a person of the household, never a guest's. */
  readonly admit: (pass: Redacted.Redacted) => Effect.Effect<Grant, TicketRefused["reason"]>;
  /** Whether the core gave `seal` to this session for `file`. */
  readonly opens: (
    seal: string,
    principal: SessionPrincipal,
    file: PhotoFile,
  ) => Effect.Effect<boolean>;
  /** Completes once a session ends, for a request it made that lasts. */
  readonly ended: (principal: SessionPrincipal) => Effect.Effect<void>;
}

/** The media server's check of photo passes, seals, and sessions. */
export class Service extends Context.Service<Service, Interface>()("@lar-media/server/PhotoGate") {}
