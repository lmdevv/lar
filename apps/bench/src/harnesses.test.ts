import { spawn } from "node:child_process";
import { once } from "node:events";

import { describe, expect, it } from "vitest";

import { signalGroup } from "./harnesses.ts";

describe("signalGroup", () => {
  it("stops every process of a group", async () => {
    const child = spawn("/bin/sh", ["-c", "sleep 60 & wait"], { detached: true, stdio: "ignore" });
    const closed = once(child, "close");

    signalGroup(child.pid ?? Number.NaN, "SIGKILL");

    expect(await closed).toEqual([null, "SIGKILL"]);
  });

  it("leaves a group that has already ended alone", async () => {
    const child = spawn("/bin/sh", ["-c", "exit 0"], { detached: true, stdio: "ignore" });

    await once(child, "close");

    expect(() => {
      signalGroup(child.pid ?? Number.NaN, "SIGKILL");
    }).not.toThrow();
  });
});
