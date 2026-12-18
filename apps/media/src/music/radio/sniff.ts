import { Effect, Sink, Stream } from "effect";

import { decoder as icyDecoder } from "./icy.ts";
import { RadioError } from "./source.ts";

const signatures = [
  "#EXTM3U",
  "[PLAYLIST]",
  "<ASX",
  "<?XML",
  "HTTP://",
  "HTTPS://",
  "//",
  ...Array.from({ length: 10 }, (_, digit) => `FILE${String(digit)}`),
];

const incomplete = (prefix: string) =>
  signatures.some((marker) => marker.length > prefix.length && marker.startsWith(prefix));

/** A listener may start at any frame, including a playlist disguised as audio. */
export const sniff = Effect.fnUntraced(function* (
  body: Stream.Stream<Uint8Array, RadioError>,
  metaint: number | null,
) {
  // A BOM, whitespace and the HLS signature can span several TCP reads.
  // Fail closed if the first 64 bytes cannot distinguish a playlist from audio.
  const decode = icyDecoder(metaint);
  const decoder = new TextDecoder();

  const [first, rest] = yield* Stream.peel(
    body,
    Sink.fold(
      () => ({ chunks: Array<Uint8Array>(), size: 0, prefix: "" }),
      ({ size, prefix }) => size < 64 && incomplete(prefix),
      (state, chunk: Uint8Array) => {
        state.chunks.push(chunk);
        const prefix = decode(chunk.subarray(0, 64 - state.size)).audio;
        const text = decoder.decode(prefix, { stream: true });

        return Effect.succeed({
          chunks: state.chunks,
          size: state.size + chunk.length,
          prefix: (state.prefix + text).trimStart().toUpperCase(),
        });
      },
    ),
  );

  if (first.size === 0) return yield* new RadioError({ reason: "dead" });

  const stream = Stream.prepend(rest, first.chunks);

  if (first.prefix.startsWith("#EXTM3U")) return { stream, playlist: true };

  if (incomplete(first.prefix) || signatures.some((marker) => first.prefix.startsWith(marker))) {
    return yield* new RadioError({ reason: "unsupported" });
  }

  return { stream, playlist: false };
});
