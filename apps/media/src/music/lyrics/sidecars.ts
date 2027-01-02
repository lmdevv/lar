import { basename, dirname } from "node:path";

import {
  type Lang,
  LocalLyricOrigin,
  type LocalLyricSet,
  type LyricsFormat,
  parseLang,
} from "@lar-media/contracts/models/music";

import { extensionOf, isAudioFile } from "../audio-format.ts";
import type { WalkedFile } from "../music-files.ts";
import type { ParsedLyricSet } from "./lyric-body.ts";

const FORMATS: ReadonlyMap<string, LyricsFormat> = new Map([
  ["lrc", "lrc"],
  ["elrc", "elrc"],
  ["ttml", "ttml"],
  ["vtt", "vtt"],
  ["srt", "srt"],
  ["txt", "txt"],
  ["yaml", "lyricsfile"],
  ["yml", "lyricsfile"],
]);

const LYRICSFILE_INFIX = /\.lyricsfile$/iu;

const PRIMARY_LANG = /^[a-z]{2}$/u;

const NAME_LANG = /^[a-z]{2}(?:-([A-Z][a-z]{3}))?(?:-([A-Z]{2}|\d{3}))?$/u;

const LANGUAGES = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });

const SCRIPTS = new Intl.DisplayNames(["en"], { type: "script", fallback: "none" });

const REGIONS = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

const nameLang = (suffix: string): Lang | null => {
  const [rawPrimary = ""] = suffix.split(/[-_]/u);
  const primary = rawPrimary.toLowerCase();

  if (!PRIMARY_LANG.test(primary) || LANGUAGES.of(primary) === undefined) return null;
  const lang = parseLang(suffix);
  const subtags = lang === null ? null : NAME_LANG.exec(lang);

  if (subtags === null) return null;
  const [, script, region] = subtags;

  return (script === undefined || SCRIPTS.of(script) !== undefined) &&
    (region === undefined || REGIONS.of(region) !== undefined)
    ? lang
    : null;
};

/** True when a file name has a lyric file extension. */
export const isLyricsSidecar = (name: string): boolean => FORMATS.has(extensionOf(name));

/** One lyric file found for a song. */
export interface LyricsSidecar {
  readonly file: WalkedFile;
  readonly format: LyricsFormat;
  /** The language its name carries (`Song.de.lrc`), or null for the song's own name. */
  readonly lang: Lang | null;
}

const withoutExtension = (name: string): string => name.slice(0, name.lastIndexOf("."));

const stemOf = (name: string, format: LyricsFormat): string => {
  const stem = withoutExtension(name);

  return format === "lyricsfile" ? stem.replace(LYRICSFILE_INFIX, "") : stem;
};

/**
 * Matches songs to their lyric files from the files a library walk found (paths relative to the
 * library, `/`-separated). A name that is exactly another song's name belongs to that song, so
 * `Song.en.lrc` is the lyrics of `Song.en.mp3` when that file exists, not English lyrics of
 * `Song.mp3`.
 *
 * @returns A lookup from a song's relative path to its lyric files, its own name first.
 */
export const lyricsSidecarMatcher = (
  walked: ReadonlyArray<WalkedFile>,
): ((audioPath: string) => ReadonlyArray<LyricsSidecar>) => {
  const songs = new Set<string>();

  const sidecars = new Map<
    string,
    Array<{ readonly file: WalkedFile; readonly format: LyricsFormat; readonly stem: string }>
  >();

  for (const file of walked) {
    const name = basename(file.relativePath);
    const folder = dirname(file.relativePath);
    const format = FORMATS.get(extensionOf(name));

    if (isAudioFile(name)) songs.add(`${folder}/${withoutExtension(name)}`);

    if (format === undefined) continue;
    const stem = stemOf(name, format);

    for (let end = stem.indexOf("."); ; end = stem.indexOf(".", end + 1)) {
      const key = `${folder}/${end === -1 ? stem : stem.slice(0, end)}`;
      const named = sidecars.get(key) ?? [];

      named.push({ file, format, stem });
      sidecars.set(key, named);

      if (end === -1) break;
    }
  }

  return (audioPath) => {
    const folder = dirname(audioPath);
    const song = withoutExtension(basename(audioPath));

    return (sidecars.get(`${folder}/${song}`) ?? [])
      .flatMap(({ file, format, stem }): ReadonlyArray<LyricsSidecar> => {
        if (stem === song) return [{ file, format, lang: null }];

        if (songs.has(`${folder}/${stem}`)) return [];
        const lang = nameLang(stem.slice(song.length + 1));

        return lang === null ? [] : [{ file, format, lang }];
      })
      .toSorted(
        (a, b) =>
          Number(a.lang !== null) - Number(b.lang !== null) ||
          a.file.relativePath.localeCompare(b.file.relativePath),
      );
  };
};

/**
 * Identifies one version of a song's lyric files, `name:size:mtime` for each joined by `/`
 * (which no file name holds). An empty string means the song has none. A song whose stored key
 * differs from the current one has its lyrics read again.
 */
export const lyricsFilesKey = (sidecars: ReadonlyArray<LyricsSidecar>): string =>
  sidecars
    .map(({ file }) => `${basename(file.relativePath)}:${file.size}:${Math.trunc(file.mtimeMs)}`)
    .toSorted()
    .join("/");

/** One lyric file and the sets read from it. */
export interface ReadSidecar {
  readonly sidecar: LyricsSidecar;
  readonly sets: ReadonlyArray<ParsedLyricSet>;
}

const primaryOf = (lang: Lang): string => lang.split("-")[0] ?? lang;

/**
 * A song's own lyric sets from its lyric files and tags, files first. A file named with a
 * language is a translation when the song has main lyrics, from a file under its own name or
 * from a tag, in another known language. Beside main lyrics in the same language, or in none,
 * it is main lyrics too, and the reader picks between them.
 */
export const localLyricSets = (
  read: ReadonlyArray<ReadSidecar>,
  embedded: ReadonlyArray<LocalLyricSet>,
): ReadonlyArray<LocalLyricSet> => {
  const mainLanguages = new Set(
    [
      ...embedded,
      ...read.flatMap(({ sidecar, sets }) => (sidecar.lang === null ? sets : [])),
    ].flatMap((set) => (set.kind === "main" && set.lang !== null ? [primaryOf(set.lang)] : [])),
  );

  const translates = (lang: Lang): boolean =>
    [...mainLanguages].some((main) => main !== primaryOf(lang));

  const fromFiles = read.flatMap(({ sidecar, sets }) => {
    const origin = LocalLyricOrigin.cases.Sidecar.make({
      fileName: basename(sidecar.file.relativePath),
      format: sidecar.format,
    });

    return sets.map((set): LocalLyricSet => ({
      kind:
        set.kind === "main" && sidecar.lang !== null && translates(sidecar.lang)
          ? "translation"
          : set.kind,
      lang: set.kind === "main" ? (sidecar.lang ?? set.lang) : set.lang,
      origin,
      body: set.body,
    }));
  });

  return [...fromFiles, ...embedded];
};
