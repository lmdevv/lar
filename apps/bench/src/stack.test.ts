import { describe, expect, it } from "vitest";

import { runProcess } from "./stack.ts";

describe("runProcess", () => {
  it("answers the exit code and output of a process that ends without reading its input", async () => {
    // More than a pipe holds, so the write is still under way when the process closes its end.
    const input = "x".repeat(1024 * 1024);

    const ran = await runProcess("/bin/sh", ["-c", "exec 0<&-; echo done; exit 3"], {}, input);

    expect(ran).toEqual({ code: 3, stdout: "done\n", stderr: "" });
  });
});
