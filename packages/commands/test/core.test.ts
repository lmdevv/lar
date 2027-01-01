import { describe, expect, it } from "vitest";

import { commands } from "../src/index.ts";

describe("the core's commands", () => {
  it("let a caller with no session reach only these, so there is no open sign-up", () => {
    // Revoking proves itself with the session's own refresh token, so it needs no session. The
    // server's clock tells nothing about anyone.
    expect(
      commands.filter((command) => command.scope === "public").map((command) => command.name),
    ).toEqual([
      "core.server.info",
      "core.server.time",
      "core.auth.sessions.revoke",
      "core.auth.deviceCodes.start",
      "core.accounts.invites.lookup",
      "core.accounts.resetLinks.lookup",
      "core.devices.picker.show",
      "core.devices.approvals.request",
    ]);
  });

  it("say of only these that a page may close without asking while one waits", () => {
    expect(commands.filter((command) => command.background).map((command) => command.name)).toEqual(
      [
        "core.auth.sessions.revoke",
        "core.auth.deviceCodes.start",
        "core.devices.registry.enroll",
        "core.devices.deviceGrants.issue",
        "core.connect.player.report",
        "core.downloads.fetch",
        "core.together.heartbeat",
        "core.together.control",
        "core.together.ended",
        "movies.people.requestDetails",
        "movies.play.start",
        "movies.play.report",
        "movies.play.reportOffline",
        "music.artists.requestArtwork",
        "music.radio.test",
        "music.radio.play",
        "music.sleep.finish",
        "music.queue.jump",
        "music.play.start",
        "music.play.report",
        "music.play.reportOffline",
        "music.play.end",
      ],
    );
  });
});
