/**
 * Transport contract for one-to-one encrypted local links between two Lar apps on the same network.
 */

/** Maximum UTF-8 byte length of one framed message on a local link. */
export const LOCAL_LINK_MAX_BYTES = 8 * 1024;

/**
 * Callbacks invoked for a single local link's lifecycle. None runs before `listen` or `connect` has
 * handed over the link, and none runs after its owner calls `close`.
 */
export interface LocalLinkHandlers {
  /** Called once when the encrypted connection completes its handshake. */
  readonly onOpen: () => void;
  /** Called for each UTF-8 message received on the open link. */
  readonly onMessage: (text: string) => void;
  /** Called at most once when the link or listener closes or fails. */
  readonly onClose: () => void;
}

/** An active or pending local link handle. */
export interface LocalLinkHandle {
  /** Sends a UTF-8 message; messages larger than `LOCAL_LINK_MAX_BYTES` close the link. */
  readonly send: (text: string) => void;
  /** Closes the link or stops listening. Safe to call more than once. */
  readonly close: () => void;
}

/** A one-use local link listener bound to an ephemeral port. */
export interface ListeningLocalLink extends LocalLinkHandle {
  /** Local IPv4 addresses on active `en*` interfaces. */
  readonly hosts: ReadonlyArray<string>;
  /** Ephemeral TCP port the listener bound to. */
  readonly port: number;
}

/** Transport for creating and joining encrypted one-to-one local links. */
export interface LocalLinks {
  /** Generates a fresh 32-byte base64url pre-shared key. */
  readonly randomKey: () => string;
  /** Listens on an ephemeral port until one peer finishes the TLS handshake with `key`. */
  readonly listen: (key: string, handlers: LocalLinkHandlers) => Promise<ListeningLocalLink>;
  /** Dials `hosts` on `port` with `key`, keeping the first connection that opens. */
  readonly connect: (
    key: string,
    hosts: ReadonlyArray<string>,
    port: number,
    handlers: LocalLinkHandlers,
  ) => LocalLinkHandle;
}
