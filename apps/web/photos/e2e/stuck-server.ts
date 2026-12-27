import { createServer, get } from "node:http";
import type { ServerResponse } from "node:http";
import { Transform, pipeline } from "node:stream";

import { Schema } from "effect";

/** A server that gives out another one's files, and can stop halfway through them. */
interface StuckServer {
  readonly url: string;
  /** How many answers are on their way, or stuck there. */
  readonly open: () => number;
  /** Gives every file whole from now on. */
  readonly loosen: () => void;
  readonly stop: () => Promise<void>;
}

/** Sends on `most` bytes, and then nothing more, without an end. */
const stuckAfter = (most: number): Transform => {
  let sent = 0;

  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const part = chunk.subarray(0, most - sent);

      sent += part.length;

      if (part.length === chunk.length) done(null, part);
      else this.push(part);
    },
  });
};

/** Starts one that gives out the files of `origin`, and gets stuck after `most` bytes of each. */
export const startStuckServer = async (origin: string, most: number): Promise<StuckServer> => {
  const answers = new Set<ServerResponse>();
  let isStuck = true;

  const server = createServer(({ url = "", headers }, response) => {
    const { range } = headers;

    const asking = get(
      `${origin}${url}`,
      { headers: range === undefined ? {} : { range } },
      (file) => {
        response.writeHead(file.statusCode ?? 502, file.headers);
        pipeline(
          file,
          stuckAfter(isStuck ? most : Number.POSITIVE_INFINITY),
          response,
          () => undefined,
        );
      },
    );

    asking.on("error", () => response.destroy());
    answers.add(response);
    response.on("close", () => {
      answers.delete(response);
      asking.destroy();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }))(server.address());

  return {
    url: `http://127.0.0.1:${port}`,
    open: () => answers.size,
    loosen: () => {
      isStuck = false;
    },
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};
