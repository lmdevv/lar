import { v } from "convex/values";
import { describe, expect, it } from "vitest";

import { check, refusalMessage } from "../src/check.ts";
import type { Declaration } from "../src/check.ts";
import { cliPath, secretsOf } from "../src/cli.ts";
import { commands } from "../src/index.ts";

const checked = check(commands);

const placed = checked.ok ? checked.commands : [];

const declared = (name: string, scope: string): Declaration => ({
  name,
  kind: "mutation",
  does: "deletes",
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
      "music.artists.configureArtwork": ["audioDbApiKey", "fanartApiKey"],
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
});
