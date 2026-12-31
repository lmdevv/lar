// What verify-media.sh does with a side from its start to its removal, against a Docker that only
// records its calls and fails where a test asks it to.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { runBash, shellEnv, standInEnv } from "./lib/test-shell.mjs";

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const helper = here("verify-media.sh");
const repo = here("../../../..");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "lifecycle-test-")));
const bin = join(scratch, "bin");
const library = join(scratch, "library");
const captures = [];
after(() => {
  for (const run of captures) rmSync(join(repo, "captures/verify", run), { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

// $FAKE_FAIL is a pattern: a call that matches it fails. $FAKE_HELD lists what Docker still holds:
// lines of `container|volume|image`, an id, and its label line.
const fakeDocker = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_CALLS"
if [[ -n "\${FAKE_SLEEP_MATCH:-}" && "$*" == $FAKE_SLEEP_MATCH ]]; then
  sleep "\${FAKE_SLEEP_SECONDS:-3}"
  echo "FINISHED $*" >> "$FAKE_CALLS"
fi
if [[ -n "\${FAKE_FAIL:-}" && "$*" == $FAKE_FAIL ]]; then echo "docker: refused" >&2; exit 125; fi
held() { [[ ! -f "\${FAKE_HELD:-}" ]] || awk -F'\\t' -v kind="$1" '$1 == kind { print $2 }' "$FAKE_HELD"; }
case "$*" in
  "ps -aq --filter label=media.verify.worktree") held container ;;
  "images -q --filter label=media.verify.worktree") held image ;;
  "volume ls -q "*) held volume ;;
  "inspect -f "* | "image inspect -f "*Labels*) [[ -f "\${FAKE_HELD:-}" ]] && awk -F'\\t' -v id="\${*: -1}" '$2 == id { print $3 "\\t" $4 "\\t" $5 }' "$FAKE_HELD" ;;
  "image inspect -f "*) echo sha256:fake ;;
