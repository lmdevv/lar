// The media service's log records in what `lar logs` prints: the `records` of its JSON answer, or
// one record per line, as `lar logs --follow` prints them.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The records in `text`, in the order printed. */
export const logRecords = (text) => {
  try {
    const answer = JSON.parse(text);

    return Array.isArray(answer?.records) ? answer.records : [answer];
  } catch {
    return text
      .split("\n")
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line));
  }
};

/**
 * The records a capture folder keeps: `records.json`, as `lar logs --json` prints them, or else
 * `records.ndjson`, one record per line.
 */
export const readLogRecords = (dir) => {
  const json = join(dir, "records.json");

  return logRecords(readFileSync(existsSync(json) ? json : join(dir, "records.ndjson"), "utf8"));
};
