import type { SubtitleTiming } from "@lar-media/contracts/models/catalog";
import { Effect, FileSystem } from "effect";

import { modifiedAtMs } from "../platform/file-info.ts";

/** What a subtitle file holds now, as a timing names the file it was found for: `size:mtime`. */
export const sourceOf = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(path);

  return `${String(info.size)}:${String(Math.trunc(modifiedAtMs(info)))}`;
});

/**
 * The timing to show the subtitle file at `path` with: the one found for it, unless the file was
 * edited or replaced since.
 */
export const appliedMap = Effect.fnUntraced(function* (
  path: string,
  timing: typeof SubtitleTiming.Type | undefined,
) {
  if (timing === undefined) return undefined;

  const source = yield* sourceOf(path).pipe(Effect.orElseSucceed(() => undefined));

  return source === timing.source ? timing.map : undefined;
});