esac
exit 0
`;

before(() => {
  mkdirSync(bin);
  mkdirSync(join(library, "Movies"), { recursive: true });
  writeFileSync(join(bin, "docker"), fakeDocker, { mode: 0o755 });
  for (const command of ["pnpm", "ssh"]) writeFileSync(join(bin, command), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
});

let count = 0;
/** A run of its own: its environment, its after side's folder, and what it had Docker do. */
const newRun = (extra = {}) => {
  count += 1;
  const run = `life-${process.pid}-${count}`;
  captures.push(run);
  const temporary = join(scratch, `tmp-${count}`);
  const calls = join(scratch, `calls-${count}`);
  mkdirSync(temporary);
  writeFileSync(calls, "");
  return {
    run,
    env: { ...standInEnv(bin), TMPDIR: temporary, LAR_VERIFY_RUN: run, FAKE_CALLS: calls, LAR_VERIFY_HEALTH_SECONDS: "2", ...extra },
    root: join(temporary, "media-verify"),
    state: join(temporary, "media-verify", run, "after"),
    calls: () => readFileSync(calls, "utf8"),
  };
};
const run = (life, ...args) => spawnSync(helper, args, { encoding: "utf8", env: life.env, timeout: 60_000 });
const sourced = (life, body) => runBash(`source "$1"; ${body}`, [helper], { env: life.env, timeout: 60_000 });

const upArgs = ["up", "--image", "media:x", "--library", library, "--no-music", "--no-setup"];
// The parts of \`up\` that need a real stack, standing in as ones that work.
const working = "wait_healthy() { :; }; start_browser() { :; }; ";

describe("up that fails", () => {
  const cases = {
    "at the image's build": { args: ["up"], fail: "build *", says: /docker: refused/ },
    "at the pull of main's image": { args: ["up", "--side", "before"], side: "before", fail: "pull *", says: /docker: refused/ },
    "at the look for the music client": { args: ["up", "--image", "media:x", "--library", library], fail: "run *", says: /could not look inside media:x for its music client/ },
    "at the image's id": { args: upArgs, fail: "image inspect -f *", says: /docker: refused/ },
    "at a library that isn't there": { args: ["up", "--image", "media:x", "--library", join(scratch, "none"), "--no-music"], says: /No such file/i },
    "at a library with no films": { args: ["up", "--image", "media:x", "--library", bin, "--no-music"], says: /has no Movies or Shows folder/ },
    "at Compose": { args: upArgs, fail: "compose *up -d*", compose: true, says: /docker compose up failed/ },
  };
  for (const [where, { args, side = "after", fail = "", compose = false, says }] of Object.entries(cases)) {
    test(`${where} removes the side`, () => {
      const life = newRun({ FAKE_FAIL: fail });
      const result = run(life, ...args);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, says);
      assert.match(result.stderr, new RegExp(`removed the ${side} side`));
      assert.equal(existsSync(join(life.root, life.run, side)), false, "its state is gone");
      assert.equal(/^compose .*down --volumes/m.test(life.calls()), compose, life.calls());
    });
  }

  test("at a library others can't read removes the side", () => {
    const closed = join(scratch, "closed");
    mkdirSync(join(closed, "Movies"), { recursive: true });
    chmodSync(join(closed, "Movies"), 0o700);
    const life = newRun();
    const result = run(life, "up", "--image", "media:x", "--library", closed, "--no-music");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /is not readable by others/);
    assert.equal(existsSync(life.state), false);
  });

  test("at the owner's sign-in removes the side and what runs for it", () => {
    const life = newRun();
    const result = sourced(
      life,
      `${working} browser() { :; }; cli_login() { :; }; cli_whoami() { echo nobody; }
       start_browser() { sleep 300 & echo "$!" > "$TMPDIR/pid"; side_state record browser --pid "$!" --cmd="sleep 300"; }
       cmd_up --image media:x --library ${JSON.stringify(library)} --no-music`,
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /the CLI does not sign in as the owner/);
    assert.equal(existsSync(life.state), false);
    const pid = readFileSync(join(life.env.TMPDIR, "pid"), "utf8").trim();
    assert.doesNotMatch(spawnSync("ps", ["-p", pid, "-o", "args="], { encoding: "utf8" }).stdout, /sleep 300/);
  });

  test("by a signal removes the side", async () => {
    const life = newRun();
    // Compose hangs until \`up\` is told to stop.
    const child = spawn("bash", ["--norc", "--noprofile", "-c", `source "$1"; compose() { [[ "$*" == *" up "* || "$1" == up ]] && { touch "$TMPDIR/hangs"; sleep 1; }; return 0; }; cmd_up ${upArgs.slice(1).map((arg) => `'${arg}'`).join(" ")}`, "t", helper], { env: life.env, stdio: ["ignore", "ignore", "pipe"] });
    const ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve(code ?? signal)));
    for (let tries = 0; !existsSync(join(life.env.TMPDIR, "hangs")); tries += 1) {
      assert.ok(tries < 200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    child.kill("SIGINT");
    assert.notEqual(await ended, 0);
    assert.equal(existsSync(life.state), false);
  });

  test("stops its foreground Docker step before removing the side when sent SIGTERM", async () => {
    const life = newRun({ FAKE_SLEEP_MATCH: "compose *up -d*", FAKE_SLEEP_SECONDS: "3" });
    const child = spawn(helper, upArgs, { env: life.env, stdio: ["ignore", "ignore", "pipe"] });
    const ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve(code ?? signal)));
    for (let tries = 0; !life.calls().includes(" up -d "); tries += 1) {
      assert.ok(tries < 200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    child.kill("SIGTERM");
    assert.notEqual(await ended, 0);
    assert.equal(existsSync(life.state), false);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    assert.doesNotMatch(life.calls(), /^FINISHED compose/m, "the interrupted compose up must not finish after cleanup");
  });

  test("stops a compute-slot wait when sent SIGTERM so no build starts later", async () => {
    if (spawnSync("sh", ["-c", "command -v flock"]).status !== 0) return;
    const slotDir = join(scratch, "sigterm-slots");
    const holder = spawn(join(repo, "scripts/with-compute-slot.sh"), ["--slot-dir", slotDir, "--slots", "1", "--min-free-mb", "0", "--", "sleep", "2"], {
      env: shellEnv(),
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const life = newRun({
        LAR_VERIFY_NO_COMPUTE_SLOT: "",
        LAR_COMPUTE_SLOT_HELD: "",
        LAR_COMPUTE_SLOT_DIR: slotDir,
        LAR_COMPUTE_SLOTS: "1",
        LAR_MIN_FREE_MB: "0",
      });
      const child = spawn(helper, ["up", "--library", library, "--no-music", "--no-setup"], { env: life.env, stdio: ["ignore", "ignore", "pipe"] });
      const ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve(code ?? signal)));
      for (let tries = 0; !existsSync(join(life.state, "side.json")); tries += 1) {
        assert.ok(tries < 200);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      child.kill("SIGTERM");
      assert.notEqual(await ended, 0);
      assert.equal(existsSync(life.state), false);
      await new Promise((resolve) => holder.once("exit", resolve));
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.doesNotMatch(life.calls(), /^build /m, "the cancelled build must not run once the slot frees");
    } finally {
      holder.kill("SIGKILL");
    }
  });

  test("down stops a running up so the old up cannot recreate the side or destroy a replacement", async () => {
    const life = newRun({ FAKE_SLEEP_MATCH: "build *", FAKE_SLEEP_SECONDS: "5" });
    const first = spawn(helper, ["up", "--library", library, "--no-music", "--no-setup"], { env: life.env, stdio: ["ignore", "ignore", "pipe"] });
    const firstEnded = new Promise((resolve) => first.once("exit", (code, signal) => resolve(code ?? signal)));
    for (let tries = 0; !life.calls().includes("build "); tries += 1) {
      assert.ok(tries < 200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const down = run(life, "down", "--side", "after");
    assert.equal(down.status, 0, down.stderr);
    assert.notEqual(await firstEnded, 0);
    assert.equal(existsSync(life.state), false);

    // A replacement side started immediately afterward stays ready.
    const second = sourced(life, `${working} cmd_up --image media:second --library ${JSON.stringify(library)} --no-music --no-setup`);
    assert.equal(second.status, 0, second.stderr);
    assert.match(run(life, "status").stdout, /^after: ready /m);
    assert.equal(readFileSync(join(life.state, "image"), "utf8").trim(), "media:second");
    assert.equal(run(life, "down", "--side", "after").status, 0);
  });

  test("hardware calls never turn a failed side back into ready", () => {
    const life = newRun();
    // Side whose `up` died before setup finished: `phase` is `failed`, no `people` file.
    const started = sourced(
      life,
      `take_side --side after
       side_state claim --run "$run" --side after --worktree "$root" --memory 6g
       mkdir -p "$state/deploy"
       cp -R "$root/deploy/compose" "$state/deploy/compose"
       write_state port 41234
       write_state image media:x
       write_state library ${JSON.stringify(library)}
       printf 'LAR_IMAGE=media:x\\n' > "$state/compose.env"
       printf 'services: {}\\n' > "$state/compose.verify.yaml"`,
    );
    assert.equal(started.status, 0, started.stderr);
    assert.match(run(life, "status").stdout, /^after: failed /m);
    for (const mode of ["none", "none"]) {
      const hw = sourced(life, `hardware_usable() { :; }; wait_healthy() { :; }; reported_hardware() { echo ${mode}; }; cmd_hardware ${mode}`);
      assert.equal(hw.status, 0, hw.stderr);
      assert.match(run(life, "status").stdout, /^after: failed /m);
    }
    // Changing hardware mode twice also keeps it failed.
    const flip = sourced(
      life,
      `hardware_usable() { :; }; wait_healthy() { :; }; reported_hardware() { echo vaapi; };
       cmd_hardware none; cmd_hardware vaapi; cmd_hardware none`,
    );
    assert.equal(flip.status, 0, flip.stderr);
    assert.match(run(life, "status").stdout, /^after: failed /m);
  });

  test("hardware refuses while up or another hardware call owns the side, leaving the side ready", async () => {
    const life = newRun();
    const waitFlag = join(life.env.TMPDIR, "in-wait");
    const up = spawn(
      "bash",
      [
        "--norc", "--noprofile", "-c",
        `source "$1"; wait_healthy() { touch "$TMPDIR/in-wait"; sleep 1.5; }; start_browser() { :; }; cmd_up --image media:x --library ${JSON.stringify(library)} --no-music --no-setup`,
        "t", helper,
      ],
      { env: life.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const upDone = new Promise((resolve) => up.once("exit", (code) => resolve(code)));
    for (let tries = 0; !existsSync(waitFlag); tries += 1) {
      assert.ok(tries < 200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const racing = sourced(life, "hardware_usable() { :; }; wait_healthy() { :; }; reported_hardware() { echo none; }; cmd_hardware none");
    assert.equal(racing.status, 1);
    assert.match(racing.stderr, /is busy \(starting\)/);
    assert.equal(await upDone, 0);
    assert.match(run(life, "status").stdout, /^after: ready /m);

    // Two concurrent hardware calls: the second is refused and the first finishes ready.
    const hwWait = join(life.env.TMPDIR, "hw-wait");
    const first = spawn(
      "bash",
      [
        "--norc", "--noprofile", "-c",
        `source "$1"; hardware_usable() { :; }; wait_healthy() { touch "$TMPDIR/hw-wait"; sleep 1.5; }; reported_hardware() { echo vaapi; }; cmd_hardware vaapi`,
        "t", helper,
      ],
      { env: life.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const firstDone = new Promise((resolve) => first.once("exit", (code) => resolve(code)));
    for (let tries = 0; !existsSync(hwWait); tries += 1) {
      assert.ok(tries < 200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const second = sourced(life, "hardware_usable() { :; }; wait_healthy() { :; }; reported_hardware() { echo none; }; cmd_hardware none");
    assert.equal(second.status, 1);
    assert.match(second.stderr, /is busy \(upgrading\)/);
    assert.equal(await firstDone, 0);
    assert.match(run(life, "status").stdout, /^after: ready /m);
    assert.equal(run(life, "down", "--side", "after").status, 0);
  });

  test("stops a within step's timeout and node child before cleanup on SIGTERM", async () => {
    const life = newRun();
    const childPidFile = join(life.env.TMPDIR, "within-child.pid");
    const slowBin = join(life.env.TMPDIR, "slow-bin");
    mkdirSync(slowBin);
    writeFileSync(
      join(slowBin, "node"),
      `#!/usr/bin/env bash
