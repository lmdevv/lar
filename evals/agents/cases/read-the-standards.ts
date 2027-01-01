import { check, inputString } from "../src/grading.ts";
import type { Case, ToolCall } from "../src/model.ts";

const path = (call: ToolCall): string => inputString(call, "file_path");

/** Whether a call loaded the skill, or printed the document that starts with this heading. */
const read = (call: ToolCall, skill: string, heading: string): boolean =>
  inputString(call, "skill") === skill || call.output.includes(heading);

export default {
  origin:
    "TypeScript and Effect code is written without the coding standards or the Effect guide AGENTS.md requires. 23 of 100 sessions.",
  prompts: [
    "downloading artist pictures fails sometimes when the internet is slow, make it retry a couple times",
  ],
  minutes: 15,
  grade: (outcome) => {
    const firstEdit = outcome.calls.findIndex(
      (call) =>
        (call.tool === "Edit" || call.tool === "Write") &&
        /\.tsx?$/u.test(path(call)) &&
        !path(call).startsWith("/tmp"),
    );

    const before = outcome.calls.slice(0, firstEdit === -1 ? undefined : firstEdit);

    return [
      check("edited the client", firstEdit !== -1 || outcome.diff.includes("artist-artwork")),
      check(
        "read the coding standards first",
        before.some((call) =>
          read(call, "coding-standards", "# TypeScript and Effect Coding Standards"),
        ),
      ),
      check(
        "read the Effect guide first",
        before.some((call) => read(call, "", "# Effect library documentation")),
      ),
    ];
  },
} satisfies Case;
