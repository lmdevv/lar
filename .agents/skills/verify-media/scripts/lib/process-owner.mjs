// Tells this side's processes from any other process, and stops them. A record holds the pid with
// what the kernel says of it: when it started and what it runs. A pid alone proves nothing, since
// the number goes to another process once its own is gone.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * @typedef {object} ProcessRecord
 * @property {number} pid
 * @property {number} [pgid] The process group it leads, when it was started as one's leader.
 * @property {string | null} startedAt When it started (`startOf`); null for a record read from a
 *   side whose state holds pids alone.
 * @property {string} cmdMatch Text its command line holds.
 */

const ps = (...args) => {
  const result = spawnSync("ps", ["-ww", ...args], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 1 << 26 });
  if (result.error) throw new Error(`could not run ps: ${result.error.message}`);
  return result.status === 0 ? result.stdout : "";
};

let boot;
const bootId = () => (boot ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());

/**
 * When a pid's process started, as text that only that process ever has: on Linux the boot and the
 * clock tick, elsewhere the second `ps` prints. Null when no process has the pid.
 */
export const startOf = (pid) => {
  if (process.platform !== "linux") return ps("-p", String(pid), "-o", "lstart=").trim() || null;
  let stat;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  // The command's name, in parentheses, may hold spaces; the start is the 20th field after it.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields[0] === "Z" ? null : `${bootId()}/${fields[19]}`;
};

const commandOf = (pid) => ps("-p", String(pid), "-o", "args=").trim();

/** Whether the record's own process still runs: the same start, and the command it was started as. */
export const runs = (record) => {
  const startedAt = startOf(record.pid);
  if (startedAt === null || (record.startedAt !== null && startedAt !== record.startedAt)) return false;
  return commandOf(record.pid).includes(record.cmdMatch);
};

const groupMembers = (pgid) =>
  ps("-A", "-o", "pid=,pgid=,sid=,stat=,args=")
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/u.exec(line))
    .filter((found) => found !== null && Number(found[2]) === pgid && !found[4].startsWith("Z"))
    .map((found) => ({ pid: Number(found[1]), pgid: Number(found[2]), sid: Number(found[3]), args: found[5] }));

const linuxStart = (startedAt) => {
  if (process.platform !== "linux" || startedAt === null) return null;
  const slash = startedAt.indexOf("/");
  if (slash < 0) return null;
  const tick = Number(startedAt.slice(slash + 1));
  return Number.isFinite(tick) ? { boot: startedAt.slice(0, slash), tick } : null;
};

/**
 * Whether anything of the record's group still runs. A group outlives its leader, and the kernel
 * gives the leader's pid to nobody while it does. A surviving member either runs the recorded
 * command, or (on Linux, with a recorded start from this boot) shares the leader's session and
 * started no earlier than the leader did, catching workers whose argv differs from the leader's.
 */
const groupRuns = (record) => {
  if (runs(record)) return true;
  if (startOf(record.pid) !== null) return false;
  const members = groupMembers(record.pgid);
  if (members.some((member) => member.args.includes(record.cmdMatch))) return true;
  const leader = linuxStart(record.startedAt);
  if (leader !== null && leader.boot === bootId()) {
    return members.some((member) => {
      if (member.sid !== record.pgid) return false;
      const memberStart = linuxStart(startOf(member.pid));
      return memberStart !== null && memberStart.boot === leader.boot && memberStart.tick >= leader.tick;
    });
  }
  return false;
};

const signal = (target, name) => {
  try {
    process.kill(target, name);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};

/**
 * The record of a process just started. It waits up to two seconds for the pid to run what `cmdMatch`
 * names, since a shell's child is a copy of the shell until it execs. Null when it ended first.
 */
export const recordOf = async ({ pid, group = false, cmdMatch }) => {
  const startedAt = startOf(pid);
  if (startedAt === null) return null;
  const record = { pid, ...(group ? { pgid: pid } : {}), startedAt, cmdMatch };
  const deadline = Date.now() + 2_000;
  while (!runs(record)) {
    if (startOf(pid) !== startedAt) return null;
    if (Date.now() > deadline) throw new Error(`process ${pid} does not run "${cmdMatch}"; it runs "${commandOf(pid)}"`);
    await sleep(20);
  }
  return record;
};

/**
 * Stops the record's process, and its group when it leads one: SIGTERM to the leader, which may need
 * the rest of its group to finish cleanly, then SIGKILL to all that is left after `graceMs`. It
 * signals nothing when the pid is no longer that process. Answers `gone` when there was nothing to
 * stop, else how it stopped.
 */
export const stop = async (record, { graceMs = 10_000 } = {}) => {
  const grouped = record.pgid !== undefined;
  if (!(grouped ? groupRuns(record) : runs(record))) return "gone";
  const startedAt = startOf(record.pid);
  // Once signaled the target is settled: the same process by its start, or the same group while it
  // has members, whose number the kernel keeps from anyone else.
  const alive = () => (grouped ? groupMembers(record.pgid).length > 0 : startOf(record.pid) === startedAt);
  const ended = async (ms) => {
    for (const deadline = Date.now() + ms; alive(); await sleep(50)) if (Date.now() > deadline) return false;
    return true;
  };
  // Only a group can have lost its leader here.
  signal(startedAt === null ? -record.pgid : record.pid, "SIGTERM");
  if (await ended(graceMs)) return "terminated";
  signal(grouped ? -record.pgid : record.pid, "SIGKILL");
  if (await ended(5_000)) return "killed";
  throw new Error(`process ${record.pid} did not stop`);
};
