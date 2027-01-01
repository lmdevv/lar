import { NOT_UPLOADED, asSentence } from "./upload-words";

/**
 * Why a phone did not upload a photo, as its native sender decides (`Trouble.swift`). Each reason
 * stands in `upload-troubles.json` with its rules, which the sender's tests read too.
 */
export type UploadReason = keyof typeof WORDS;

const WORDS = {
  gone: "Lar Photos no longer has this. Pick it again.",
  unread: "This couldn't be fetched from your library. Connect to the internet and try again.",
  empty: NOT_UPLOADED.empty,
  kind: NOT_UPLOADED.kind,
  phone: "Your device has no room to prepare this.",
  signIn: NOT_UPLOADED.signIn,
  forbidden: NOT_UPLOADED.forbidden,
  broken: NOT_UPLOADED.broken,
  room: "The server has no room for this file.",
  refused: "The server didn't take this file.",
  large: "The server's proxy takes no file this large.",
  address: "Photos can't be uploaded at this server's address.",
  server: "The server couldn't take this file now.",
} as const;

/** Every reason there is. */
export const UPLOAD_REASONS = Object.keys(WORDS);

/** The reason as a person reads it: in the server's own sentence where it gave one. */
export const whyOf = (reason: UploadReason, message: string | null): string =>
  message === null ? WORDS[reason] : asSentence(message);
