import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";

import {
  domainItem,
  downloadItem,
  downloadResource,
  grantPrincipal,
  level,
  resourceRef,
  restrictions,
} from "./access.ts";
import { action, mutation, query } from "./command.ts";
import type { Command } from "./command.ts";
import { track as musicTrack } from "./music.ts";
import { photoRoom } from "./photos.ts";
import {
  assignableRoles,
  contentDomains,
  credentialScopes,
  playableDomains,
  roles,
} from "./scopes.ts";
import { downloadQuality, settingFields } from "./settings.ts";

const credentialScope = v.union(...credentialScopes.map((scope) => v.literal(scope)));

const role = v.union(...roles.map((name) => v.literal(name)));

const assignableRole = v.union(...assignableRoles.map((name) => v.literal(name)));

const accountStatus = v.union(v.literal("active"), v.literal("suspended"));

const accountDeletionStage = v.union(
  v.literal("authSessions"),
  v.literal("apiKeys"),
  v.literal("deviceGrants"),
  v.literal("invites"),
  v.literal("resetLinks"),
  v.literal("tileApprovals"),
  v.literal("unlockStrikes"),
  v.literal("deviceSettings"),
  v.literal("downloads"),
  v.literal("shareLinks"),
  v.literal("grants"),
  v.literal("movies"),
  v.literal("music"),
  v.literal("photos"),
  v.literal("done"),
);

const contentDomain = v.union(...contentDomains.map((domain) => v.literal(domain)));

const playableDomain = v.union(...playableDomains.map((domain) => v.literal(domain)));

const libraryRow = {
  libraryId: v.id("libraries"),
  name: v.string(),
  kind: contentDomain,
  level,
};

const jobStatus = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("succeeded"),
  v.literal("failed"),
  v.literal("canceled"),
);

/**
 * A library's latest scan as the caller may see it, null before its first: a failed scan's error
 * only to its managers, and the counts and message only to a caller without restrictions.
 */
const libraryScan = v.union(
  v.object({
    jobId: v.id("jobs"),
    status: jobStatus,
    done: v.union(v.number(), v.null()),
    total: v.union(v.number(), v.null()),
    error: v.union(v.string(), v.null()),
    /** What the scan is doing now, such as `probing`; null when it reported nothing. */
    message: v.union(v.string(), v.null()),
    /** When the attempt running now started; null unless it runs. */
    startedAt: v.union(v.number(), v.null()),
    /** Claims so far, the latest attempt's number; a cancel names the attempt it saw. */
    attempt: v.number(),
    /** True while a cancel waits for the running scan's worker to stop. */
    canceling: v.boolean(),
    finishedAt: v.union(v.number(), v.null()),
  }),
  v.null(),
);

/**
 * The job kinds `core.jobs.list` shows: every kind the server's workers claim but `photos.sweep`,
 * which would say that someone has a vault (ADR 0032). The stack suite's own probe kinds never run
 * on a server, so the list leaves them out.
 */
const listedJobKind = v.union(
  v.literal("movies.scan"),
  v.literal("music.scan"),
  v.literal("photos.scan"),
  v.literal("movies.metadata"),
  v.literal("movies.person"),
  v.literal("movies.trickplay"),
  v.literal("movies.segments"),
  v.literal("movies.import.jellyfin"),
  v.literal("movies.import.plex"),
  v.literal("music.lyrics"),
  v.literal("music.artistArtwork"),
  v.literal("photos.ingest"),
  v.literal("photos.video"),
  v.literal("server.backup"),
);

/**
 * What asking a job to stop did: a queued job is canceled at once, a running one stops at its
 * worker's next call, and one that already finished stays as it ended.
 */
export const canceled = v.union(
  v.object({
    outcome: v.literal("finished"),
    status: v.union(v.literal("succeeded"), v.literal("failed"), v.literal("canceled")),
  }),
  v.object({ outcome: v.literal("canceling") }),
  /** It was claimed again after the attempt named, so nothing changed; look again to cancel it. */
  v.object({ outcome: v.literal("movedOn") }),
);

/** What a join invite offers: a new account with `role`, from `invitedBy`. */
const joinInvite = { role: assignableRole, invitedBy: v.string(), expiresAt: v.number() };

/** What a sign-in invite offers: a session as `username`, from `invitedBy`. */
const signInInvite = { username: v.string(), invitedBy: v.string(), expiresAt: v.number() };

const deviceMode = v.union(v.literal("personal"), v.literal("shared"));

const approvalIntent = v.union(v.literal("open"), v.literal("leave"));

/** Why a tile on a shared device is locked (ADR 0006). */
const lockReason = v.union(
  v.literal("admin-rule"),
  v.literal("kid-listed"),
  v.literal("kid-holds-device"),
);

/** Whose proof opens a locked tile: its own person, an adult vouching for a kid, or either. */
const opener = v.union(v.literal("self"), v.literal("adult"), v.literal("self-or-adult"));

/**
 * Where a device's picture and sound go: the device itself, or a Chromecast or AirPlay receiver it
 * drives, which Connect reaches through that device (ADR 0018). A receiver may have no name, as
 * Safari leaves some AirPlay receivers.
 */
const connectOutput = v.union(
  v.object({ kind: v.literal("local") }),
  v.object({ kind: v.literal("cast"), receiver: v.union(v.string(), v.null()) }),
  v.object({ kind: v.literal("airplay"), receiver: v.union(v.string(), v.null()) }),
);

/**
 * What a device reports it plays. `session` names the group session it follows, which must be one
 * its person is in (ADR 0017).
 */
const reportedPlayback = v.object({
  item: domainItem,
  playing: v.boolean(),
  positionMs: v.number(),
  session: v.optional(v.id("togetherSessions")),
});

/** Playback in server time: `positionMs` held at `at`, and moves on while `playing`. */
const anchoredTransport = {
  playing: v.boolean(),
  positionMs: v.number(),
  at: v.number(),
};

/**
 * What a controller asks of a device, in server time (ADR 0018). `transport` plays or pauses
 * `item` at a position, and only while the device still plays that item; `load` plays `item` from
 * a position, whatever the device plays, unless the device already started the load
 * `loadRevision` names, when it only plays, pauses, or seeks what that load started; `stop` plays
 * nothing, as when playback moved to another device.
 */
const connectAsk = v.union(
  v.object({ kind: v.literal("transport"), item: domainItem, ...anchoredTransport }),
  v.object({
    kind: v.literal("load"),
    item: domainItem,
    ...anchoredTransport,
    /** The revision of the request that first asked for this load. */
    loadRevision: v.number(),
  }),
  v.object({ kind: v.literal("stop"), at: v.number() }),
);

const sharedTile = v.object({
  userId: v.id("users"),
  username: v.string(),
  kid: v.boolean(),
  /** The person's unlock code on this device: none set, ready, or off after 5 wrong tries. */
  code: v.union(v.literal("none"), v.literal("ready"), v.literal("off")),
  lock: v.union(
    v.object({ state: v.literal("open") }),
    v.object({ state: v.literal("locked"), because: v.array(lockReason), opensWith: opener }),
  ),
});

const settingsView = v.object({
  user: v.object(settingFields("user", "required")),
  device: v.union(v.object(settingFields("device", "required")), v.null()),
});

/**
 * Why a kept item may no longer play here: the access behind it ended, a kid's restrictions now
 * hide it, or its device became shared and keeps nothing.
 */