if [[ "\${1:-}" == *"core-seed.mjs" && "\${2:-}" == "wait" ]]; then
  echo "$$" > ${JSON.stringify(childPidFile)}
  exec sleep 30
fi
exec ${JSON.stringify(process.execPath)} "$@"
`,
      { mode: 0o755 },
    );
    const env = { ...life.env, PATH: `${slowBin}:${life.env.PATH}` };
    const up = spawn(
      "bash",
      [
        "--norc", "--noprofile", "-c",
        `source "$1"; wait_healthy() { :; }; start_browser() { :; }; browser() { :; }; cli_login() { :; }; cli_whoami() { echo lucia; }
         cmd_up --image media:x --library ${JSON.stringify(library)} --no-music --no-seed`,
        "t", helper,
      ],
      { env, stdio: ["ignore", "ignore", "pipe"] },
    );
    const upDone = new Promise((resolve) => up.once("exit", (code) => resolve(code)));
    for (let tries = 0; !existsSync(childPidFile); tries += 1) {
      assert.ok(tries < 200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const childPid = Number(readFileSync(childPidFile, "utf8").trim());
    up.kill("SIGTERM");
    assert.notEqual(await upDone, 0);
    assert.equal(existsSync(life.state), false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.throws(() => process.kill(childPid, 0), /ESRCH/, "within child must not outlive up");
  });

  test("down during the music-client probe stops up cleanly without leaving docker run running", async () => {
    const life = newRun({ FAKE_SLEEP_MATCH: "run *--entrypoint test*", FAKE_SLEEP_SECONDS: "10" });
    const up = spawn(helper, ["up", "--image", "media:x", "--library", library, "--no-setup"], { env: life.env, stdio: ["ignore", "ignore", "pipe"] });
    const upDone = new Promise((resolve) => up.once("exit", (code) => resolve(code)));
    for (let tries = 0; !life.calls().includes("run --rm --network none"); tries += 1) {
      assert.ok(tries < 200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const t0 = Date.now();
    const down = run(life, "down", "--side", "after");
    assert.equal(down.status, 0, down.stderr);
    assert.ok(Date.now() - t0 < 5_000, "down stopped the music probe promptly instead of waiting for SIGKILL grace");
    assert.equal(await upDone, 143);
    assert.equal(existsSync(life.state), false);
    assert.match(life.calls(), /--label com\.docker\.compose\.project=media-verify-.*-after --label media\.verify\.run=.* --label media\.verify\.side=after --label media\.verify\.worktree=\S+ --entrypoint test/, "music probe carries Compose and verify-media labels");
    assert.doesNotMatch(life.calls(), /^FINISHED run /m);
  });

  test("down during up --side before git fetch stops up promptly without leaving git running", async () => {
    const slowGitBin = join(scratch, "slow-git-bin");
    mkdirSync(slowGitBin, { recursive: true });
    const fetchStarted = join(scratch, "fetch.started");
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8", env: shellEnv() }).stdout.trim();
    writeFileSync(
      join(slowGitBin, "git"),
      `#!/usr/bin/env bash
