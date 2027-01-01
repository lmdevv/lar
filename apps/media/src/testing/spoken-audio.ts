/**
 * Recordings for the sync tests: half an hour each of three public-domain films, as the service
 * measures their audio, and generated files in which something voice-like speaks at given times.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import type { Line } from "../sync/timing-fit.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "sync");

const FILMS = ["charade", "woman-on-the-run", "night-of-the-living-dead"] as const;

/** Part of a real film: its measured voice activity and the lines of a subtitle that fits it. */
export interface FilmPart {
  readonly name: string;
  readonly activity: Float64Array;
  readonly lines: ReadonlyArray<Line>;
}

/** The film parts in `fixtures/sync`. */
export const filmParts = (): Promise<ReadonlyArray<FilmPart>> =>
  Promise.all(
    FILMS.map(async (name) => {
      const activity = gunzipSync(await readFile(join(FIXTURES, `${name}.activity.gz`)));
      const lines = await readFile(join(FIXTURES, `${name}.lines.csv`), "utf8");

      return {
        name,
        activity: Float64Array.from(activity, (byte) => ((byte << 24) >> 24) / 50),
        lines: lines
          .trim()
          .split("\n")
          .map((line) => {
            const [startMs = 0, endMs = 0] = line.split(",").map(Number);

            return { startMs, endMs };
          }),
      };
    }),
  );

/** A repeatable stream of numbers from 0 up to 1. */
export const randomFrom = (seed: number): (() => number) => {
  let state = seed >>> 0;

  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;

    return state / 2 ** 32;
  };
};

/** `count` lines of dialogue at irregular times, as a conversation has them. */
export const conversation = (seed: number, count: number): ReadonlyArray<Line> => {
  const random = randomFrom(seed);
  let at = 2000;

  return Array.from({ length: count }, () => {
    const startMs = Math.round(at + 400 + random() ** 2 * 7000);

    at = startMs + Math.round(900 + random() * 2200);

    return { startMs, endMs: at };
  });
};

const RATE = 8000;

/**
 * Writes a stereo WAV in which a voice-like sound, syllables of several harmonics in the middle of
 * the mix, speaks each of `lines`, over quieter music and noise at the sides.
 */
export const writeSpokenWav = async (
  path: string,
  lines: ReadonlyArray<Line>,
  seconds: number,
): Promise<void> => {
  const samples = seconds * RATE;
  const middle = new Float64Array(samples);
  const random = randomFrom(7);

  for (const [index, { startMs, endMs }] of lines.entries()) {
    const pitch = 110 + (index % 4) * 30;

    for (let at = (startMs * RATE) / 1000; at < (endMs * RATE) / 1000 && at < samples; at++) {
      const time = at / RATE;
      let voice = 0;

      for (let harmonic = 4; harmonic <= 16; harmonic += 3)
        voice += Math.sin(2 * Math.PI * pitch * harmonic * time);

      middle[Math.floor(at)] = voice * 0.05 * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * time));
    }
  }

  const bytes = Buffer.alloc(44 + samples * 4);

  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(RATE, 24);
  bytes.writeUInt32LE(RATE * 4, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples * 4, 40);

  for (const [index, voice] of middle.entries()) {
    const music = 0.04 * Math.sin((2 * Math.PI * 330 * index) / RATE);
    const left = voice + music + 0.01 * (random() - 0.5);
    const right = voice - music + 0.01 * (random() - 0.5);

    bytes.writeInt16LE(Math.round(left * 32_000), 44 + index * 4);
    bytes.writeInt16LE(Math.round(right * 32_000), 46 + index * 4);
  }

  await writeFile(path, bytes);
};
