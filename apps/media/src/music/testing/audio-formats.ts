/**
 * Every audio format the music scanner accepts, in one table that music's tests and verify-media's
 * `formats-probe` and `formats-check` read: how ffmpeg writes a song in the format, and what the
 * scanner and the players make of it. It and `music-songs.ts` import only Node's own modules, so
 * Node runs it without a build to write verify-media's Formats album, one 30-second song per format:
 *
 *   node apps/media/src/music/testing/audio-formats.ts <folder>
 */
import { join } from "node:path";

import { writeSong } from "./music-songs.ts";

/** One audio format: how ffmpeg writes a song in it, and what Lar reads from that song. */
export interface AudioFormat {
  /** The fixture's file name. Its extension picks the container, as in `alac.m4a`. */
  readonly file: string;
  /** The song's title in the Formats album, such as `ALAC in MP4 (.m4a)`. */
  readonly label: string;
  /** ffmpeg's output arguments, after the input. */
  readonly encode: ReadonlyArray<string>;
  /** The codec the tag reader names (`normalizeCodec`). */
  readonly codec: string;
  readonly lossless: boolean;
  /** Whether browsers play the stored file as it is (`isBrowserPlayable`). */
  readonly browser: boolean;
  /**
   * Whether the tag reader reads the tags ffmpeg wrote. music-metadata 12.1.0 reads only the first
   * Ogg page of FLAC in Ogg, and the Vorbis comment sits on a later page.
   */
  readonly readsTags: boolean;
}

/**
 * The formats, one row for each container and codec the scanner meets under each extension it
 * accepts. ffmpeg writes tags to ADTS and AIFF files only with `-write_id3v2 1`.
 */
export const AUDIO_FORMATS: ReadonlyArray<AudioFormat> = [
  {
    file: "song.flac",
    label: "FLAC (.flac)",
    encode: ["-c:a", "flac"],
    codec: "flac",
    lossless: true,
    browser: true,
    readsTags: true,
  },
  {
    file: "song.mp3",
    label: "MP3 (.mp3)",
    encode: ["-c:a", "libmp3lame", "-b:a", "128k"],
    codec: "mp3",
    lossless: false,
    browser: true,
    readsTags: true,
  },
  {
    file: "aac.m4a",
    label: "AAC in MP4 (.m4a)",
    encode: ["-c:a", "aac", "-b:a", "128k"],
    codec: "aac",
    lossless: false,
    browser: true,
    readsTags: true,
  },
  {
    file: "alac.m4a",
    label: "ALAC in MP4 (.m4a)",
    encode: ["-c:a", "alac"],
    codec: "alac",
    lossless: true,
    browser: false,
    readsTags: true,
  },
  {
    file: "song.aac",
    label: "AAC in ADTS (.aac)",
    encode: ["-c:a", "aac", "-b:a", "128k", "-f", "adts", "-write_id3v2", "1"],
    codec: "aac",
    lossless: false,
    browser: true,
    readsTags: true,
  },
  {
    file: "song.alac",
    label: "ALAC in MP4 (.alac)",
    encode: ["-c:a", "alac", "-f", "ipod"],
    codec: "alac",
    lossless: true,
    browser: false,
    readsTags: true,
  },
  {
    file: "vorbis.ogg",
    label: "Vorbis in Ogg (.ogg)",
    encode: ["-c:a", "libvorbis"],
    codec: "vorbis",
    lossless: false,
    browser: true,
    readsTags: true,
  },
  {
    file: "flac.ogg",
    label: "FLAC in Ogg (.ogg)",
    encode: ["-c:a", "flac"],
    codec: "flac",
    lossless: true,
    browser: true,
    readsTags: false,
  },
  {
    file: "opus.ogg",
    label: "Opus in Ogg (.ogg)",
    encode: ["-c:a", "libopus"],
    codec: "opus",
    lossless: false,
    browser: true,
    readsTags: true,
  },
  {
    file: "song.opus",
    label: "Opus in Ogg (.opus)",
    encode: ["-c:a", "libopus"],
    codec: "opus",
    lossless: false,
    browser: true,
    readsTags: true,
  },
  {
    file: "vorbis.oga",
    label: "Vorbis in Ogg (.oga)",
    encode: ["-c:a", "libvorbis"],
    codec: "vorbis",
    lossless: false,
    browser: true,
    readsTags: true,
  },
  {
    file: "s16.wav",
    label: "16-bit PCM in WAV (.wav)",
    encode: ["-c:a", "pcm_s16le"],
    codec: "pcm",
    lossless: true,
    browser: true,
    readsTags: true,
  },
  {
    file: "s24.wav",
    label: "24-bit PCM in WAV (.wav)",
    encode: ["-c:a", "pcm_s24le"],
    codec: "pcm",
    lossless: true,
    browser: true,
    readsTags: true,
  },
  {
    file: "song.aiff",
    label: "PCM in AIFF (.aiff)",
    encode: ["-c:a", "pcm_s16be", "-write_id3v2", "1"],
    codec: "pcm",
    lossless: true,
    browser: false,
    readsTags: true,
  },
  {
    file: "song.aif",
    label: "PCM in AIFF (.aif)",
    encode: ["-c:a", "pcm_s16be", "-f", "aiff", "-write_id3v2", "1"],
    codec: "pcm",
    lossless: true,
    browser: false,
    readsTags: true,
  },
  {
    file: "song.wma",
    label: "WMA (.wma)",
    encode: ["-c:a", "wmav2", "-b:a", "128k"],
    codec: "wma",
    lossless: false,
    browser: false,
    readsTags: true,
  },
];

/** A song of the Formats album, which holds one song per format in table order. */
export interface FormatSong {
  readonly format: AudioFormat;
  /** `NN <file>`, numbered from `01`, so the folder lists in table order. */
  readonly name: string;
  /** The format's label. */
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly track: number;
}

/** The Formats album: by `Verify Media`, one song per format, tracks numbered in table order. */
export const FORMATS_ALBUM: ReadonlyArray<FormatSong> = AUDIO_FORMATS.map((format, index) => ({
  format,
  name: `${String(index + 1).padStart(2, "0")} ${format.file}`,
  title: format.label,
  artist: "Verify Media",
  album: "Formats",
  track: index + 1,
}));

/**
 * The title a scan gives `song`: its title tag, or its file name without the extension when the
 * tag reader reads no tags from its format.
 */
export const scannedTitle = (song: FormatSong): string =>
  song.format.readsTags ? song.title : song.name.slice(0, song.name.lastIndexOf("."));

/**
 * Writes `song` to `folder/<name>`: `seconds` of a sine tone in its format, with its title,
 * artist, album, and track number tags.
 */
export const writeAudioFormat = (
  folder: string,
  song: FormatSong,
  seconds: number,
): Promise<void> =>
  writeSong(join(folder, song.name), {
    seconds,
    encode: song.format.encode,
    tags: { title: song.title, artist: song.artist, album: song.album, track: String(song.track) },
  });

if (import.meta.main) {
  const folder = process.argv[2];

  if (folder === undefined) {
    process.stderr.write("usage: node audio-formats.ts <folder>\n");
    process.exitCode = 2;
  } else {
    await Promise.all(FORMATS_ALBUM.map((song) => writeAudioFormat(folder, song, 30)));
  }
}
