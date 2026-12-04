import { v } from "convex/values";
import { describe, expect, it } from "vitest";

import { check, refusalMessage } from "../src/check.ts";
import type { Declaration } from "../src/check.ts";
import { cliPath, isPaginated, secretsOf } from "../src/cli.ts";
import { commands } from "../src/index.ts";

const checked = check(commands);

const placed = checked.ok ? checked.commands : [];

const declared = (name: string, scope: string): Declaration => ({
  name,
  kind: "mutation",
  scope,
  summary: "Do something",
  args: {},
  result: v.null(),
});

const refusalsOf = (declarations: ReadonlyArray<Declaration>): ReadonlyArray<string> => {
  const result = check(declarations);

  return result.ok ? [] : result.refusals.map(refusalMessage);
};

describe("CLI placement", () => {
  it("puts admin-scoped core commands under admin, the rest under auth, and movies and music under their own", () => {
    expect(
      Object.fromEntries(placed.map((command) => [command.name, cliPath(command).join(" ")])),
    ).toEqual({
      "core.accounts.directory.list": "auth directory list",
      "core.accounts.invites.create": "admin invites create",
      "core.accounts.invites.createSignIn": "auth invites create-sign-in",
      "core.accounts.invites.list": "admin invites list",
      "core.accounts.invites.lookup": "auth invites lookup",
      "core.accounts.invites.revoke": "admin invites revoke",
      "core.accounts.me.changePassword": "auth me change-password",
      "core.accounts.me.rename": "auth me rename",
      "core.accounts.me.setDisplayName": "auth me set-display-name",
      "core.accounts.resetLinks.create": "admin reset-links create",
      "core.accounts.resetLinks.lookup": "auth reset-links lookup",
      "core.accounts.users.create": "admin users create",
      "core.accounts.users.handOverOwnership": "admin users hand-over-ownership",
      "core.accounts.users.list": "admin users list",
      "core.accounts.users.setRole": "admin users set-role",
      "core.auth.apiKeys.create": "auth api-keys create",
      "core.auth.apiKeys.endAll": "auth api-keys end-all",
      "core.auth.apiKeys.list": "auth api-keys list",
      "core.auth.apiKeys.revoke": "auth api-keys revoke",
      "core.auth.deviceCodes.approve": "auth device-codes approve",
      "core.auth.deviceCodes.deny": "auth device-codes deny",
      "core.auth.deviceCodes.lookup": "auth device-codes lookup",
      "core.auth.deviceCodes.start": "auth device-codes start",
      "core.auth.sessions.current": "auth sessions current",
      "core.auth.sessions.list": "auth sessions list",
      "core.auth.sessions.end": "auth sessions end",
      "core.auth.sessions.revoke": "auth sessions revoke",
      "core.auth.sessions.endAll": "auth sessions end-all",
      "core.connect.player.report": "auth player report",
      "core.connect.player.requested": "auth player requested",
      "core.connect.targets.control": "auth targets control",
      "core.connect.targets.list": "auth targets list",
      "core.connect.targets.load": "auth targets load",
      "core.connect.targets.move": "auth targets move",
      "core.devices.approvals.approve": "auth approvals approve",
      "core.devices.approvals.deny": "auth approvals deny",
      "core.devices.approvals.pending": "auth approvals pending",
      "core.devices.approvals.request": "auth approvals request",
      "core.devices.deviceGrants.issue": "auth device-grants issue",
      "core.devices.deviceGrants.list": "auth device-grants list",
      "core.devices.deviceGrants.revoke": "auth device-grants revoke",
      "core.devices.picker.show": "auth picker show",
      "core.devices.registry.enroll": "auth registry enroll",
      "core.devices.registry.list": "admin registry list",
      "core.devices.registry.remove": "admin registry remove",
      "core.devices.registry.setMode": "admin registry set-mode",
      "core.devices.tiles.setListed": "auth tiles set-listed",
      "core.devices.tiles.setLock": "admin tiles set-lock",
      "core.devices.unlockCodes.reset": "admin unlock-codes reset",
      "core.devices.unlockCodes.set": "auth unlock-codes set",
      "core.downloads.add": "auth downloads add",
      "core.downloads.fetch": "auth downloads fetch",
      "core.downloads.list": "auth downloads list",
      "core.downloads.remove": "auth downloads remove",
      "core.downloads.setCap": "admin downloads set-cap",
      "core.downloads.usage": "auth downloads usage",
      "core.guests.allow": "admin guests allow",
      "core.guests.configure": "admin guests configure",
      "core.guests.current": "auth guests current",
      "core.guests.links.activity": "auth links activity",
      "core.guests.links.create": "auth links create",
      "core.guests.links.list": "auth links list",
      "core.guests.links.revoke": "auth links revoke",
      "core.guests.status": "auth guests status",
      "core.jobs.list": "admin jobs list",
      "core.libraries.cancelScan": "auth libraries cancel-scan",
      "core.libraries.create": "admin libraries create",
      "core.libraries.get": "auth libraries get",
      "core.libraries.list": "auth libraries list",
      "core.libraries.remove": "auth libraries remove",
      "core.libraries.rename": "auth libraries rename",
      "core.libraries.scan": "auth libraries scan",
      "core.libraries.setFolders": "admin libraries set-folders",
      "core.permissions.grants.list": "auth grants list",
      "core.permissions.grants.remove": "auth grants remove",
      "core.permissions.grants.set": "auth grants set",
      "core.permissions.groups.addMember": "admin groups add-member",
      "core.permissions.groups.create": "admin groups create",
      "core.permissions.groups.list": "admin groups list",
      "core.permissions.groups.memberOf": "admin groups member-of",
      "core.permissions.groups.members": "admin groups members",
      "core.permissions.groups.remove": "admin groups remove",
      "core.permissions.groups.removeMember": "admin groups remove-member",
      "core.permissions.groups.rename": "admin groups rename",
      "core.restrictions.get": "auth restrictions get",
      "core.restrictions.set": "admin restrictions set",
      "core.server.backups.active": "admin backups active",
      "core.server.backups.list": "admin backups list",
      "core.server.backups.run": "admin backups run",
      "core.server.info": "auth server info",
      "core.server.status": "admin server status",
      "core.server.updates.configure": "admin updates configure",
      "core.server.updates.status": "admin updates status",
      "core.settings.get": "auth settings get",
      "core.settings.set": "auth settings set",
      "core.together.add": "auth together add",
      "core.together.addItems": "auth together add-items",
      "core.together.admit": "auth together admit",
      "core.together.block": "auth together block",
      "core.together.configure": "auth together configure",
      "core.together.control": "auth together control",
      "core.together.create": "auth together create",
      "core.together.ended": "auth together ended",
      "core.together.get": "auth together get",
      "core.together.heartbeat": "auth together heartbeat",
      "core.together.join": "auth together join",
      "core.together.leave": "auth together leave",
      "core.together.playNow": "auth together play-now",
      "core.together.queue": "auth together queue",
      "core.together.remove": "auth together remove",
      "core.together.reorder": "auth together reorder",
      "movies.collections.get": "movies collections get",
      "movies.collections.list": "movies collections list",
      "movies.collections.ofTitle": "movies collections of-title",
      "movies.history.continueWatching": "movies history continue-watching",
      "movies.files.list": "movies files list",
      "movies.files.summary": "movies files summary",
      "movies.history.list": "movies history list",
      "movies.history.markUnwatched": "movies history mark-unwatched",
      "movies.history.markWatched": "movies history mark-watched",
      "movies.imports.cancel": "movies imports cancel",
      "movies.imports.get": "movies imports get",
      "movies.imports.list": "movies imports list",
      "movies.metadata.edit": "movies metadata edit",
      "movies.metadata.match": "movies metadata match",
      "movies.metadata.refresh": "movies metadata refresh",
      "movies.myList.add": "movies my-list add",
      "movies.myList.list": "movies my-list list",
      "movies.myList.remove": "movies my-list remove",
      "movies.people.get": "movies people get",
      "movies.people.requestDetails": "movies people request-details",
      "movies.people.search": "movies people search",
      "movies.play.report": "movies play report",
      "movies.play.reportOffline": "movies play report-offline",
      "movies.play.start": "movies play start",
      "movies.playback.get": "movies playback get",
      "movies.playback.seasons": "movies playback seasons",
      "movies.playback.episodes": "movies playback episodes",
      "movies.titles.episode": "movies titles episode",
      "movies.titles.episodes": "movies titles episodes",
      "movies.titles.genres": "movies titles genres",
      "movies.titles.get": "movies titles get",
      "movies.titles.home": "movies titles home",
      "movies.titles.list": "movies titles list",
      "movies.titles.nextEpisode": "movies titles next-episode",
      "movies.titles.search": "movies titles search",
      "movies.titles.similar": "movies titles similar",
      "movies.titles.versions": "movies titles versions",
      "music.albums.get": "music albums get",
      "music.albums.list": "music albums list",
      "music.albums.tracks": "music albums tracks",
      "music.artists.albums": "music artists albums",
      "music.artists.get": "music artists get",
      "music.artists.list": "music artists list",
      "music.artists.tracks": "music artists tracks",
      "music.credits.list": "music credits list",
      "music.credits.overrides": "music credits overrides",
      "music.credits.removeOverride": "music credits remove-override",
      "music.credits.setOverride": "music credits set-override",
      "music.history.list": "music history list",
      "music.library.home": "music library home",
      "music.library.search": "music library search",
      "music.likes.list": "music likes list",
      "music.likes.set": "music likes set",
      "music.lyrics.backfill": "music lyrics backfill",
      "music.lyrics.configure": "music lyrics configure",
      "music.lyrics.get": "music lyrics get",
      "music.lyrics.status": "music lyrics status",
      "music.play.report": "music play report",
      "music.play.reportOffline": "music play report-offline",
      "music.play.start": "music play start",
      "music.playback.get": "music playback get",
      "music.playback.tracks": "music playback tracks",
      "music.playlists.addTracks": "music playlists add-tracks",
      "music.playlists.create": "music playlists create",
      "music.playlists.get": "music playlists get",
      "music.playlists.items": "music playlists items",
      "music.playlists.list": "music playlists list",
      "music.playlists.moveItem": "music playlists move-item",
      "music.playlists.remove": "music playlists remove",
      "music.playlists.removeItem": "music playlists remove-item",
      "music.playlists.share": "music playlists share",
      "music.playlists.shared": "music playlists shared",
      "music.playlists.sharing": "music playlists sharing",
      "music.playlists.unshare": "music playlists unshare",
      "music.playlists.update": "music playlists update",
      "music.playlists.visibility": "music playlists visibility",
      "music.queue.add": "music queue add",
      "music.queue.autoplay": "music queue autoplay",
      "music.queue.clear": "music queue clear",
      "music.queue.get": "music queue get",
      "music.queue.jump": "music queue jump",
      "music.queue.list": "music queue list",
      "music.queue.move": "music queue move",
      "music.queue.play": "music queue play",
      "music.queue.remove": "music queue remove",
      "music.queue.repeat": "music queue repeat",
      "music.queue.shuffle": "music queue shuffle",
      "music.tracks.get": "music tracks get",
      "music.tracks.list": "music tracks list",
    });
  });

  it("puts a content domain's commands under its own group", () => {
    expect(cliPath({ name: "movies.titles.list", domain: "movies", scope: "movies:read" })).toEqual(
      ["movies", "titles", "list"],
    );
  });

  it("refuses two commands on one CLI path", () => {
    expect(
      refusalsOf([
        declared("core.accounts.users.remove", "admin"),
        declared("core.people.users.remove", "admin"),
      ]),
    ).toEqual([
      "core.accounts.users.remove: refused, its CLI path `lar admin users remove` is also core.people.users.remove's (rename a module or function)",
      "core.people.users.remove: refused, its CLI path `lar admin users remove` is also core.accounts.users.remove's (rename a module or function)",
    ]);
  });

  it("keeps every credential argument off the command line", () => {
    expect(
      Object.fromEntries(
        placed.flatMap((command) => {
          const fields = secretsOf(command.args).map((secret) => secret.field);

          return fields.length === 0 ? [] : [[command.name, fields]];
        }),
      ),
    ).toEqual({
      "core.accounts.invites.lookup": ["code"],
      "core.accounts.me.changePassword": ["currentPassword", "newPassword"],
      "core.accounts.resetLinks.lookup": ["code"],
      "core.accounts.users.create": ["password"],
      "core.auth.sessions.revoke": ["refreshToken"],
      "core.devices.approvals.request": ["device"],
      "core.devices.deviceGrants.issue": ["grant"],
      "core.devices.picker.show": ["device"],
      "core.devices.registry.enroll": ["device"],
      "core.devices.unlockCodes.set": ["code"],
      "core.together.join": ["link"],
    });
  });

  it("lets stdin give only a command's one required secret", () => {
    expect(
      Object.fromEntries(
        placed.flatMap((command) => {
          const piped = secretsOf(command.args).filter((secret) => secret.stdin === true);

          return piped.length === 0 ? [] : [[command.name, piped.map((secret) => secret.field)]];
        }),
      ),
    ).toEqual({
      "core.accounts.invites.lookup": ["code"],
      "core.accounts.resetLinks.lookup": ["code"],
      "core.accounts.users.create": ["password"],
      "core.auth.sessions.revoke": ["refreshToken"],
      "core.devices.approvals.request": ["device"],
      "core.devices.picker.show": ["device"],
      "core.devices.unlockCodes.set": ["code"],
      "core.together.join": ["link"],
    });
  });

  it("keeps password arguments off the command line and pages lists", () => {
    const named = (name: string) => placed.find((command) => command.name === name)?.args ?? [];

    expect(secretsOf(named("core.accounts.users.create"))).toEqual([
      { field: "password", variable: "LAR_ARG_PASSWORD", stdin: true },
    ]);
    expect(secretsOf(named("core.accounts.me.changePassword"))).toEqual([
      { field: "currentPassword", variable: "LAR_ARG_CURRENT_PASSWORD" },
      { field: "newPassword", variable: "LAR_ARG_NEW_PASSWORD" },
    ]);
    expect(
      placed.filter((command) => isPaginated(command.args)).map((command) => command.name),
    ).toEqual([
      "core.accounts.directory.list",
      "core.accounts.invites.list",
      "core.accounts.users.list",
      "core.auth.apiKeys.list",
      "core.auth.sessions.list",
      "core.devices.deviceGrants.list",
      "core.devices.registry.list",
      "core.downloads.list",
      "core.guests.links.activity",
      "core.guests.links.list",
      "core.jobs.list",
      "core.libraries.list",
      "core.permissions.grants.list",
      "core.permissions.groups.list",
      "core.permissions.groups.memberOf",
      "core.permissions.groups.members",
      "core.server.backups.list",
      "core.together.queue",
      "movies.collections.list",
      "movies.files.list",
      "movies.history.list",
      "movies.imports.list",
      "movies.myList.list",
      "movies.playback.episodes",
      "movies.playback.seasons",
      "movies.titles.episodes",
      "movies.titles.list",
      "music.albums.list",
      "music.albums.tracks",
      "music.artists.albums",
      "music.artists.list",
      "music.artists.tracks",
      "music.credits.list",
      "music.credits.overrides",
      "music.history.list",
      "music.likes.list",
      "music.playback.tracks",
      "music.playlists.items",
      "music.playlists.list",
      "music.playlists.shared",
      "music.queue.list",
      "music.tracks.list",
    ]);
  });
});