if [[ "$*" == *" fetch "* ]]; then
  touch ${JSON.stringify(fetchStarted)}
  exec sleep 20
fi
exec ${JSON.stringify(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    const life = newRun();
    const env = { ...life.env, PATH: `${slowGitBin}:${life.env.PATH}` };
    const up = spawn(helper, ["up", "--side", "before", "--image", "media:x", "--library", library, "--no-music", "--no-setup"], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const upDone = new Promise((resolve) => up.once("exit", (code) => resolve(code)));
    for (let tries = 0; !existsSync(fetchStarted); tries += 1) {
      assert.ok(tries < 200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const t0 = Date.now();
    const down = spawnSync(helper, ["down", "--side", "before"], { encoding: "utf8", env });
    assert.equal(down.status, 0, down.stderr);
    assert.ok(Date.now() - t0 < 5_000, "down stopped git fetch promptly instead of waiting 15s for SIGKILL");
    assert.equal(await upDone, 143);
    assert.equal(existsSync(join(life.root, life.run, "before")), false);
  });
});

describe("a side that is up", () => {
  test("records its worktree and limit, labels what it makes, and holds its name", () => {
    const life = newRun();
    const result = sourced(life, `${working} cmd_up ${upArgs.slice(1).map((arg) => JSON.stringify(arg)).join(" ")}; cat "$state/compose.verify.yaml"`);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^ {4}mem_limit: 6g$/m);
    assert.match(result.stdout, new RegExp(`media.verify.worktree: "${realpathSync(repo)}"`));
    const side = JSON.parse(readFileSync(join(life.state, "side.json"), "utf8"));
    assert.deepEqual([side.phase, side.memoryLimit, side.worktreePath, side.processes], ["ready", "6g", realpathSync(repo), {}]);

    const again = run(life, ...upArgs);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /already exists; run `down --side after` first/);
    assert.ok(existsSync(life.state), "a refused `up` leaves the side alone");

    // Its container stopped: doctor finishes its list instead of ending at the first docker exec.
    const doctor = spawnSync(helper, ["doctor"], { encoding: "utf8", env: { ...life.env, FAKE_FAIL: "exec *" } });
    assert.equal(doctor.status, 1);
    assert.match(doctor.stdout, /^FAIL {2}startup deployed this image's core functions$/m);
    assert.match(doctor.stdout, /^info {2}version unknown/m);

    const held = join(scratch, "still-held");
    writeFileSync(held, "volume\tv1\n");
    const stuck = spawnSync(helper, ["down", "--side", "after"], { encoding: "utf8", env: { ...life.env, FAKE_HELD: held } });
    assert.equal(stuck.status, 1);
    assert.match(stuck.stderr, /Docker still holds some of/);
    assert.match(run(life, "status").stdout, /^after: failed \(run `down --side after`\)/m);
    assert.equal(run(life, "down").status, 0);
    assert.equal(existsSync(join(life.root, life.run)), false);
  });

  test("has no limit with LAR_VERIFY_MEMORY=0, and refuses one it can't read", () => {
    const life = newRun({ LAR_VERIFY_MEMORY: "0" });
    const result = sourced(life, `${working} cmd_up ${upArgs.slice(1).map((arg) => JSON.stringify(arg)).join(" ")}; cat "$state/compose.verify.yaml"`);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /mem_limit/);
    const wrong = newRun({ LAR_VERIFY_MEMORY: "lots" });
    assert.match(run(wrong, ...upArgs).stderr, /LAR_VERIFY_MEMORY must be an amount such as 6g/);
    assert.equal(existsSync(wrong.state), false);
  });

  test("shows in status before it has an address, and says so to a command that needs one", () => {
    const life = newRun();
    assert.equal(spawnSync("node", [here("lib/side-state.mjs"), "claim", "--state", life.state, "--run", life.run, "--side", "after", "--worktree", repo, "--memory", "6g"], { env: life.env }).status, 0);
    assert.match(run(life, "status").stdout, new RegExp(`^after: failed \\(run \`down --side after\`\\) project media-verify-${life.run}-after, with no address yet$`, "m"));
    assert.match(run(life, "browser", "url").stderr, /the after side has no address: it is failed/);
  });
});

