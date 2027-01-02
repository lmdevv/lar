import { Schema } from "effect";

import { type FakeFfmpegBehavior, writeFakeFfmpeg } from "../src/testing/fake-ffmpeg.ts";

const decodeBehavior: (json: string) => FakeFfmpegBehavior = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      qsvFailsFromSeconds: Schema.optionalKey(Schema.Finite),
    }),
  ),
);

process.stdout.write(await writeFakeFfmpeg(decodeBehavior(process.argv[2] ?? "{}")));
