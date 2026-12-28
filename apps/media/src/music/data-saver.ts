/**
 * What the `opus-96` profile makes of each song, so a song that is already small is not made larger:
 * its own Opus packets when those are small, and an Opus encode under its file's rate otherwise.
 */
import type { ResolvedTrack } from "@lar-media/contracts/models/music";

const OPUS_BITRATE = 96_000;

/**
 * The most a song's Opus packets take to be copied, in bits per second: what an Opus file made at a
 * free-running 96 kbps averages.
 */
const SMALL_OPUS = 120_000;

/**
 * How far under its source's rate a small song is encoded, in bits per second: about half for what
 * WebM adds to Opus packets, and the rest for an encoder that runs a little over its target.
 */
const MARGIN = 5000;

const OPUS_MINIMUM = 6000;

const fileRate = ({ size, durationMs }: ResolvedTrack): number =>
  durationMs > 0 ? (size * 8000) / durationMs : Number.POSITIVE_INFINITY;

/**
 * Bits per second that bound what `opus-96` makes of a song. Only an Opus file's stored bitrate is
 * measured from its packets, so it says whether they are small whatever the artwork takes. Another
 * file's can be a target, or an MP3's last frame, so its whole file counts.
 */
export const sourceRate = (track: ResolvedTrack): number =>
  track.codec === "opus"
    ? Math.min(track.bitrate ?? Number.POSITIVE_INFINITY, fileRate(track))
    : fileRate(track);

/** True when `opus-96` copies the song's Opus packets rather than encoding them again. */
export const copiesOpus = (codec: string, bitrate: number): boolean =>
  codec === "opus" && bitrate <= SMALL_OPUS;

/**
 * The bitrate `opus-96` encodes a source of `bitrate` at: 96 kbps, or as much lower as keeps its
 * WebM file no larger than the source, down to the least Opus takes. The encoder holds the average
 * to it (`-vbr constrained`).
 */
export const opusBitrate = (bitrate: number): number =>
  Math.max(OPUS_MINIMUM, Math.min(OPUS_BITRATE, Math.floor(bitrate) - MARGIN));