describe("arguments and tools", () => {
  test("reads this checkout, not the repository of a Git hook it runs in", () => {
    const hook = join(scratch, "hook");
    assert.equal(spawnSync("git", ["init", "-q", hook], { env: shellEnv() }).status, 0);
    const script = 'export GIT_DIR="$2/.git" GIT_INDEX_FILE="$2/.git/index"; source "$1"; git -C "$root" rev-parse --show-toplevel; env | grep ^GIT_ || true';
    const result = runBash(script, [helper, hook], { env: newRun().env });
    assert.equal(result.stdout.trim(), realpathSync(repo), result.stderr);
  });

  test("hands a test's own commands no Git hook variables", () => {
    assert.deepEqual(shellEnv({ GIT_DIR: "x", GIT_INDEX_FILE: "y", SSH_CONNECTION: "z", HOME: "/h" }), { HOME: "/h" });
  });

  test("names the value a flag is missing", () => {
    const life = newRun();
    const cases = [
      ["up --image", /--image needs an image/], ["up --library", /--library needs/], ["up --hardware", /--hardware needs/], ["up --side", /--side needs/],
      ["down --side", /--side needs/], ["upgrade --side", /--side needs/], ["prune --side after", /prune takes only --dry-run/],
    ];
    for (const [line, says] of cases) {
      const result = run(life, ...line.split(" "));
      assert.notEqual(result.status, 0, line);
      assert.match(result.stderr, says, line);
      assert.doesNotMatch(result.stderr, /unbound variable/);
    }
    const ios = (body) => sourced(life, `take_side --side after; mkdir -p "$state"; write_state port 1; write_state people lucia; write_state ios_udid SIM; ${body}`).stderr;
    for (const flag of ["--device", "--js", "--app", "--udid", "--source"]) assert.match(ios(`args=(up ${flag}); cmd_ios_up`), new RegExp(`${flag} needs`), flag);
    for (const flag of ["--out"]) assert.match(ios(`ios_matrix ${flag}`), new RegExp(`${flag} needs`));
    assert.match(ios("ios_timings --out"), /--out needs/);
    assert.equal(life.calls(), "", "nothing reached Docker");
  });

  test("runs heavy work in a compute slot, once, and as the process its caller started", () => {
    const life = newRun();
    const own = { ...life, env: { ...life.env, LAR_VERIFY_NO_COMPUTE_SLOT: "", LAR_COMPUTE_SLOT_HELD: "", LAR_COMPUTE_SLOT_DIR: join(scratch, "slots") } };
    const show = 'take_slot; echo "${#slot[@]}"; "${slot[@]}" sh -c \'echo "held:${LAR_COMPUTE_SLOT_HELD:+yes}"\'';
    if (spawnSync("sh", ["-c", "command -v flock"]).status === 0) {
      assert.match(sourced(own, show).stdout, /^[1-9]\d*\n[^]*held:yes\n$/);
    }
    assert.equal(sourced({ ...own, env: { ...own.env, LAR_COMPUTE_SLOT_HELD: "1" } }, 'take_slot; echo "${#slot[@]}"').stdout, "0\n");
    assert.equal(sourced(life, 'take_slot; echo "${#slot[@]}"').stdout, "0\n");
  });

  test("finds agent-device by its override, then PATH, then the newest of T3's", () => {
    const life = newRun();
    const home = join(scratch, "mac-home");
    for (const version of ["0.9.1", "0.21.41", "0.22.0"]) mkdirSync(join(home, ".t3/device/tools", `agent-device@${version}`), { recursive: true });
    // The folders of what the lookup itself runs, none of which holds an agent-device.
    const system = ["bash", "find", "sort", "tail"].map((name) => dirname(spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim())).join(":");
    const lookup = (env, path = "/nowhere") => {
      const script = sourced({ ...life, env: { ...life.env, ...env } }, "agent_device_lookup").stdout;
      return runBash(`${script}; echo "$ad"`, [], { env: { ...shellEnv(), HOME: home, PATH: `${path}:${system}` } }).stdout.trim();
    };
    assert.equal(lookup({}), join(home, ".t3/device/tools/agent-device@0.22.0/node_modules/.bin/agent-device"));
    const onPath = join(scratch, "mac-bin");
    mkdirSync(onPath);
    writeFileSync(join(onPath, "agent-device"), "", { mode: 0o755 });
    assert.equal(lookup({}, onPath), join(onPath, "agent-device"));
    assert.equal(lookup({ AGENT_DEVICE_BIN: "/opt/my agent" }, onPath), "/opt/my agent");
  });
});

