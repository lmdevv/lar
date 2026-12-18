import { createServer } from "node:http";
import { once } from "node:events";
import { Schema } from "effect";
import { expect, type Page } from "@playwright/test";

/** A local OpenSubtitles endpoint. Only the media child routes provider requests here. */
export const subtitleProvider = async () => {
  const requests: Array<string> = [];
  let beforeCue: (() => Promise<void>) | undefined;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/cue") {
      requests.push(req.headers["api-key"] === undefined ? "cue without key" : "leaked key");
      const send = () => res.end("1\n00:00:00,000 --> 00:00:59,000\nThe waves are turning.\n\n");

      if (beforeCue === undefined) send();
      else void beforeCue().then(send, () => res.destroy());

      return;
    }

    if (req.headers["api-key"] !== "fixture") {
      res.writeHead(403);
      res.end();

      return;
    }

    res.setHeader("content-type", "application/json");

    if (url.pathname === "/api/v1/download") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        requests.push(
          body === JSON.stringify({ file_id: 1042, sub_format: "srt" })
            ? "download 1042"
            : "unexpected download",
        );
        res.end(JSON.stringify({ link: "https://www.opensubtitles.com/cue" }));
      });

      return;
    }

    requests.push(url.searchParams.toString());

    if (url.searchParams.get("languages") === "zz") {
      res.writeHead(429);
      res.end();

      return;
    }

    res.end(
      JSON.stringify({
        data: [
          {
            attributes: {
              language: "en",
              hearing_impaired: false,
              files: [{ file_id: 1042, file_name: "Shoreline.srt" }],
            },
          },
        ],
      }),
    );
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }))(server.address());

  const redirect = `
    const send=globalThis.fetch;
    globalThis.fetch=(input,init)=>{
      const url=new URL(input.url??input);
      if(!url.hostname.endsWith(".opensubtitles.com"))return send(input,init);
      return send("http://127.0.0.1:${address.port}"+url.pathname+url.search,init);
    };`;

  return {
    requests,
    beforeCue: (run: () => Promise<void>) => {
      beforeCue = run;
    },
    close: () => server.close(),
    env: {
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(redirect)}`,
      OPENSUBTITLES_API_KEY: "fixture",
    },
  };
};

/** A local test cue in the browser's currently showing text track. */
export const expectCue = async (page: Page) => {
  await expect
    .poll(async () =>
      page.getByTestId("player-video").evaluate((video) => {
        if (!(video instanceof HTMLVideoElement)) return null;
        const track = Array.from(video.textTracks).find((t) => t.mode === "showing");
        const cue = track?.activeCues?.[0];

        return cue instanceof VTTCue ? cue.text : null;
      }),
    )
    .toContain("The waves are turning.");
};
