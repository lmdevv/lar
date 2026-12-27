import { Schema } from "effect";

/** Annotation key naming the Convex table an ID schema points into. */
export const CONVEX_TABLE_ANNOTATION = "convexTable";

/** An account. Each person in the household signs in with their own. */
export const UserId = Schema.NonEmptyString.pipe(Schema.brand("UserId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "users",
});

/** An account, as a branded Convex document ID. */
export type UserId = typeof UserId.Type;

/** A viewing profile that belongs to one account. */
export const ProfileId = Schema.NonEmptyString.pipe(Schema.brand("ProfileId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "profiles",
});

/** A viewing profile ID. */
export type ProfileId = typeof ProfileId.Type;

/** A library: a named set of folders scanned as movies, shows, or both. */
export const LibraryId = Schema.NonEmptyString.pipe(Schema.brand("LibraryId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "libraries",
});

/** A library ID. */
export type LibraryId = typeof LibraryId.Type;

/** A movie or a show. */
export const TitleId = Schema.NonEmptyString.pipe(Schema.brand("TitleId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "titles",
});

/** A movie or show ID. */
export type TitleId = typeof TitleId.Type;

/** A season of a show. */
export const SeasonId = Schema.NonEmptyString.pipe(Schema.brand("SeasonId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "seasons",
});

/** A season ID. */
export type SeasonId = typeof SeasonId.Type;

/** An episode of a show. */
export const EpisodeId = Schema.NonEmptyString.pipe(Schema.brand("EpisodeId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "episodes",
});

/** An episode ID. */
export type EpisodeId = typeof EpisodeId.Type;

/** One media file on disk. A movie may have several versions. */
export const MediaFileId = Schema.NonEmptyString.pipe(Schema.brand("MediaFileId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "mediaFiles",
});

/** A media file ID. */
export type MediaFileId = typeof MediaFileId.Type;

/** One song's audio file in a music library. */
export const TrackId = Schema.NonEmptyString.pipe(Schema.brand("TrackId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "tracks",
});

/** A track ID. */
export type TrackId = typeof TrackId.Type;

/** An artist in a music library. */
export const ArtistId = Schema.NonEmptyString.pipe(Schema.brand("ArtistId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "artists",
});

/** An artist ID. */
export type ArtistId = typeof ArtistId.Type;

/** One photo or video in someone's vault or in a photo library. */
export const PhotoId = Schema.NonEmptyString.pipe(Schema.brand("PhotoId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "photos",
});

/** A photo ID. */
export type PhotoId = typeof PhotoId.Type;

/** Files made from a photo that nothing shows any more, waiting to be deleted. */
export const PhotoGarbageId = Schema.NonEmptyString.pipe(Schema.brand("PhotoGarbageId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "photoGarbage",
});

/** The ID of a photo's files waiting to be deleted. */
export type PhotoGarbageId = typeof PhotoGarbageId.Type;

/** A background job the media service runs: scan, metadata refresh, backup, or migration. */
export const JobId = Schema.NonEmptyString.pipe(Schema.brand("JobId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "jobs",
});

/** A job ID. */
export type JobId = typeof JobId.Type;

/** One device's logical playback of one file. Playback tokens name it in `sid`. */
export const PlaybackSessionId = Schema.NonEmptyString.pipe(
  Schema.brand("PlaybackSessionId"),
).annotate({
  [CONVEX_TABLE_ANNOTATION]: "playbackSessions",
});

/** A playback session ID. */
export type PlaybackSessionId = typeof PlaybackSessionId.Type;

/** An API key. The secret itself is never stored. */
export const ApiKeyId = Schema.NonEmptyString.pipe(Schema.brand("ApiKeyId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "apiKeys",
});

/** An API key ID. */
export type ApiKeyId = typeof ApiKeyId.Type;

/** An invite to create an account. */
export const InviteId = Schema.NonEmptyString.pipe(Schema.brand("InviteId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "invites",
});

/** An invite ID. */
export type InviteId = typeof InviteId.Type;

/** A Convex Auth session: one signed-in browser, CLI, device, or API key. */
export const AuthSessionId = Schema.NonEmptyString.pipe(Schema.brand("AuthSessionId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "authSessions",
});

/** A sign-in session ID. */
export type AuthSessionId = typeof AuthSessionId.Type;

/** A backup archive recorded by the media service. */
export const BackupId = Schema.NonEmptyString.pipe(Schema.brand("BackupId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "backups",
});

/** A backup ID. */
export type BackupId = typeof BackupId.Type;

/** A collection of titles, such as one imported from Jellyfin or Plex. */
export const CollectionId = Schema.NonEmptyString.pipe(Schema.brand("CollectionId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "collections",
});

/** A collection ID. */
export type CollectionId = typeof CollectionId.Type;

/** A person credited on titles: an actor, director, writer, or other cast and crew. */
export const PersonId = Schema.NonEmptyString.pipe(Schema.brand("PersonId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "people",
});

/** A person ID. */
export type PersonId = typeof PersonId.Type;

/** A dynamically registered MCP OAuth client. */
export const OAuthClientId = Schema.NonEmptyString.pipe(Schema.brand("OAuthClientId")).annotate({
  [CONVEX_TABLE_ANNOTATION]: "oauthClients",
});

/** A dynamically registered MCP OAuth client ID. */
export type OAuthClientId = typeof OAuthClientId.Type;

/** A pending, approved, denied, or consumed MCP OAuth authorization request. */
export const OAuthAuthRequestId = Schema.NonEmptyString.pipe(
  Schema.brand("OAuthAuthRequestId"),
).annotate({
  [CONVEX_TABLE_ANNOTATION]: "oauthAuthRequests",
});

/** An MCP OAuth authorization request ID. */
export type OAuthAuthRequestId = typeof OAuthAuthRequestId.Type;
