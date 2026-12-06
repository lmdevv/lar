/**
 * Reads Vitest's output from a CI run on stdin and writes `test-seconds.json`: how long each test
 * file took, for `timed-shards.ts` to split shards by. Run it after the suites' times move:
 *
 *   gh run view <run id> --log | node scripts/test-seconds.ts
 *
 * Use a run of the whole suite, such as one on `main`. A file run by two jobs keeps its longer
 * time, so a platform file keeps its time against a stack and not its skipped run in the unit job.
 */
import { writeFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

/** A file under this many seconds is left out and counts as one second. */
const LISTED_FROM_SECONDS = 2;

/** A color code as `gh` prints it, with `^[` in place of the escape character. */
const PRINTED_COLORS = /\^\[\[[0-9;]*m/gu;

/** Vitest's line for a finished file: a mark, its project, the path, its tests, and its time. */
const FILE_LINE = /[✓❯×]\s+(?:\S+\s+)?(\S+\.test\.tsx?)\s+\(\d+ tests?[^)]*\)\s+(\d+)\s*ms/u;

/** Each listed file's seconds, slowest first, read from Vitest's output. */
export const testSeconds = (output: string): Readonly<Record<string, number>> => {
  const slowest = new Map<string, number>();

  for (const line of stripVTControlCharacters(output).replaceAll(PRINTED_COLORS, "").split("\n")) {
    const [, file, ms] = FILE_LINE.exec(line) ?? [];

    if (file === undefined || ms === undefined) continue;

    const taken = Math.round(Number(ms) / 1000);

    if (taken >= LISTED_FROM_SECONDS) slowest.set(file, Math.max(taken, slowest.get(file) ?? 0));
  }

  return Object.fromEntries(
    [...slowest].toSorted(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0)),
  );
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const listed = testSeconds(await text(process.stdin));

  if (Object.keys(listed).length === 0) throw new Error("The input has no Vitest file lines");

  writeFileSync(
    new URL("test-seconds.json", import.meta.url),
    `${JSON.stringify(listed, null, 2)}\n`,
  );
}
