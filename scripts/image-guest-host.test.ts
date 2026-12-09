import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

/** The image's Caddy start, which sets the guest door's host for the Caddyfile (ADR 0007). */
const script = fileURLToPath(
  new URL("../deploy/image/rootfs/etc/s6-overlay/s6-rc.d/caddy/run", import.meta.url),
);

const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const executable = (path: string, body: string): void => {
  writeFileSync(path, `#!/bin/sh\n${body}`);
  chmodSync(path, 0o755);
};

/**
 * The `LAR_GUEST_HOST` the start hands Caddy for these addresses. It runs under `sh`, as
 * `with-contenv` would run it, with stand-ins for `install`, which does nothing, and
 * `s6-setuidgid`, which prints the host instead of starting Caddy; `node` is this host's.
 */
const guestHostFor = (addresses: { readonly guest?: string; readonly household: string }) => {
  const bin = mkdtempSync(join(tmpdir(), "image-guest-host-test-"));
  folders.push(bin);
  executable(join(bin, "install"), "exit 0\n");
  executable(join(bin, "s6-setuidgid"), 'printf "%s" "${LAR_GUEST_HOST-unset}"\n');

  const base = { PATH: `${bin}:${process.env["PATH"] ?? ""}`, LAR_BASE_URL: addresses.household };
  const env = addresses.guest === undefined ? base : { ...base, LAR_GUEST_URL: addresses.guest };
  const result = spawnSync("sh", [script], { encoding: "utf8", env });

  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);

  return result.stdout;
};

describe("the image's Caddy start", { timeout: 30_000 }, () => {
  it("names the guest host lowercase and without DNS's root dot, as the media service reads it", () => {
    expect(
      guestHostFor({ guest: "https://Guests.Tailnet.TS.net./", household: "http://nas:8080" }),
    ).toBe("guests.tailnet.ts.net");
    expect(
      guestHostFor({ guest: "http://localhost:8080", household: "http://127.0.0.1:8080" }),
    ).toBe("localhost");
  });

  it("names no guest host on the household's host, however it is written, or with no guest address", () => {
    expect(guestHostFor({ guest: "https://NAS.:8443", household: "http://nas:8080" })).toBe("");
    expect(guestHostFor({ household: "http://nas:8080" })).toBe("unset");
  });
});
