/**
 * The headers of the IETF's resumable uploads, `draft-ietf-httpbis-resumable-upload`, as a photo
 * upload uses them (ADR 0032). Each interop version names a wire format of the draft: 3 is draft-01,
 * 4 is draft-02, 5 is draft-03, and 6 is draft-04 and draft-05. iOS 27 speaks 6. A client of another
 * version is told nothing of the draft, and so does not count on it.
 */
import { UPLOAD_OFFSET_HEADER } from "@lar-media/contracts/photo-uploads";

const VERSION = "upload-draft-interop-version";

/** Says whether a request ends the file, or whether the server has all of it. */
const COMPLETE = "upload-complete";

/** Version 3 says the opposite, under another name. */
const INCOMPLETE = "upload-incomplete";

const VERSIONS = ["3", "4", "5", "6"] as const;

/** A version of the draft that the server speaks. */
export type DraftVersion = (typeof VERSIONS)[number];

type Headers = Readonly<Record<string, string | undefined>>;

/** Whether a request is one of a client that speaks any version of the draft. */
export const speaksDraft = (headers: Headers): boolean => headers[VERSION] !== undefined;

/** The version of the draft a request speaks, or null when the server does not speak it. */
export const draftOf = (headers: Headers): DraftVersion | null =>
  VERSIONS.find((version) => version === headers[VERSION]?.trim()) ?? null;

/**
 * Whether a request says that its last byte is the file's last. In the draft, one that goes on at an
 * offset says so by leaving the header out.
 */
export const endsFile = (headers: Headers): boolean => {
  const [complete, incomplete] = [headers[COMPLETE], headers[INCOMPLETE]];

  return complete === undefined && incomplete === undefined
    ? draftOf(headers) !== null && headers[UPLOAD_OFFSET_HEADER] !== undefined
    : complete?.trim() === "?1" || incomplete?.trim() === "?0";
};

/** Whether a request says something of a body, which one that only asks for the offset may not. */
export const saysBody = (headers: Headers): boolean =>
  [UPLOAD_OFFSET_HEADER, COMPLETE, INCOMPLETE].some((name) => headers[name] !== undefined);

/** What the `104` of a request says, sent while its body is on the way: where to resume it. */
export const resumableAt = (version: DraftVersion, location: string) => ({
  [VERSION]: version,
  location,
});

const structured = (value: boolean) => (value ? "?1" : "?0");

/** What an answer says of the upload: the bytes the server has, if it knows, and whether it is done. */
export const uploadState = (version: DraftVersion, offset: number | null, done: boolean) => ({
  [VERSION]: version,
  [UPLOAD_OFFSET_HEADER]: offset === null ? undefined : String(offset),
  [COMPLETE]: version === "3" ? undefined : structured(done),
  [INCOMPLETE]: version === "3" ? structured(!done) : undefined,
});
