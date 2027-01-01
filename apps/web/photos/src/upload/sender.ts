import { PhotoFile } from "@lar-media/contracts/photo-uploads";
import { NOT_UPLOADED } from "@lar-media/photos-core/upload-words";
import { PhotoUploads, TokenStorage } from "@lar-media/sdk/effect";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { isFailure } from "@lar-media/ui/lib/failure";
import { Effect, Option, Redacted, Schema } from "effect";

import { FileRefused } from "./file-refused";
import { readPiece } from "./read-piece";

/** What a file came to: whether the vault had it already, or had it in the trash. */
export type Sent = Pick<PhotoUploads.Uploaded, "had" | "restored">;

/** What the sender of a file hears, and how it is ended. */
export interface Listener {
  /**
   * Ends the sending: nothing more is sent, and what the server has of the file is given up there. A
   * start that is on its way is heard first, since only its answer names what there is to give up.
   */
  readonly signal: AbortSignal;
  /** The server was reached, or has more of the file: this many bytes. */
  readonly onSent: (bytes: number) => void;
  /** The server is out of reach. The file goes on once it is back, however long that takes. */
  readonly onAway: () => void;
}

/** Puts a file into the person's vault. */
export type Send = (file: File, sha256: string, listener: Listener) => Promise<Sent>;

/** The server and the session files are sent as. */
interface Account {
  /** Where the media server answers. */
  readonly url: string;
  /** The browser's session now, which another tab can sign in to as someone else. */
  readonly session: Pick<PlatformSdk["session"], "accessToken" | "refreshOnRefusal">;
  /** The person and the session the files are for, as `userId|sessionId`. */
  readonly subject: string;
  /** What says `online` when the browser is on a network again: its window. */
  readonly network: EventTarget;
}

/** What is known of a file while it is sent. */
interface Sending {
  /** What the server calls its upload; null until it has said so. */
  id: string | null;
  /** The token of the last request. */
  token: string | null;
  /** The most bytes the server has had. */
  most: number;
}

const describe = (file: File, sha256: string): PhotoFile => {
  if (file.size === 0) throw new FileRefused(NOT_UPLOADED.empty);

  const described = Schema.decodeOption(PhotoFile)({
    name: file.name,
    bytes: file.size,
    sha256,
    modifiedAt: Math.max(0, Math.round(file.lastModified)),
  });

  if (Option.isNone(described)) throw new FileRefused("Lar takes no file with this name.");

  return described.value;
};

/** Ends when `network` says that the browser is on one again. */
const backOn = (network: EventTarget): Effect.Effect<void> =>
  Effect.callback((resume) => {
    const hear = (): void => resume(Effect.void);

    network.addEventListener("online", hear, { once: true });

    return Effect.sync(() => network.removeEventListener("online", hear));
  });

/** Sends files as `account`, and as nobody once the browser's session is another one. */
export const senderFor = ({ url, session, subject, network }: Account): Send => {
  const heldToken = async (): Promise<string | null> => {
    const token = await session.accessToken();

    return token !== null && Option.contains(TokenStorage.subjectOf(Redacted.make(token)), subject)
      ? token
      : null;
  };

  /** Has the session renew the token that the server refused, unless it has another one by now. */
  const renew = (cause: unknown, refused: string | null): Promise<void> =>
    session
      .refreshOnRefusal((token) => (token === refused ? Promise.reject(cause) : Promise.resolve()))
      .catch(() => undefined);

  return async (file, sha256, { signal, onSent, onAway }) => {
    const described = describe(file, sha256);
    const sending: Sending = { id: null, token: null, most: 0 };

    const server = {
      url,
      bearer: Effect.promise(async () => {
        sending.token = await heldToken();

        return Option.map(Option.fromNullOr(sending.token), (token) => Redacted.make(token));
      }),
    };

    const work = PhotoUploads.upload(
      server,
      described,
      (start, end) =>
        Effect.tryPromise({
          try: () => readPiece(file, start, end),
          catch: () => new FileRefused(NOT_UPLOADED.gone),
        }),
      (bytes, id) =>
        Effect.sync(() => {
          sending.id = id;
          sending.most = Math.max(sending.most, bytes);
          onSent(bytes);
        }),
      Effect.andThen(Effect.sync(onAway), backOn(network)),
    );

    /**
     * Sends the file, and goes on with a renewed token when the server refuses the one it has. It
     * does so once, and again only after the server had more of the file.
     */
    const attempt = async (renewedAt: number): Promise<Sent> => {
      try {
        return await Effect.runPromise(work, { signal });
      } catch (cause) {
        if (signal.aborted || !isFailure(cause, "Unauthenticated")) throw cause;

        if (sending.most <= renewedAt) throw cause;

        await renew(cause, sending.token);

        if ((await heldToken()) === null) throw cause;
      }

      return attempt(sending.most);
    };

    try {
      return await attempt(-1);
    } catch (cause) {
      // The bytes of a file that changed are of no use to anyone either.
      if (sending.id !== null && (signal.aborted || cause instanceof FileRefused)) {
        await Effect.runPromise(Effect.ignore(PhotoUploads.cancel(server, sending.id)));
      }

      throw cause;
    }
  };
};
