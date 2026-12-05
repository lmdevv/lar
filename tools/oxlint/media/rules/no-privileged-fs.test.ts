import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { noPrivilegedFsRule } from "./no-privileged-fs.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const mediaFile = "/repo/apps/media/src/playback/stream-sessions.ts";

const inMedia = (code: string) => ({ code, filename: mediaFile });

new RuleTester().run("no-privileged-fs", noPrivilegedFsRule, {
  valid: [
    inMedia(`import { readFileSync, writeFileSync, renameSync } from "node:fs";`),
    inMedia(`import * as fs from "node:fs/promises"; await fs.writeFile(to, await fs.readFile(from));`),
    inMedia(`function* run() { const fs = yield* FileSystem.FileSystem; yield* fs.writeFile(to, yield* fs.readFile(from)); }`),
    inMedia(`const served = { copy: new Uint8Array() }; const bytes = served.copy;`),
    inMedia(`const copied = workspace.copy;`),
    inMedia(`const proc = { cp: () => 0 }; proc.cp();`),
  ],
  invalid: [
    {
      ...inMedia(`import { copyFile } from "node:fs/promises";`),
      errors: [{ messageId: "copy" }],
    },
    {
      ...inMedia(`import { copyFileSync } from "node:fs";`),
      errors: [{ messageId: "copy" }],
    },
    {
      ...inMedia(`import { cp } from "node:fs/promises";`),
      errors: [{ messageId: "copy" }],
    },
    {
      ...inMedia(`import { chown, fchown, lchown } from "node:fs/promises";`),
      errors: [{ messageId: "chown" }, { messageId: "chown" }, { messageId: "chown" }],
    },
    {
      ...inMedia(`import * as fs from "node:fs"; await fs.promises.copyFile(a, b);`),
      errors: [{ messageId: "copy" }],
    },
    {
      ...inMedia(`import * as nodeFs from "node:fs/promises"; await nodeFs.cp(a, b);`),
      errors: [{ messageId: "copy" }],
    },
    {
      ...inMedia(`function* run() { const fs = yield* FileSystem.FileSystem; yield* fs.copyFile(a, b); }`),
      errors: [{ messageId: "copy" }],
    },
    {
      ...inMedia(`function* run() { const fs = yield* FileSystem.FileSystem; yield* fs.copy(a, b); }`),
      errors: [{ messageId: "copy" }],
    },
    {
      ...inMedia(`function* run() { const fs = yield* FileSystem.FileSystem; yield* fs.chown(a, 0, 0); }`),
      errors: [{ messageId: "chown" }],
    },
    {
      ...inMedia(`function* run() { const { copy } = yield* FileSystem.FileSystem; yield* copy(a, b); }`),
      errors: [{ messageId: "copy" }],
    },
    {
      ...inMedia(`FileSystem.FileSystem.use((fs) => fs.copy(a, b));`),
      errors: [{ messageId: "copy" }],
    },
    {
      ...inMedia(`const duplicate = (fs: FileSystem.FileSystem) => fs.copy(a, b);`),
      errors: [{ messageId: "copy" }],
    },
  ],
});
