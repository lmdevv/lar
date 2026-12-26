/** A real disk that is easily filled, for tests, without root. */
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";

/** A disk of its own, until it is released. */
interface SmallDisk {
  /** A folder on it. */
  readonly folder: string;
  readonly release: () => Promise<void>;
}

/** Whether this machine lets anyone mount a disk in a namespace; the service's sandbox does not. */
export const canMountDisks = async (): Promise<boolean> => {
  try {
    await promisify(execFile)("unshare", ["-rm", "mount", "-t", "tmpfs", "tmpfs", "/mnt"]);

    return true;
  } catch {
    return false;
  }
};

/** Mounts a disk that holds `kibibytes`, and reaches it through the process whose mount it is. */
export const mountSmallDisk = async (kibibytes: number): Promise<SmallDisk> => {
  const holder = spawn(
    "unshare",
    [
      "-rm",
      "sh",
      "-c",
      'mount -t tmpfs -o "size=$1k" tmpfs /mnt && echo ready && read _',
      "sh",
      String(kibibytes),
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );

  await once(holder.stdout, "data");

  return {
    folder: `/proc/${String(holder.pid)}/root/mnt`,
    release: async () => {
      const exited = once(holder, "exit");

      holder.stdin.end();
      await exited;
    },
  };
};