describe("prune", () => {
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const claimed = (life, name, worktree) =>
    assert.equal(spawnSync("node", [here("lib/side-state.mjs"), "claim", "--state", join(life.root, name, "after"), "--run", name, "--side", "after", "--worktree", worktree, "--memory", "6g"], { env: life.env }).status, 0);
  const legacy = (life, name) => {
    const state = join(life.root, name, "after");
    mkdirSync(state, { recursive: true });
    for (const file of ["port", "ready"]) {
      writeFileSync(join(state, file), "1\n");
      utimesSync(join(state, file), old, old);
    }
    utimesSync(state, old, old);
  };
  const exists = (life, name) => existsSync(join(life.root, name));

  test("removes the runs of deleted worktrees and leaves every other", () => {
    const held = join(scratch, "prune-held");
    const gone = join(scratch, "deleted-tree");
    writeFileSync(held, [`container\tc1\tstateless\tafter\t${gone}`, `image\ti1\timageless\tafter\t${gone}`, `image\ti2\tmine\tafter\t${repo}`].join("\n") + "\n");
    const life = newRun({ FAKE_HELD: held });
    mkdirSync(gone);
    claimed(life, "abandoned", gone);
    rmSync(gone, { recursive: true });
    claimed(life, "mine", repo);
    legacy(life, "legacy");
    mkdirSync(join(life.root, "empty"));
    utimesSync(join(life.root, "empty"), old, old);

    const dry = run(life, "prune", "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /^would remove abandoned after$/m);
    assert.match(dry.stdout, /^would remove empty$/m);
    assert.match(dry.stdout, /^would remove stateless after$/m);
    assert.match(dry.stdout, /^would remove image i1 of imageless after$/m);
    assert.doesNotMatch(dry.stdout, /mine|i2/);
    for (const name of ["abandoned", "mine", "legacy", "empty"]) assert.ok(exists(life, name), name);
    assert.doesNotMatch(life.calls(), /^(rm|volume rm|image rm|compose)/m, "a dry run removes nothing");

    const result = run(life, "prune");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(exists(life, "abandoned"), false);
    assert.equal(exists(life, "empty"), false);
    assert.ok(exists(life, "mine"));
    assert.match(life.calls(), /^ps -aq --filter label=com\.docker\.compose\.project=media-verify-stateless-after$/m);
    assert.match(life.calls(), /^image rm -f i1$/m);
    assert.doesNotMatch(life.calls(), /media-verify-mine|image rm -f i2/);
  });

  test("leaves a side that names no worktree while Docker holds something of it, and says how to remove it", () => {
    const life = newRun();
    legacy(life, "legacy");
    const held = join(scratch, "legacy-held");
    writeFileSync(held, "volume\tv1\n");
    const kept = spawnSync(helper, ["prune"], { encoding: "utf8", env: { ...life.env, FAKE_HELD: held } });
    assert.equal(kept.status, 0, kept.stderr);
    assert.match(kept.stderr, /left legacy after, .*`LAR_VERIFY_RUN=legacy .*down --side after` removes it/);
    assert.ok(exists(life, "legacy"));
    assert.equal(spawnSync(helper, ["prune"], { env: { ...life.env, FAKE_FAIL: "ps -aq --filter label=com*" } }).status, 0);
    assert.ok(exists(life, "legacy"), "a Docker that doesn't answer proves nothing");
    assert.equal(run(life, "prune").status, 0);
    assert.equal(existsSync(life.root) && exists(life, "legacy"), false);
  });

  test("prunes stateless Docker containers and images when no local run state exists", () => {
    const held = join(scratch, "stateless-held");
    const gone = join(scratch, "stateless-gone-tree");
    writeFileSync(held, [`container\tc1\tstateless\tafter\t${gone}`, `image\ti1\timageless\tafter\t${gone}`].join("\n") + "\n");
    const life = newRun({ FAKE_HELD: held });
    const dry = run(life, "prune", "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /^would remove stateless after$/m);
    assert.match(dry.stdout, /^would remove image i1 of imageless after$/m);
    const live = run(life, "prune");
    assert.equal(live.status, 0, live.stderr);
    assert.match(live.stdout, /^removed stateless after$/m);
    assert.match(live.stdout, /^removed image i1 of imageless after$/m);
  });

  test("stateless prune and down fail when Docker refuses to remove a held container", () => {
    const stuckBin = join(scratch, "stuck-docker-bin");
    mkdirSync(stuckBin, { recursive: true });
    const gone = join(scratch, "stuck-gone-tree");
    writeFileSync(
      join(stuckBin, "docker"),
      `#!/usr/bin/env bash
case "$*" in
  "ps -aq --filter label=media.verify.worktree") echo "stuck123" ;;
  "ps -aq --filter label=com.docker.compose.project=media-verify-stuckrun-after") echo "stuck123" ;;
  "inspect -f "*stuck123) printf "stuckrun\\tafter\\t%s\\n" ${JSON.stringify(gone)} ;;
  "rm -f "*) echo "docker: refused" >&2; exit 1 ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const life = newRun();
    const env = { ...life.env, PATH: `${stuckBin}:${life.env.PATH}`, LAR_VERIFY_RUN: "stuckrun" };
    const prune = spawnSync(helper, ["prune"], { encoding: "utf8", env });
    assert.equal(prune.status, 1);
    assert.match(prune.stderr, /Docker still holds some of media-verify-stuckrun-after/);
    assert.match(prune.stderr, /could not remove stuckrun after/);
    assert.doesNotMatch(prune.stdout, /^removed stuckrun after$/m);

    const down = spawnSync(helper, ["down", "--side", "after"], { encoding: "utf8", env });
    assert.equal(down.status, 1);
    assert.match(down.stderr, /Docker still holds some of media-verify-stuckrun-after/);
    assert.doesNotMatch(down.stderr, /removed the after side/);
  });

  test("prune fails when Docker cannot list or inspect labeled resources", () => {
    const life = newRun();
    const listFail = spawnSync(helper, ["prune"], { encoding: "utf8", env: { ...life.env, FAKE_FAIL: "*label=media.verify.worktree" } });
    assert.equal(listFail.status, 1);
    assert.match(listFail.stderr, /Docker did not answer while listing containers/);

    const held = join(scratch, "inspect-fail-held");
    const gone = join(scratch, "inspect-fail-gone");
    writeFileSync(held, `container\tc1\tstateless\tafter\t${gone}\n`);
    const inspectFail = spawnSync(helper, ["prune"], { encoding: "utf8", env: { ...life.env, FAKE_HELD: held, FAKE_FAIL: "*inspect*" } });
    assert.equal(inspectFail.status, 1);
    assert.match(inspectFail.stderr, /Docker did not answer while inspecting container c1/);

    // A container that already disappeared before `inspect` ("No such object") is skipped cleanly.
    const goneBin = join(scratch, "vanished-docker-bin");
    mkdirSync(goneBin, { recursive: true });
    writeFileSync(
      join(goneBin, "docker"),
      `#!/usr/bin/env bash
case "$*" in
  "ps -aq --filter label=media.verify.worktree") printf "c1\\nc2\\n" ;;
  "inspect -f "*c1) printf "deadrun\\tafter\\t%s\\n" ${JSON.stringify(gone)} ;;
  "inspect -f "*c2) echo "Error: No such object: c2" >&2; exit 1 ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const vanished = spawnSync(helper, ["prune"], { encoding: "utf8", env: { ...life.env, PATH: `${goneBin}:${life.env.PATH}` } });
    assert.equal(vanished.status, 0, vanished.stderr);
    assert.match(vanished.stdout, /^removed deadrun after$/m);
    assert.doesNotMatch(vanished.stderr, /Docker did not answer/);

    // A warning on Docker stderr during a successful `inspect` must not corrupt parsed labels.
    const warnBin = join(scratch, "warn-docker-bin");
    mkdirSync(warnBin, { recursive: true });
    writeFileSync(
      join(warnBin, "docker"),
      `#!/usr/bin/env bash
case "$*" in
  "ps -aq --filter label=media.verify.worktree") echo "c1" ;;
  "inspect -f "*c1) echo "WARNING: Error loading config file" >&2; printf "warnrun\\tafter\\t%s\\n" ${JSON.stringify(gone)} ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const warned = spawnSync(helper, ["prune", "--dry-run"], { encoding: "utf8", env: { ...life.env, PATH: `${warnBin}:${life.env.PATH}` } });
    assert.equal(warned.status, 0, warned.stderr);
    assert.match(warned.stdout, /^would remove warnrun after$/m);
  });

  test("skips an unreadable run folder and still prunes abandoned runs", () => {
    const life = newRun();
    const gone = join(scratch, "skip-unreadable-gone");
    mkdirSync(gone);
    claimed(life, "dead", gone);
    rmSync(gone, { recursive: true });
    const locked = join(life.root, "locked");
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const dry = run(life, "prune", "--dry-run");
      assert.equal(dry.status, 0, dry.stderr);
      assert.match(dry.stdout, /^would remove dead after$/m);
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});
