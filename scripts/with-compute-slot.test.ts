import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("with-compute-slot.sh", import.meta.url));

const tempDirs: Array<string> = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "lar-compute-slot-test-"));
  tempDirs.push(dir);

  return dir;
};

const waitForFile = (path: string, timeoutMs = 5_000): Promise<void> =>
  new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;

    const poll = (): void => {
      if (existsSync(path)) {
        resolve();

        return;
      }

      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for ${path}`));

        return;
      }

      setTimeout(poll, 25);
    };

    poll();
  });

const waitForExit = (
  child: ReturnType<typeof spawn>,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> =>
  new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("with-compute-slot.sh", { timeout: 20_000 }, () => {
  it("runs a command and propagates its exit code", () => {
    const slotDir = makeTempDir();

    const ok = spawnSync(
      script,
      ["--slot-dir", slotDir, "--slots", "2", "--min-free-mb", "0", "--", "sh", "-c", "echo ok"],
      { encoding: "utf8" },
    );

    expect(ok.status).toBe(0);
    expect(ok.stdout.trim()).toBe("ok");

    const fail = spawnSync(
      script,
      ["--slot-dir", slotDir, "--slots", "2", "--min-free-mb", "0", "--", "sh", "-c", "exit 17"],
      { encoding: "utf8" },
    );

    expect(fail.status).toBe(17);
  });

  it("caps concurrency at --slots and releases slots after holders exit", async () => {
    const slotDir = makeTempDir();
    const readyA = join(slotDir, "ready-a");
    const readyB = join(slotDir, "ready-b");
    const release = join(slotDir, "release");

    const hold = (readyPath: string) =>
      spawn(script, [
        "--slot-dir",
        slotDir,
        "--slots",
        "2",
        "--min-free-mb",
        "0",
        "--",
        "sh",
        "-c",
        `touch "$1"; while [ ! -f "$2" ]; do sleep 0.05; done`,
        "_",
        readyPath,
        release,
      ]);

    const holderA = hold(readyA);
    const holderB = hold(readyB);

    try {
      await Promise.all([waitForFile(readyA), waitForFile(readyB)]);

      // A third caller sees both slots busy and fails immediately with EX_TEMPFAIL (75).
      const busy = spawnSync(
        script,
        [
          "--slot-dir",
          slotDir,
          "--slots",
          "2",
          "--min-free-mb",
          "0",
          "--no-wait",
          "--",
          "echo",
          "should-not-run",
        ],
        { encoding: "utf8" },
      );

      expect(busy.status).toBe(75);
      expect(busy.stdout).toBe("");
      expect(busy.stderr).toContain("compute slots");

      // A waiting caller acquires the slot once holders release it.
      const waiter = spawn(script, [
        "--slot-dir",
        slotDir,
        "--slots",
        "2",
        "--min-free-mb",
        "0",
        "--timeout",
        "5",
        "--",
        "sh",
        "-c",
        `printf done > "$1"`,
        "_",
        join(slotDir, "waiter-ran"),
      ]);

      spawnSync("touch", [release]);

      const [exitA, exitB, exitWaiter] = await Promise.all([
        waitForExit(holderA),
        waitForExit(holderB),
        waitForExit(waiter),
      ]);

      expect(exitA.code).toBe(0);
      expect(exitB.code).toBe(0);
      expect(exitWaiter.code).toBe(0);
      expect(readFileSync(join(slotDir, "waiter-ran"), "utf8")).toBe("done");
    } finally {
      holderA.kill("SIGKILL");
      holderB.kill("SIGKILL");
    }
  });

  it("rejects with exit 75 when MemAvailable is below --min-free-mb without holding a slot", () => {
    if (!existsSync("/proc/meminfo")) {
      return;
    }

    const slotDir = makeTempDir();

    const rejected = spawnSync(
      script,
      [
        "--slot-dir",
        slotDir,
        "--slots",
        "1",
        "--min-free-mb",
        "999999999",
        "--no-wait",
        "--",
        "echo",
        "should-not-run",
      ],
      { encoding: "utf8" },
    );

    expect(rejected.status).toBe(75);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).toContain("MemAvailable");

    // No slot lock was left behind or held during the failed check.
    const next = spawnSync(
      script,
      [
        "--slot-dir",
        slotDir,
        "--slots",
        "1",
        "--min-free-mb",
        "0",
        "--no-wait",
        "--",
        "echo",
        "free",
      ],
      { encoding: "utf8" },
    );

    expect(next.status).toBe(0);
    expect(next.stdout.trim()).toBe("free");
  });

  it("forwards SIGTERM to the child and holds the slot until the child exits", async () => {
    const slotDir = makeTempDir();
    const readyPath = join(slotDir, "ready");
    const gotTermPath = join(slotDir, "got-term");
    const cleanedPath = join(slotDir, "cleaned-up");

    const wrapper = spawn(script, [
      "--slot-dir",
      slotDir,
      "--slots",
      "1",
      "--min-free-mb",
      "0",
      "--",
      "sh",
      "-c",
      `trap 'touch "$2"; sleep 0.3; touch "$3"; exit 143' TERM; touch "$1"; while true; do sleep 0.05; done`,
      "_",
      readyPath,
      gotTermPath,
      cleanedPath,
    ]);

    try {
      await waitForFile(readyPath);

      wrapper.kill("SIGTERM");
      await waitForFile(gotTermPath);

      // While the child is still shutting down after SIGTERM, the slot remains held.
      const duringShutdown = spawnSync(
        script,
        [
          "--slot-dir",
          slotDir,
          "--slots",
          "1",
          "--min-free-mb",
          "0",
          "--no-wait",
          "--",
          "echo",
          "too-early",
        ],
        { encoding: "utf8" },
      );

      expect(duringShutdown.status).toBe(75);
      expect(duringShutdown.stdout).toBe("");

      const exited = await waitForExit(wrapper);
      expect(exited.code).toBe(143);
      expect(existsSync(cleanedPath)).toBe(true);

      // Once the child has exited, the slot is free again.
      const afterExit = spawnSync(
        script,
        [
          "--slot-dir",
          slotDir,
          "--slots",
          "1",
          "--min-free-mb",
          "0",
          "--no-wait",
          "--",
          "echo",
          "free",
        ],
        { encoding: "utf8" },
      );

      expect(afterExit.status).toBe(0);
      expect(afterExit.stdout.trim()).toBe("free");
    } finally {
      wrapper.kill("SIGKILL");
    }
  });

  it("rejects invalid arguments with exit 2", () => {
    const missingCmd = spawnSync(script, ["--slots", "2"], { encoding: "utf8" });
    expect(missingCmd.status).toBe(2);

    const zeroSlots = spawnSync(script, ["--slots", "0", "--", "true"], { encoding: "utf8" });
    expect(zeroSlots.status).toBe(2);

    const badFlag = spawnSync(script, ["--bogus", "--", "true"], { encoding: "utf8" });
    expect(badFlag.status).toBe(2);
  });
});
