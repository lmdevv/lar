import { describe, expect, it } from "vitest";

import { noticeOf } from "./release-notice";

const found = (install: "docker" | "nixos" | "other", available: string | null = "0.12.0") => ({
  enabled: true,
  server: { allowed: true, install, available, checkedAt: 1 },
});

describe("noticeOf", () => {
  it("names the newer release, its notes, and the command for the install", () => {
    expect(noticeOf(found("docker"))).toEqual({
      release: "0.12.0",
      notesUrl: "https://github.com/lmdevv/lar/releases/tag/v0.12.0",
      command: "docker compose pull && docker compose up -d",
    });
    expect(noticeOf(found("nixos"))?.command).toBe(
      "nix flake update lar && sudo nixos-rebuild switch",
    );
    expect(noticeOf(found("other"))?.command).toBeNull();
  });

  it("shows nothing when the server found nothing newer or never checked", () => {
    expect(noticeOf(found("docker", null))).toBeNull();
    expect(noticeOf({ enabled: true, server: null })).toBeNull();
  });
});
