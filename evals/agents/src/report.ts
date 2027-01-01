import type { Check } from "./model.ts";

export interface CellGrade {
  readonly checks: readonly Check[];
  readonly costUsd: number;
  readonly turns: number;
  readonly calls: number;
  readonly commands: number;
  /** Shell traps the run hit, whether or not its case grades them. */
  readonly traps: readonly string[];
  /** Length of the final reply. */
  readonly words: number;
  readonly model: string;
}

export interface CellResult {
  readonly name: string;
  readonly run: number;
  readonly seconds: number;
  readonly timedOut: boolean;
  /** Why the cell has no grade; it counts neither as a pass nor as a failure. */
  readonly notRun?: string;
  readonly grade?: CellGrade;
}

export interface Summary {
  readonly about: Readonly<Record<string, string>>;
  readonly passed: number;
  readonly graded: number;
  /** Shell traps hit in every 100 Bash commands, over all cases. */
  readonly trapsPer100: number;
  readonly cells: readonly CellResult[];
  readonly text: string;
}

const passes = (cell: CellResult): boolean =>
  cell.grade?.checks.every((check) => check.pass) ?? false;

/** Scores each case by its share of passing cells and lists the checks that failed. */
export const summarize = (
  cells: readonly CellResult[],
  about: Readonly<Record<string, string>>,
): Summary => {
  const graded = cells.filter((cell) => cell.grade !== undefined);
  const names = [...new Set(cells.map((cell) => cell.name))].toSorted();

  const lines = names.map((name) => {
    const runs = graded.filter((cell) => cell.name === name);
    const failures = new Map<string, number>();

    for (const check of runs.flatMap((cell) => cell.grade?.checks ?? []))
      if (!check.pass) failures.set(check.name, (failures.get(check.name) ?? 0) + 1);
    const why = [...failures].map(([check, count]) => `${check} x${count}`).join("; ");

    return `${name.padEnd(30)} ${runs.filter(passes).length}/${runs.length}  ${why}`;
  });

  const passed = graded.filter(passes).length;
  const cost = graded.reduce((sum, cell) => sum + (cell.grade?.costUsd ?? 0), 0);
  const commands = graded.reduce((sum, cell) => sum + (cell.grade?.commands ?? 0), 0);
  const hits = graded.flatMap((cell) => cell.grade?.traps ?? []);
  const trapsPer100 = commands === 0 ? 0 : (100 * hits.length) / commands;
  const kinds = new Map<string, number>();

  for (const hit of hits) {
    const kind = hit.split(": ")[0] ?? "";
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }

  const trapped = graded.filter((cell) => (cell.grade?.traps.length ?? 0) > 0).length;
  const lengths = graded.map((cell) => cell.grade?.words ?? 0).toSorted((a, b) => a - b);
  const skipped = cells.length - graded.length;

  const text = [
    ...lines,
    `total ${passed}/${graded.length}${skipped > 0 ? `, ${skipped} not run` : ""}; list-price cost $${cost.toFixed(2)}`,
    `final reply: median ${lengths[Math.floor(lengths.length / 2)] ?? 0} words, longest ${lengths.at(-1) ?? 0}`,
    `shell traps ${hits.length} in ${commands} commands (${trapsPer100.toFixed(1)} per 100), in ${trapped}/${graded.length} cells: ${[
      ...kinds,
    ]
      .toSorted((a, b) => b[1] - a[1])
      .map(([kind, count]) => `${kind} x${count}`)
      .join(", ")}`,
  ].join("\n");

  return { about, passed, graded: graded.length, trapsPer100, cells, text };
};
