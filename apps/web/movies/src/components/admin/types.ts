import type { PlatformSdk } from "@lar-media/sdk/promise";

type Result<Method> = Method extends (...args: never) => Promise<infer A> ? A : never;

type RowOf<Method> =
  Result<Method> extends { readonly page: ReadonlyArray<infer Row> } ? Row : never;

type Core = PlatformSdk["core"];

type Movies = PlatformSdk["movies"];

/** A library as the core lists it, with the caller's grant level. */
export type Library = RowOf<Core["libraries"]["list"]>;

/** A library with its items, folders, and latest scan. */
export type LibraryDetail = Result<Core["libraries"]["get"]>;

/** A library's latest scan. */
export type Scan = NonNullable<LibraryDetail["scan"]>;

/** One run of the Jellyfin or Plex importer. */
export type ImportRun = Result<Movies["imports"]["get"]>;

/** The edits `movies.metadata.edit` sets on a title. */
export type MetadataOverrides = NonNullable<Parameters<Movies["metadata"]["edit"]>[0]["set"]>;

/** A user here, as the importer maps source users onto them. */
export type Person = RowOf<Core["accounts"]["users"]["list"]>;

/** One file of a library as its managers review it, with its title, episode, and match. */
export type LibraryFile = RowOf<Movies["files"]["list"]>;

/** Which of a library's files to list. */
export type LibraryFileFilter = NonNullable<Parameters<Movies["files"]["list"]>[0]["filter"]>;

/** A library's missing files, since when, and its unmatched titles. */
export type LibraryFileSummary = Result<Movies["files"]["summary"]>;