const expiredBecause = v.union(v.literal("access"), v.literal("restricted"), v.literal("device"));

/**
 * One item kept on this device, as the device should treat its copy: `available` to hold at
 * `revision`, `expired` to delete, `gone` to delete and remove.
 */
const downloadEntry = v.union(
  v.object({
    item: downloadItem,
    state: v.literal("available"),
    revision: v.string(),
    /**
     * Opaque, and changes whenever what a device keeps beside the item's file may change: a
     * song's lyrics. Null for an item that keeps nothing beside its file.
     */
    extrasRevision: v.union(v.string(), v.null()),
    quality: downloadQuality,
    bytes: v.number(),
    label: v.string(),
  }),
  v.object({ item: downloadItem, state: v.literal("expired"), because: expiredBecause }),
  v.object({ item: downloadItem, state: v.literal("gone") }),
);

/** Who may join a group session: anyone with its link, anyone its host lets in, or no one new. */
const joinSetting = v.union(v.literal("open"), v.literal("approval"), v.literal("locked"));

/** A seat in a group session. Everyone who is not its host is a guest, whatever their role. */
const togetherRole = v.union(v.literal("host"), v.literal("guest"));

/**
 * A group session's shared clock. The position at server time `t` is `positionAtAnchorMs + (t -
 * anchorServerTime) * playbackRate` while playing, and `positionAtAnchorMs` while paused. Each
 * move bumps `revision`; a client applies only a higher one.
 */
const togetherClock = v.object({
  status: v.union(v.literal("playing"), v.literal("paused")),
  positionAtAnchorMs: v.number(),
  anchorServerTime: v.number(),
  playbackRate: v.number(),
  revision: v.number(),
});

const togetherSettings = { join: joinSetting, control: v.boolean(), add: v.boolean() };

/** The name a person goes by in the session's screens, or null to show their username. */
const togetherDisplayName = v.union(v.string(), v.null());

/**
 * The session a write was made for: the write then applies only while the caller is still in it,
 * and fails `conflict` once they left it, or it ended and they started or joined another.
 */
const togetherSessionFence = v.optional(v.id("togetherSessions"));

/** An item as the caller sees it: null when they may not play it, such as a kid and an R movie. */
const shownItem = v.union(domainItem, v.null());

/**
 * One move of the clock. A seek and a skip carry the revision the caller saw. A play or a pause may
 * carry one too, as a client's own moves do, such as a stalled player's hold and its release: it
 * then applies only while the clock is still at that revision, and fails `conflict` otherwise.
 * A skip plays the first queued entry, or `entryId` when it names one, and takes it out of the
 * queue; the entries before it stay.
 */
const controlOp = v.union(
  v.object({ kind: v.literal("play"), revision: v.optional(v.number()) }),
  v.object({ kind: v.literal("pause"), revision: v.optional(v.number()) }),
  v.object({ kind: v.literal("rate"), playbackRate: v.number() }),
  v.object({ kind: v.literal("seek"), positionMs: v.number(), revision: v.number() }),
  v.object({
    kind: v.literal("next"),
    revision: v.number(),
    entryId: v.optional(v.id("togetherEntries")),
  }),
);

/** What a share link names (ADR 0007): an item its maker can play, or a group session they host. */
const shareTarget = v.union(
  v.object({ kind: v.literal("item"), item: domainItem }),
  v.object({ kind: v.literal("session"), domain: playableDomain }),
);

/**
 * Whether a share link still opens: `open`, `revoked`, `expired`, or `dead` when guest links were
 * turned off since it was made or its maker lost the right to make it.
 */
const linkState = v.union(
  v.literal("open"),
  v.literal("revoked"),
  v.literal("expired"),
  v.literal("dead"),
);

/**
 * What the media server knows about transcoding on its machine: the ffmpeg build, each GPU device
 * as one GPU API sees it, and each capability with its status, where and when its latest evidence
 * came from, what it showed as a code, and the end of any quarantine in force. The server stores
 * only the codes of `EvidenceReason` (`@lar-media/contracts/server-functions`); a client reads any
 * string there, so a code a newer server adds leaves the rest of the report readable.
 */
const transcodingReport = v.object({
  build: v.union(
    v.null(),
    v.object({
      version: v.union(v.string(), v.null()),
      kernel: v.string(),
      checkedAt: v.number(),
    }),
  ),
  devices: v.array(
    v.object({
      domain: v.string(),
      node: v.string(),
      opened: v.boolean(),
      model: v.optional(v.string()),
      bus: v.optional(v.string()),
      pci: v.union(v.string(), v.null()),
      kernelDriver: v.union(v.string(), v.null()),
      userDriver: v.union(v.string(), v.null()),
      checkedAt: v.number(),
    }),
  ),
  capabilities: v.array(
    v.object({
      key: v.string(),
      domain: v.string(),
      status: v.union(v.literal("unknown"), v.literal("verified"), v.literal("unsupported")),
      source: v.union(v.literal("listing"), v.literal("probe"), v.null()),
      checkedAt: v.union(v.number(), v.null()),
      reason: v.union(v.string(), v.null()),
      quarantineEndsAt: v.union(v.number(), v.literal("restart"), v.null()),
    }),
  ),
});

/** The core's commands: the server itself, accounts, devices, and the other shared modules. */
export const core = [
  query("core.server.info", {
    summary: "Show this server's name and version, and whether its owner has set it up",
    scope: "public",
    args: {},
    result: v.object({ name: v.string(), version: v.string(), hasOwner: v.boolean() }),
  }),
  action("core.server.time", {
    summary: "Show the server's clock, in milliseconds since the Unix epoch",
    does: "reads",
    scope: "public",
    args: {},
    result: v.object({ serverTime: v.number() }),
  }),
  query("core.server.status", {
    summary:
      "Show what the media server last reported: its version, streams, transcoding devices and capabilities, and when",
    scope: "admin",
    args: {},
    result: v.union(
      v.null(),
      v.object({
        version: v.string(),
        activeStreams: v.number(),
        runsAwaitingExit: v.number(),
        startedAt: v.number(),
        reportedAt: v.number(),
        transcoding: transcodingReport,
      }),
    ),
  }),
  query("core.server.backups.list", {
    summary: "List the server's database backups, newest first",
    scope: "admin",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        id: v.id("backups"),
        fileName: v.string(),
        sizeBytes: v.number(),
        trigger: v.union(v.literal("nightly"), v.literal("manual")),
        takenAt: v.number(),
      }),
    ),
  }),
  query("core.server.backups.active", {
    summary: "Show the backup queued or running now, if any",
    scope: "admin",
    args: {},
    result: v.union(
      v.null(),
      v.object({ jobId: v.id("jobs"), status: v.union(v.literal("queued"), v.literal("running")) }),
    ),
  }),
  mutation("core.server.backups.run", {
    summary: "Back up the server's database now, or join the backup already queued or running",
    does: "adds",
    scope: "admin",
    args: {},
    result: v.object({ jobId: v.id("jobs") }),
  }),
  query("core.server.updates.status", {
    summary:
      "Show whether the server checks GitHub daily for a newer Lar release, the newer release it found, and how Lar is installed",
    scope: "admin",
    args: {},
    result: v.object({
      enabled: v.boolean(),
      /** Null until the media server first starts on the core. */
      server: v.union(
        v.null(),
        v.object({
          /** False while the server's `LAR_UPDATE_CHECK` is off. */
          allowed: v.boolean(),
          install: v.union(v.literal("docker"), v.literal("nixos"), v.literal("other")),
          /** The newer release GitHub named; null unless the check is on and allowed. */
          available: v.union(v.null(), v.string()),
          /** When GitHub last answered; null before it first did. */
          checkedAt: v.union(v.null(), v.number()),
        }),
      ),
    }),
  }),
  mutation("core.server.updates.configure", {
    summary:
      "Turn the server's daily check for a newer Lar release on or off; off also hides a release it found",
    does: "edits",
    scope: "admin",
    args: { enabled: v.boolean() },
    result: v.null(),
  }),
  query("core.server.agents.status", {
    summary:
      "Show whether agents may reach /mcp from the internet, at the install's guest address, with API keys switched to it",
    scope: "account",
    args: {},
    result: v.object({
      /** Whether the guest address serves /mcp to API keys whose own switch is on. */
      internet: v.boolean(),
      /** The install's guest address, which the setting needs; null when it has none. */
      address: v.union(v.string(), v.null()),
    }),
  }),
  mutation("core.server.agents.configure", {
    summary:
      "Let agents reach /mcp from the internet at the install's guest address, with API keys switched to it, or stop them at once",
    does: "edits",
    scope: "admin",
    refusesKeys: true,
    tool: "never",
    args: { internet: v.boolean() },
    result: v.null(),
  }),

  query("core.auth.sessions.current", {
    summary: "Show who is signed in, how, with which scopes, and on which device in what order",
    scope: "signed-in",
    args: {},
    result: v.object({
      userId: v.id("users"),
      username: v.string(),
      /** The name the person goes by, or null to go by their username. */
      displayName: v.union(v.string(), v.null()),
      role,
      sessionId: v.id("authSessions"),
      kind: v.union(
        v.literal("password"),
        v.literal("apiKey"),
        v.literal("deviceCode"),
        v.literal("tile"),
        v.literal("guest"),
        v.literal("grant"),
      ),
      scopes: v.array(credentialScope),
      device: v.union(v.null(), v.object({ deviceId: v.id("devices"), joinSequence: v.number() })),
      /**
       * Whether an API key signed this session in and may be used from the internet now: the
       * key's own switch and the admin's setting are both on. False for every other session.
       */
      internet: v.boolean(),
    }),
  }),
  query("core.auth.sessions.list", {
    summary:
      "List your signed-in browsers, apps, devices, and API keys' sign-ins, newest first, with the device each is on",
    scope: "account",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        sessionId: v.id("authSessions"),
        kind: v.union(
          v.literal("password"),
          v.literal("apiKey"),
          v.literal("deviceCode"),
          v.literal("tile"),
          v.literal("grant"),
        ),
        /** What it calls itself: its device's name, its key's or device sign-in's name, or its app grant's name; null for none. */
        name: v.union(v.string(), v.null()),
        device: v.union(v.null(), v.object({ deviceId: v.id("devices"), name: v.string() })),
        scopes: v.array(credentialScope),
        signedInAt: v.number(),
        expiresAt: v.number(),
        /** The session this call came from. */
        current: v.boolean(),
      }),
    ),
  }),
  mutation("core.auth.sessions.end", {
    summary: "Sign out one of your sessions",
    does: "deletes",
    scope: "account",
    args: { sessionId: v.id("authSessions") },
    result: v.null(),
  }),
  mutation("core.auth.sessions.revoke", {
    summary:
      "End the session a refresh token belongs to, deleting it and every refresh token it has; confirmed even when it had already ended",
    does: "deletes",
    scope: "public",
    args: { refreshToken: v.string() },
    result: v.object({ confirmed: v.literal(true) }),
  }),
  mutation("core.auth.sessions.endAll", {
    summary: "Sign out every password and device session you have, or every other one",
    does: "deletes",
    scope: "account",
    args: { keepCurrent: v.boolean() },
    result: v.null(),
  }),

  action("core.auth.apiKeys.create", {
    summary: "Create an API key with some of this session's scopes and show its secret once",
    does: "adds",
    scope: "account",
    refusesKeys: true,
    args: {
      name: v.string(),
      scopes: v.array(credentialScope),
      expiresInDays: v.optional(v.number()),
    },
    result: v.object({
      keyId: v.id("apiKeys"),
      key: v.string(),
      expiresAt: v.union(v.number(), v.null()),
    }),
  }),
  query("core.auth.apiKeys.list", {
    summary:
      "List your API keys that still work or ran out, newest first, with their scopes, last use, and internet switch; never their secrets",
    scope: "account",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        keyId: v.id("apiKeys"),
        name: v.string(),
        scopes: v.array(credentialScope),
        createdAt: v.number(),
        expiresAt: v.union(v.number(), v.null()),
        /** When it last signed in, or null when it never has. */
        lastUsedAt: v.union(v.number(), v.null()),
        /**
         * Whether its internet switch is on: switched on since the admin last turned agents from
         * the internet off, which ends every switch.
         */
        internet: v.boolean(),
        /** Whether this credential is a manual API key or an MCP OAuth connection. */
        kind: v.union(v.literal("apiKey"), v.literal("oauth")),
        /** OAuth connection details when `kind` is `"oauth"`, else null. */
        oauth: v.union(
          v.null(),
          v.object({
            redirectOrigin: v.string(),
          }),
        ),
      }),
    ),
  }),
  mutation("core.auth.apiKeys.setInternet", {
    summary:
      "Let one of your API keys reach /mcp from the internet while the admin allows that, or stop it; their turning it off stops every key, and a stop takes effect on its next request",
    does: "edits",
    scope: "account",
    refusesKeys: true,
    tool: "never",
    args: { keyId: v.id("apiKeys"), internet: v.boolean() },
    result: v.null(),
  }),
  mutation("core.auth.apiKeys.revoke", {
    summary: "Revoke one of your API keys and sign out what it signed in",
    does: "deletes",
    scope: "account",
    args: { keyId: v.id("apiKeys") },
    result: v.null(),
  }),
  mutation("core.auth.apiKeys.endAll", {
    summary: "Stop every API key you have made so far",
    does: "deletes",
    scope: "account",
    args: {},
    result: v.null(),
  }),

  action("core.auth.deviceCodes.start", {
    summary: "Start a device sign-in and return its user code and secret device code",
    does: "adds",
    scope: "public",
    args: { clientName: v.string() },
    result: v.object({
      deviceCode: v.string(),
      userCode: v.string(),
      expiresAt: v.number(),
      intervalSeconds: v.number(),
    }),
  }),
  query("core.auth.deviceCodes.lookup", {
    summary: "Show the device waiting on a user code",
    scope: "account",
    args: { userCode: v.string() },
    result: v.object({
      clientName: v.string(),
      state: v.union(
        v.literal("pending"),
        v.literal("approved"),
        v.literal("denied"),
        v.literal("redeemed"),
        v.literal("expired"),
      ),
      expiresAt: v.number(),
    }),
  }),
  mutation("core.auth.deviceCodes.approve", {
    summary: "Sign a waiting device in as you, with some of this session's scopes",
    does: "adds",
    scope: "account",
    refusesKeys: true,
    args: { userCode: v.string(), scopes: v.array(credentialScope) },
    result: v.null(),
  }),
  mutation("core.auth.deviceCodes.deny", {
    summary: "Refuse a waiting device",
    does: "edits",
    scope: "account",
    args: { userCode: v.string() },
    result: v.null(),
  }),

  query("core.auth.oauth.lookup", {
    summary: "Show an MCP OAuth authorization request waiting for approval",
    scope: "account",
    refusesKeys: true,
    tool: "never",
    args: { requestId: v.string() },
    result: v.object({
      requestId: v.id("oauthAuthRequests"),
      clientName: v.string(),
      redirectUri: v.string(),
      redirectOrigin: v.string(),
      resource: v.string(),
      requestedScopes: v.array(v.string()),
      state: v.union(
        v.literal("pending"),
        v.literal("approved"),
        v.literal("denied"),
        v.literal("consumed"),
        v.literal("expired"),
      ),
      expiresAt: v.number(),
    }),
  }),
  action("core.auth.oauth.approve", {
    summary:
      "Approve a pending MCP OAuth authorization request with chosen scopes and return its callback redirect URL",
    does: "adds",
    scope: "account",
    refusesKeys: true,
    tool: "never",
    args: {
      requestId: v.string(),
      scopes: v.array(credentialScope),
      expiresInDays: v.optional(v.number()),
    },
    result: v.object({ redirectUrl: v.string() }),
  }),
  mutation("core.auth.oauth.deny", {
    summary:
      "Deny a pending MCP OAuth authorization request and return its callback error redirect URL",
    does: "edits",
    scope: "account",
    refusesKeys: true,
    tool: "never",
    args: { requestId: v.string() },
    result: v.object({ redirectUrl: v.string() }),
  }),

  action("core.accounts.invites.create", {
    summary:
      "Create an invite link code for someone new, who picks their own username and password",
    does: "adds",
    scope: "admin",
    refusesKeys: true,
    args: { role: v.optional(assignableRole), expiresInDays: v.optional(v.number()) },
    result: v.object({ inviteId: v.id("invites"), code: v.string(), expiresAt: v.number() }),
  }),
  action("core.accounts.invites.createSignIn", {
    summary:
      "Create a one-time invite link code that signs a person in within 15 minutes: yourself, or someone whose password you may reset",
    does: "adds",
    scope: "account",
    refusesKeys: true,
    args: { userId: v.id("users") },
    result: v.object({ inviteId: v.id("invites"), code: v.string(), expiresAt: v.number() }),
  }),
  query("core.accounts.invites.lookup", {
    summary: "Show what an invite code offers, or refuse it when it no longer works",
    scope: "public",
    args: { code: v.string() },
    result: v.union(
      v.object({ kind: v.literal("join"), ...joinInvite }),
      v.object({ kind: v.literal("signIn"), ...signInInvite }),
    ),
  }),
  query("core.accounts.invites.list", {
    summary: "List the invites that still work, latest to expire first",
    scope: "admin",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.union(
        v.object({ kind: v.literal("join"), inviteId: v.id("invites"), ...joinInvite }),
        v.object({ kind: v.literal("signIn"), inviteId: v.id("invites"), ...signInInvite }),
      ),
    ),
  }),
  mutation("core.accounts.invites.revoke", {
    summary: "Revoke an invite so its code stops working",
    does: "deletes",
    scope: "admin",
    args: { inviteId: v.id("invites") },
    result: v.null(),
  }),

  action("core.accounts.resetLinks.create", {
    summary: "Create a one-time link code that lets someone set a new password within a day",
    does: "adds",
    scope: "admin",
    refusesKeys: true,
    args: { userId: v.id("users") },
    result: v.object({ code: v.string(), expiresAt: v.number() }),
  }),
  query("core.accounts.resetLinks.lookup", {
    summary: "Show whose password a reset code sets, or refuse it when it no longer works",
    scope: "public",
    args: { code: v.string() },
    result: v.object({ username: v.string(), expiresAt: v.number() }),
  }),

  action("core.accounts.users.create", {
    summary: "Create a user with a username and password you choose for them",
    does: "adds",
    scope: "admin",
    refusesKeys: true,
    args: { username: v.string(), password: v.string(), role: v.optional(assignableRole) },
    result: v.object({ userId: v.id("users") }),
  }),
  query("core.accounts.users.list", {
    summary: "List every user with their role and account status, by username",
    scope: "admin",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        userId: v.id("users"),
        username: v.string(),
        displayName: v.union(v.string(), v.null()),
        role,
        status: accountStatus,
        suspendedAt: v.union(v.number(), v.null()),
      }),
    ),
  }),
  mutation("core.accounts.users.setRole", {
    summary: "Make someone else an admin or a member; the owner's role never changes this way",
    does: "deletes",
    scope: "admin",
    refusesKeys: true,
    args: { userId: v.id("users"), role: assignableRole },
    result: v.null(),
  }),
  mutation("core.accounts.users.handOverOwnership", {
    summary: "Hand ownership of this server to another user and stay an admin, as the owner",
    does: "edits",
    scope: "admin",
    refusesKeys: true,
    args: { userId: v.id("users") },
    result: v.null(),
  }),
  mutation("core.accounts.users.suspend", {
    summary:
      "Suspend an account so it cannot sign in and end its sessions, keys, grants, and links while keeping its data",
    does: "deletes",
    scope: "admin",
    refusesKeys: true,
    args: { userId: v.id("users") },
    result: v.null(),
  }),
  mutation("core.accounts.users.reactivate", {
    summary: "Reactivate a suspended account so the person can sign in again with a fresh session",
    does: "edits",
    scope: "admin",
    refusesKeys: true,
    args: { userId: v.id("users") },
    result: v.null(),
  }),
  mutation("core.accounts.users.remove", {
    summary:
      "Permanently delete an account after confirming its exact username, ending access at once and purging its private data in batches",
    does: "deletes",
    scope: "admin",
    refusesKeys: true,
    tool: "never",
    args: { userId: v.id("users"), confirmUsername: v.string() },
    result: v.object({ deletionId: v.id("accountDeletions"), userId: v.id("users") }),
  }),
  query("core.accounts.users.deletionStatus", {
    summary: "Show the cleanup progress of a permanently deleted account",
    scope: "admin",
    args: { deletionId: v.id("accountDeletions") },
    result: v.object({
      deletionId: v.id("accountDeletions"),
      userId: v.id("users"),
      stage: accountDeletionStage,
      cleaned: v.number(),
      startedAt: v.number(),
      updatedAt: v.number(),
      completedAt: v.union(v.number(), v.null()),
    }),
  }),

  query("core.accounts.photoStorage.get", {
    summary:
      "Show how much room someone's private photos take and their limit, in bytes; no limit is null, and nothing else about the photos is told",
    scope: "admin",
    args: { userId: v.id("users") },
    result: photoRoom,
  }),
  mutation("core.accounts.photoStorage.setLimit", {
    summary:
      "Limit how much room someone's private photos may take, in bytes (50 GB is 50000000000), or null for no limit but the disk; a limit below what they take deletes nothing and only refuses new uploads",
    does: "edits",
    scope: "admin",
    args: { userId: v.id("users"), bytes: v.union(v.number(), v.null()) },
    result: v.null(),
  }),

  query("core.accounts.directory.list", {
    summary:
      "List the other people on this server you can share with, by username: names and roles, no emails",
    scope: "signed-in",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(v.object({ userId: v.id("users"), name: v.string(), role })),
  }),

  mutation("core.permissions.groups.create", {
    summary: "Create a group of people to share with at once",
    does: "adds",
    scope: "admin",
    args: { name: v.string() },
    result: v.object({ groupId: v.id("groups") }),
  }),
  mutation("core.permissions.groups.rename", {
    summary: "Rename a group",
    does: "edits",
    scope: "admin",
    args: { groupId: v.id("groups"), name: v.string() },
    result: v.null(),
  }),
  mutation("core.permissions.groups.remove", {
    summary: "Delete a group, so what was shared with it no longer reaches its members",
    does: "deletes",
    scope: "admin",
    args: { groupId: v.id("groups") },
    result: v.null(),
  }),
  query("core.permissions.groups.list", {
    summary: "List the groups by name",
    scope: "admin",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(v.object({ groupId: v.id("groups"), name: v.string() })),
  }),
  query("core.permissions.groups.members", {
    summary: "List the people in a group",
    scope: "admin",
    args: { groupId: v.id("groups"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(v.object({ userId: v.id("users"), username: v.string() })),
  }),
  query("core.permissions.groups.memberOf", {
    summary: "List the groups someone is in, at most 16, so their page shows what reaches them",
    scope: "admin",
    args: { userId: v.id("users"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(v.object({ groupId: v.id("groups"), name: v.string() })),
  }),
  mutation("core.permissions.groups.addMember", {
    summary: "Add someone to a group; what is shared with it reaches them on their next call",
    does: "edits",
    scope: "admin",
    refusesKeys: true,
    args: { groupId: v.id("groups"), userId: v.id("users") },
    result: v.null(),
  }),
  mutation("core.permissions.groups.removeMember", {
    summary: "Take someone out of a group; what is shared with it stops reaching them at once",
    does: "edits",
    scope: "admin",
    args: { groupId: v.id("groups"), userId: v.id("users") },
    result: v.null(),
  }),

  mutation("core.libraries.create", {
    summary: "Create a library of movies, music, or photos from folders on the server and scan it",
    does: "adds",
    scope: "admin",
    refusesKeys: true,
    args: { name: v.string(), kind: contentDomain, folders: v.array(v.string()) },
    result: v.object({ libraryId: v.id("libraries"), scanJobId: v.id("jobs") }),
  }),
  query("core.libraries.list", {
    summary: "List the libraries shared with you, each with its latest scan",
    scope: "signed-in",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        ...libraryRow,
        /**
         * The latest scan, as `core.libraries.get` shows it to you. Optional, so an app reads the
         * list from a server that does not send it, and shows no scan in progress there.
         */
        scan: v.optional(libraryScan),
      }),
    ),
  }),
  query("core.libraries.get", {
    summary:
      "Show a library, how many items it holds, its latest scan, and to its managers its folders",
    scope: "signed-in",
    args: { libraryId: v.id("libraries") },
    result: v.object({
      ...libraryRow,
      items: v.union(v.number(), v.null()),
      folders: v.union(v.array(v.string()), v.null()),
      scan: libraryScan,
    }),
  }),
  mutation("core.libraries.rename", {
    summary: "Rename a library you manage",
    does: "edits",
    scope: "signed-in",
    args: { libraryId: v.id("libraries"), name: v.string() },
    result: v.null(),
  }),
  mutation("core.libraries.setFolders", {
    summary:
      "Change the folders of a library you manage; what a removed folder held leaves the library",
    does: "deletes",
    scope: "admin",
    refusesKeys: true,
    args: { libraryId: v.id("libraries"), folders: v.array(v.string()) },
    result: v.object({ scanJobId: v.union(v.id("jobs"), v.null()) }),
  }),
  mutation("core.libraries.scan", {
    summary:
      "Scan a library for new, changed, and missing files, or join the scan already queued; full reads every file again",
    does: "adds",
    scope: "signed-in",
    args: {
      libraryId: v.id("libraries"),
      /** `full` probes every file again, unchanged ones included; `incremental` when omitted. */
      mode: v.optional(v.union(v.literal("incremental"), v.literal("full"))),
    },
    result: v.object({ jobId: v.id("jobs"), created: v.boolean() }),
  }),
  mutation("core.libraries.cancelScan", {
    summary:
      "Stop a library's scan at the attempt you saw; a finished scan stays as it ended, and what a scan wrote stays",
    does: "edits",
    scope: "signed-in",
    args: {
      jobId: v.id("jobs"),
      /** The scan's `attempt` as `core.libraries.get` showed it; a later attempt answers movedOn. */
      attempt: v.number(),
    },
    result: canceled,
  }),
  query("core.jobs.list", {
    summary:
      "List the server's jobs of every kind, newest first, with their attempts; a library's scan, a song's lyrics lookup, and the reading of a library's photos show only where you see the library",
    scope: "admin",
    args: {
      /** Only the jobs in this status, such as `failed`; every status when omitted. */
      status: v.optional(jobStatus),
      paginationOpts: paginationOptsValidator,
    },
    result: paginationResultValidator(
      v.object({
        jobId: v.id("jobs"),
        kind: listedJobKind,
        status: jobStatus,
        /** The library whose files the job reads, and your level on it; null for a job of another kind. */
        library: v.union(
          v.object({ libraryId: v.id("libraries"), name: v.string(), level }),
          v.null(),
        ),
        /** Claims so far, the latest attempt's number; a scan's cancel names the attempt it saw. */
        attempts: v.number(),
        done: v.number(),
        total: v.union(v.number(), v.null()),
        /** What the job is doing now; null when it reported nothing. */
        message: v.union(v.string(), v.null()),
        /** Why it failed, or why its last attempt did; a scan's only to the library's managers. */
        error: v.union(v.string(), v.null()),
        /** True while a cancel waits for the running job's worker to stop. */
        canceling: v.boolean(),
        createdAt: v.number(),
        finishedAt: v.union(v.number(), v.null()),
      }),
    ),
  }),
  mutation("core.libraries.remove", {
    summary: "Delete a library you manage and everything it lists; the files on disk stay",
    does: "deletes",
    scope: "signed-in",
    refusesKeys: true,
    args: { libraryId: v.id("libraries") },
    result: v.null(),
  }),

  mutation("core.permissions.grants.set", {
    summary: "Share something you manage with a person, a group, or everyone, at exactly one level",
    does: "edits",
    scope: "signed-in",
    refusesKeys: true,
    args: { resource: resourceRef, principal: grantPrincipal, level },
    result: v.null(),
  }),
  mutation("core.permissions.grants.remove", {
    summary: "Stop sharing something you manage with someone, or leave what was shared with you",
    does: "edits",
    scope: "signed-in",
    args: { resource: resourceRef, principal: grantPrincipal },
    result: v.null(),
  }),
  query("core.permissions.grants.list", {
    summary: "List who something you manage is shared with, and at which level",
    scope: "signed-in",
    args: { resource: resourceRef, paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        principal: v.union(
          v.object({ kind: v.literal("user"), userId: v.id("users"), username: v.string() }),
          v.object({ kind: v.literal("group"), groupId: v.id("groups"), name: v.string() }),
          v.object({ kind: v.literal("household") }),
        ),
        level,
      }),
    ),
  }),

  query("core.restrictions.get", {
    summary: "Show a kid's limits on what they see, yours or as an admin someone else's",
    scope: "signed-in",
    args: { userId: v.id("users") },
    result: v.union(restrictions, v.null()),
  }),
  mutation("core.restrictions.set", {
    summary:
      "Limit what a member sees by movie rating, explicit music, and library, or lift the limits",
    does: "edits",
    scope: "admin",
    refusesKeys: true,
    args: { userId: v.id("users"), restrictions: v.union(restrictions, v.null()) },
    result: v.null(),
  }),

  action("core.devices.registry.enroll", {
    summary:
      "Register this app as a personal device, or find it again by its device code, and sign this session in on it",
    does: "deletes",
    scope: "account",
    refusesKeys: true,
    args: { name: v.string(), device: v.optional(v.string()) },
    result: v.object({ deviceId: v.id("devices"), device: v.string(), joinSequence: v.number() }),
  }),
  query("core.devices.registry.list", {
    summary: "List every registered device and whether it is shared, newest first",
    scope: "admin",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({ deviceId: v.id("devices"), name: v.string(), mode: deviceMode }),
    ),
  }),
  mutation("core.devices.registry.setMode", {
    summary:
      "Make a device shared, so its picker lists everyone who opted in, or personal again; either way everyone on it is signed out",
    does: "deletes",
    scope: "admin",
    refusesKeys: true,
    args: { deviceId: v.id("devices"), mode: deviceMode },
    result: v.null(),
  }),
  mutation("core.devices.registry.remove", {
    summary: "Forget a device and sign everyone on it out",
    does: "deletes",
    scope: "admin",
    refusesKeys: true,
    args: { deviceId: v.id("devices") },
    result: v.null(),
  }),
  query("core.devices.picker.show", {
    summary:
      "Show a device's picker: who is signed in on it, or on a shared device who opted in, which tiles are locked, and its approval",
    scope: "public",
    args: { device: v.string() },
    result: v.union(
      v.object({
        deviceId: v.id("devices"),
        name: v.string(),
        mode: v.literal("personal"),
        tiles: v.array(v.object({ userId: v.id("users"), username: v.string() })),
      }),
      v.object({
        deviceId: v.id("devices"),
        name: v.string(),
        mode: v.literal("shared"),
        holder: v.union(v.id("users"), v.null()),
        tiles: v.array(sharedTile),
        approval: v.union(
          v.object({
            approvalId: v.id("tileApprovals"),
            intent: approvalIntent,
            userId: v.id("users"),
            state: v.union(
              v.literal("pending"),
              v.literal("approved"),
              v.literal("denied"),
              v.literal("redeemed"),
            ),
            expiresAt: v.number(),
          }),
          v.null(),
        ),
      }),
    ),
  }),
  mutation("core.devices.tiles.setListed", {
    summary:
      "Put yourself on every shared device's picker or take yourself off; an admin decides it for a kid",
    does: "edits",
    scope: "account",
    refusesKeys: true,
    args: { userId: v.id("users"), listed: v.boolean() },
    result: v.null(),
  }),
  mutation("core.devices.tiles.setLock", {
    summary:
      "Require someone's tile on shared devices to open with a proof, or stop; the lock a listed kid causes stays",
    does: "edits",
    scope: "admin",
    refusesKeys: true,
    args: { userId: v.id("users"), locked: v.boolean() },
    result: v.null(),
  }),
  action("core.devices.unlockCodes.set", {
    summary:
      "Set or clear your short unlock code, which opens your tile on shared-device lock screens and never signs in",
    does: "edits",
    scope: "account",
    refusesKeys: true,
    args: { code: v.union(v.string(), v.null()) },
    result: v.null(),
  }),
  mutation("core.devices.unlockCodes.reset", {
    summary: "Turn someone's unlock code back on for one shared device after 5 wrong tries",
    does: "edits",
    scope: "admin",
    refusesKeys: true,
    args: { deviceId: v.id("devices"), userId: v.id("users") },
    result: v.null(),
  }),
  mutation("core.devices.approvals.request", {
    summary:
      "From a shared device, ask someone signed in elsewhere to open their locked tile, or an adult to let a kid leave",
    does: "deletes",
    scope: "public",
    args: {
      device: v.string(),
      ask: v.union(
        v.object({ intent: v.literal("open"), userId: v.id("users") }),
        v.object({ intent: v.literal("leave") }),
      ),
    },
    result: v.object({ approvalId: v.id("tileApprovals"), expiresAt: v.number() }),
  }),
  query("core.devices.approvals.pending", {
    summary: "List the shared-device approvals you can answer now",
    scope: "account",
    args: {},
    result: v.array(
      v.object({
        approvalId: v.id("tileApprovals"),
        intent: approvalIntent,
        deviceName: v.string(),
        userId: v.id("users"),
        username: v.string(),
        expiresAt: v.number(),
      }),
    ),
  }),
  mutation("core.devices.approvals.approve", {
    summary: "Approve opening your tile on a shared device, or as an adult let a kid leave theirs",
    does: "deletes",
    scope: "account",
    refusesKeys: true,
    args: { approvalId: v.id("tileApprovals") },
    result: v.null(),
  }),
  mutation("core.devices.approvals.deny", {
    summary: "Refuse a shared-device approval",
    does: "edits",
    scope: "account",
    refusesKeys: true,
    args: { approvalId: v.id("tileApprovals") },
    result: v.null(),
  }),
  action("core.devices.deviceGrants.issue", {
    summary:
      "Issue the grant this phone or tablet keeps for your other apps, or confirm the one it keeps, and show it; a grant it keeps for someone else is revoked, signing them out of its apps",
    does: "deletes",
    scope: "account",
    refusesKeys: true,
    args: { name: v.string(), grant: v.optional(v.string()) },
    result: v.object({ grantId: v.id("deviceGrants"), grant: v.string() }),
  }),
  query("core.devices.deviceGrants.list", {
    summary:
      "List your device grants, newest first, with whether each still signs apps in and the apps signed in with it",
    scope: "account",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        grantId: v.id("deviceGrants"),
        name: v.string(),
        issuedAt: v.number(),
        signsIn: v.boolean(),
        devices: v.array(v.object({ deviceId: v.id("devices"), name: v.string() })),
      }),
    ),
  }),
  mutation("core.devices.deviceGrants.revoke", {
    summary: "Revoke one of your device grants and sign out every app it signed in",
    does: "deletes",
    scope: "account",
    args: { grantId: v.id("deviceGrants") },
    result: v.null(),
  }),

  query("core.settings.get", {
    summary:
      "Show your settings: the ones that follow you to every device, and your own on this device",
    scope: "signed-in",
    args: {},
    result: settingsView,
  }),
  mutation("core.settings.set", {
    summary:
      "Change some of your settings; each follows you or stays on this device, as the settings table marks it",
    does: "edits",
    scope: "signed-in",
    args: settingFields("all", "optional"),
    result: settingsView,
  }),
  query("core.connect.targets.list", {
    summary:
      "List the online devices you can control with Connect, newest report first, with what each plays and where",
    scope: "signed-in",
    args: {},
    result: v.array(
      v.object({
        deviceId: v.id("devices"),
        name: v.string(),
        mode: deviceMode,
        output: connectOutput,
        playback: v.union(
          v.null(),
          v.object({
            domain: playableDomain,
            /** Null when you may not play it, such as a kid and an explicit song. */
            item: shownItem,
            ...anchoredTransport,
            pending: v.boolean(),
          }),
        ),
        reportedAt: v.number(),
      }),
    ),
  }),
  mutation("core.connect.targets.control", {
    summary:
      "Pause, play, or seek a device you can control; it follows within about a quarter second",
    does: "adds",
    scope: "signed-in",
    args: {
      deviceId: v.id("devices"),
      playing: v.optional(v.boolean()),
      positionMs: v.optional(v.number()),
    },
    result: v.object({ revision: v.number() }),
  }),
  mutation("core.connect.targets.load", {
    summary:
      "Play something on a device you can control, from a position, when you and the person on that device can both play it",
    does: "adds",
    scope: "signed-in",
    args: { deviceId: v.id("devices"), item: domainItem, positionMs: v.optional(v.number()) },
    result: v.object({ revision: v.number() }),
  }),
  mutation("core.connect.targets.move", {
    summary:
      "Move what plays on one device you can control to another at the same position; the first one stops",
    does: "adds",
    scope: "signed-in",
    args: { from: v.id("devices"), to: v.id("devices") },
    result: v.object({ revision: v.number() }),
  }),
  mutation("core.connect.player.report", {
    summary:
      "Report what this device plays, where it plays it, and the newest request it has applied",
    does: "adds",
    scope: "signed-in",
    args: {
      output: connectOutput,
      playback: v.union(reportedPlayback, v.null()),
      applied: v.number(),
    },
    result: v.object({ reportedAt: v.number() }),
  }),
  query("core.connect.player.requested", {
    summary: "Show the playback another device asked of this one that it has not applied yet",
    scope: "signed-in",
    args: {},
    result: v.union(v.null(), v.object({ revision: v.number(), ask: connectAsk })),
  }),

  mutation("core.downloads.add", {
    summary:
      "Keep an item on this device for offline play at its download quality, within the device's download limit",
    does: "adds",
    scope: "signed-in",
    args: { item: downloadItem },
    result: v.null(),
  }),
  query("core.downloads.list", {
    summary:
      "List what you keep on this device, newest first, and whether each item can still play here",
    scope: "signed-in",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(downloadEntry),
  }),
  mutation("core.downloads.fetch", {
    summary:
      "Get a 15-minute download ticket for the current version of an item you keep on this device",
    does: "adds",
    scope: "signed-in",
    args: { item: downloadItem },
    result: v.union(
      v.object({
        state: v.literal("available"),
        revision: v.string(),
        quality: downloadQuality,
        bytes: v.number(),
        resource: downloadResource,
        ticket: v.string(),
        expiresAt: v.number(),
      }),
      v.object({ state: v.literal("expired"), because: expiredBecause }),
      v.object({ state: v.literal("gone") }),
    ),
  }),
  mutation("core.downloads.remove", {
    summary: "Stop keeping an item on this device and free the space it takes",
    does: "deletes",
    scope: "signed-in",
    args: { item: downloadItem },
    result: v.null(),
  }),
  query("core.downloads.usage", {
    summary: "Show how much of this device's download limit everyone on it uses",
    scope: "signed-in",
    args: {},
    result: v.object({
      bytes: v.number(),
      items: v.number(),
      capBytes: v.number(),
      capItems: v.number(),
    }),
  }),
  mutation("core.downloads.setCap", {
    summary:
      "Set how many bytes of downloads a device may keep for everyone on it, or null for the default",
    does: "edits",
    scope: "admin",
    args: { deviceId: v.id("devices"), bytes: v.union(v.number(), v.null()) },
    result: v.null(),
  }),

  mutation("core.accounts.me.rename", {
    summary: "Change your username; everything you own stays yours",
    does: "edits",
    scope: "account",
    refusesKeys: true,
    args: { username: v.string() },
    result: v.null(),
  }),
  mutation("core.accounts.me.setDisplayName", {
    summary: "Set the name you go by in greetings and lists, or clear it to go by your username",
    does: "edits",
    scope: "account",
    refusesKeys: true,
    args: { displayName: v.union(v.string(), v.null()) },
    result: v.null(),
  }),
  action("core.accounts.me.changePassword", {
    summary: "Change your password and sign out your other password and device sessions",
    does: "deletes",
    scope: "account",
    refusesKeys: true,
    args: { currentPassword: v.string(), newPassword: v.string() },
    result: v.null(),
  }),
  action("core.together.create", {
    summary:
      "Start a group session on something you can play, leaving any session you are a guest in, and get its join link",
    does: "adds",
    scope: "signed-in",
    refusesKeys: true,
    args: {
      item: domainItem,
      join: v.optional(joinSetting),
      control: v.optional(v.boolean()),
      add: v.optional(v.boolean()),
    },
    result: v.object({ sessionId: v.id("togetherSessions"), link: v.string() }),
  }),
  mutation("core.together.join", {
    summary:
      "Join the group session a link opens, or wait for its host to let you in; leaves your other session in this domain",
    does: "adds",
    scope: "signed-in",
    args: { domain: playableDomain, link: v.string() },
    result: v.object({ state: v.union(v.literal("joined"), v.literal("pending")) }),
  }),
  query("core.together.get", {
    summary:
      "Show your group session in a domain: its clock, item, members, settings, link, and what you may do",
    scope: "signed-in",
    args: { domain: playableDomain },
    result: v.union(
      v.null(),
      v.object({
        state: v.literal("pending"),
        sessionId: v.id("togetherSessions"),
        host: v.string(),
        hostDisplayName: togetherDisplayName,
      }),
      v.object({
        state: v.literal("ended"),
        sessionId: v.id("togetherSessions"),
        reason: v.union(v.literal("host-left"), v.literal("abandoned")),
      }),
      v.object({
        state: v.literal("joined"),
        sessionId: v.id("togetherSessions"),
        host: v.string(),
        hostDisplayName: togetherDisplayName,
        role: togetherRole,
        link: v.string(),
        settings: v.object(togetherSettings),
        may: v.object({ control: v.boolean(), add: v.boolean(), manage: v.boolean() }),
        clock: togetherClock,
        item: shownItem,
        /**
         * The queue entry the playing item came from, or null for the item the session started on:
         * it tells two plays of one song apart, so a player that moved on to the queued entry by
         * itself knows the session moved there too.
         */
        entryId: v.union(v.id("togetherEntries"), v.null()),
        /**
         * The length of what plays, in milliseconds, when the core knows one, a music song's, even
         * when `item` is hidden from you, so a host's player moves the session on at its end
         * without playing it. Null otherwise.
         */
        lengthMs: v.union(v.number(), v.null()),
        members: v.array(
          v.object({
            userId: v.id("users"),
            username: v.string(),
            displayName: togetherDisplayName,
            role: togetherRole,
            present: v.boolean(),
            /** A guest a share link let in, named by what they typed, not someone in the household. */
            linkGuest: v.boolean(),
          }),
        ),
        /** Who waits to be let in; only the host sees them. */
        pending: v.union(
          v.array(
            v.object({
              userId: v.id("users"),
              username: v.string(),
              displayName: togetherDisplayName,
              present: v.boolean(),
            }),
          ),
          v.null(),
        ),
      }),
    ),
  }),
  mutation("core.together.heartbeat", {
    summary: "Keep yourself present in your group session in a domain and read the server clock",
    does: "adds",
    scope: "signed-in",
    args: { domain: playableDomain },
    result: v.object({ serverTime: v.number() }),
  }),
  mutation("core.together.control", {
    summary:
      "Play, pause, seek, change the speed of, or skip to the next item in your group session",
    does: "adds",
    scope: "signed-in",
    args: { domain: playableDomain, op: controlOp, sessionId: togetherSessionFence },
    result: togetherClock,
  }),
  mutation("core.together.ended", {
    summary:
      "Tell your group session that what it plays finished on your player, as its host: once its clock agrees, it moves on to what is queued then, or pauses back at the start with nothing queued",
    does: "adds",
    scope: "signed-in",
    args: {
      domain: playableDomain,
      /** The session the host's player played; it fails `conflict` once they left it. */
      sessionId: v.id("togetherSessions"),
      /**
       * The queue entry that finished, or null for the item the session started on, as `get`
       * answers it: it fails `conflict` once the session plays another.
       */
      entryId: v.union(v.id("togetherEntries"), v.null()),
      /** The clock the host's player played it under: it fails `conflict` once the clock moved. */
      revision: v.number(),
    },
    result: togetherClock,
  }),
  mutation("core.together.playNow", {
    summary:
      "Play something you can play now in the group session --session-id names, from its start, playing, for everyone",
    does: "adds",
    scope: "signed-in",
    args: {
      item: domainItem,
      /** The session the call was made for, required: it fails `conflict` once you left it. */
      sessionId: v.id("togetherSessions"),
    },
    result: togetherClock,
  }),
  query("core.together.queue", {
    summary: "List what plays next in your group session in a domain",
    scope: "signed-in",
    args: { domain: playableDomain, paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        entryId: v.id("togetherEntries"),
        item: shownItem,
        /**
         * The song's details when the entry is a music song you may play, as `music.tracks.get`
         * answers them; null for anything else, and for an entry you may not play.
         */
        track: v.union(musicTrack, v.null()),
        addedBy: v.union(v.string(), v.null()),
        addedByDisplayName: togetherDisplayName,
        removable: v.boolean(),
      }),
    ),
  }),
  mutation("core.together.add", {
    summary: "Queue something you can play in your group session, next or at the end",
    does: "adds",
    scope: "signed-in",
    args: {
      item: domainItem,
      at: v.optional(v.union(v.literal("next"), v.literal("end"))),
      /**
       * The clock the caller saw, for an item that follows the one playing, such as the next
       * episode: the add then applies only while the session's clock is still at it, and it
       * takes out any copy of `item` already queued, so two screens queue it once.
       */
      revision: v.optional(v.number()),
      sessionId: togetherSessionFence,
    },
    result: v.object({ entryId: v.id("togetherEntries") }),
  }),
  mutation("core.together.addItems", {
    summary:
      "Queue items at the end of the group session --session-id names, in order (500 at most), as many as one call decides and leaving out any you can't play; send the items after the first taken ones again",
    does: "adds",
    scope: "signed-in",
    args: {
      domain: playableDomain,
      /** The session the call was made for, required: it fails `conflict` once you left it. */
      sessionId: v.id("togetherSessions"),
      items: v.array(domainItem),
    },
    result: v.object({ taken: v.number() }),
  }),
  mutation("core.together.remove", {
    summary:
      "Take an entry out of your group session's queue: any as its host, your own as a guest",
    does: "adds",
    scope: "signed-in",
    args: { domain: playableDomain, entryId: v.id("togetherEntries") },
    result: v.null(),
  }),
  mutation("core.together.reorder", {
    summary:
      "Move an entry of your group session's queue to just after another (--after-entry-id), or to the front when none is given: any as its host, your own as a guest who may add",
    does: "adds",
    scope: "signed-in",
    args: {
      domain: playableDomain,
      entryId: v.id("togetherEntries"),
      afterEntryId: v.optional(v.id("togetherEntries")),
    },
    result: v.null(),
  }),
  mutation("core.together.admit", {
    summary: "Let someone waiting to join your group session in, as its host",
    does: "adds",
    scope: "signed-in",
    args: { domain: playableDomain, userId: v.id("users") },
    result: v.null(),
  }),
  action("core.together.block", {
    summary:
      "Remove someone from your group session or turn their request away, as its host; its join link no longer lets them in",
    does: "edits",
    scope: "signed-in",
    args: { domain: playableDomain, userId: v.id("users") },
    result: v.null(),
  }),
  mutation("core.together.configure", {
    summary:
      "Set who may join your group session and whether its guests may control playback and add items",
    does: "edits",
    scope: "signed-in",
    args: { domain: playableDomain, ...togetherSettings },
    result: v.null(),
  }),
  mutation("core.together.leave", {
    summary: "Leave your group session in a domain; when you host it, it ends for everyone",
    does: "deletes",
    scope: "signed-in",
    args: { domain: playableDomain },
    result: v.null(),
  }),
  query("core.guests.status", {
    summary:
      "Show whether guest links are on, the install's guest address they use, and whether you may make them",
    scope: "account",
    args: {},
    result: v.object({
      enabled: v.boolean(),
      address: v.union(v.string(), v.null()),
      mayShare: v.boolean(),
    }),
  }),
  mutation("core.guests.configure", {
    summary:
      "Turn guest links on or off; they need the install's guest address, and turning them off ends every link made so far",
    does: "deletes",
    scope: "admin",
    refusesKeys: true,
    args: { enabled: v.boolean() },
    result: v.null(),
  }),
  mutation("core.guests.allow", {
    summary:
      "Let a member make guest links, or stop them; stopping signs them out and ends the links they made",
    does: "deletes",
    scope: "admin",
    refusesKeys: true,
    args: { userId: v.id("users"), allowed: v.boolean() },
    result: v.null(),
  }),
  query("core.guests.current", {
    summary: "Show a guest what their share link names, who shared it, and when it stops working",
    scope: "signed-in",
    args: {},
    result: v.union(
      v.null(),
      v.object({
        name: v.string(),
        sharedBy: v.string(),
        target: shareTarget,
        expiresAt: v.number(),
      }),
    ),
  }),
  action("core.guests.links.create", {
    summary:
      "Make a guest link to something you can play or to the group session you host, shown only this once",
    does: "adds",
    scope: "account",
    refusesKeys: true,
    args: { target: shareTarget, expiresInDays: v.optional(v.number()) },
    result: v.object({ linkId: v.id("shareLinks"), url: v.string(), expiresAt: v.number() }),
  }),
  query("core.guests.links.list", {
    summary: "List the guest links you made, or as an admin everyone's, newest first",
    scope: "account",
    args: {
      whose: v.union(v.literal("mine"), v.literal("everyone")),
      target: v.optional(v.object({ kind: v.literal("item"), item: domainItem })),
      paginationOpts: paginationOptsValidator,
    },
    result: paginationResultValidator(
      v.object({
        linkId: v.id("shareLinks"),
        madeBy: v.string(),
        kind: v.union(v.literal("item"), v.literal("session")),
        domain: playableDomain,
        /** What it names; only its maker sees this, so an admin never sees someone's content. */
        target: v.union(shareTarget, v.null()),
        state: linkState,
        madeAt: v.number(),
        expiresAt: v.number(),
      }),
    ),
  }),
  query("core.guests.links.activity", {
    summary: "List who opened a guest link and when, as its maker or an admin",
    scope: "account",
    args: { linkId: v.id("shareLinks"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({ guestId: v.id("users"), name: v.string(), openedAt: v.number() }),
    ),
  }),
  mutation("core.guests.links.revoke", {
    summary:
      "Revoke a guest link, yours or as an admin anyone's; its guests are signed out at once",
    does: "deletes",
    scope: "account",
    args: { linkId: v.id("shareLinks") },
    result: v.null(),
  }),
] as const satisfies ReadonlyArray<Command>;
