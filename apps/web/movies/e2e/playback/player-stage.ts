import { join } from "node:path";

import type { PlaybackMode } from "@lar-media/contracts/models/playback";
import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

import { createLibrary, removeLibrary, titlesByName } from "../stack/libraries";
import type { TitleId } from "../stack/libraries";
import { buildMediaService, startMediaService } from "../stack/media-service";
import type { MediaService } from "../stack/media-service";
import { createPerson, moviesPath, signIn, signInClient } from "../stack/people";
import type { Client } from "../stack/people";
import type { StackEnv } from "../stack/stack-env";
import { recordStreams } from "./negotiated-streams";
import type { NegotiatedStream } from "./negotiated-streams";
import {
  encodeClip,
  expectPlayingPast,
  firstFrameMs,
  movieNfo,
  offline,
  writeText,
} from "./playback-stack";
import type { ClipSpec } from "./playback-stack";

/** How long a player suite's setup may take to encode its clips, scan them, and sign in. */
export const SETUP_TIMEOUT_MS = 240_000;

/** The films the player suites play, by what each one exercises. */
export const MOVIES = {
  direct: "Lighthouse Keeper",
  remux: "Signal Box",
  audio: "Night Ferry",
  transcode: "Glass Harbor",
  /** HEVC long enough that a seek near its end lands past what its stream produced. */
  long: "Tide Clock",
  missing: "Lost Reel",
  pictures: "Paper Lantern",
} as const;

type Movie = (typeof MOVIES)[keyof typeof MOVIES];

/** The name of the player's audio, subtitles, and quality popover, and of its button. */
export const TRACKS = "Audio, subtitles, and quality";

/** Longer than the player's controls stay up with no pointer move or key press. */
export const IDLE_MS = 4_000;

/** Whether the player's controls show on `target`. */
export const controlsShown = (target: Page): Promise<boolean> =>
  target.locator('[data-slot="player-controls"]').evaluate((element) => {
    const { opacity } = getComputedStyle(element);

    return opacity === "1";
  });

const SRT = `1
00:00:00,500 --> 00:01:00,000
The lighthouse keeper climbs the stairs.

2
00:01:00,500 --> 00:02:00,000
The lamp turns all night.
`;

const VOBSUB = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "media",
  "src",
  "testing",
  "fixtures",
  "vobsub.mkv",
);

interface Film {
  readonly extension: string;
  readonly clip: ClipSpec;
  /** An English SubRip file beside the clip. */
  readonly srt?: string;
}

const FILMS: Readonly<Record<Movie, Film>> = {
  [MOVIES.direct]: {
    extension: "mp4",
    clip: {
      seconds: 120,
      video: "h264",
      audio: [
        { codec: "aac", language: "eng" },
        { codec: "aac", language: "fra" },
      ],
    },
    srt: SRT,
  },
  [MOVIES.remux]: {
    extension: "ts",
    clip: { seconds: 120, video: "h264", audio: [{ codec: "aac", language: "eng" }] },
  },
  [MOVIES.audio]: {
    extension: "mkv",
    clip: { seconds: 60, video: "h264", audio: [{ codec: "ac3", language: "eng" }] },
  },
  [MOVIES.transcode]: {
    extension: "mkv",
    clip: { seconds: 120, video: "hevc", audio: [{ codec: "aac", language: "eng" }] },
  },
  [MOVIES.long]: {
    extension: "mkv",
    clip: {
      seconds: 300,
      video: "hevc",
      size: "320x180",
      audio: [{ codec: "aac", language: "eng" }],
    },
  },
  [MOVIES.pictures]: {
    extension: "mkv",
    clip: {
      seconds: 30,
      video: "h264",
      size: "1280x720",
      audio: [{ codec: "aac", language: "eng" }],
      subtitles: { file: VOBSUB, language: "eng" },
    },
  },
  [MOVIES.missing]: {
    extension: "mp4",
    clip: { seconds: 10, video: "h264", audio: [{ codec: "aac", language: "eng" }] },
  },
};

/** Encodes `name` into a folder of its own under `films`, with its NFO and any SubRip file. */
export const writeFilm = async (films: string, name: Movie): Promise<void> => {
  const folder = join(films, `${name} (2021)`);
  const { extension, clip, srt } = FILMS[name];

  await Promise.all([
    encodeClip(join(folder, `${name} (2021).${extension}`), clip),
    ...(srt === undefined ? [] : [writeText(join(folder, `${name} (2021).en.srt`), srt)]),
    writeText(join(folder, "movie.nfo"), movieNfo(name, 2021)),
  ]);
};

/** A library to scan: its name, which gets a suffix of the run's own, and its one folder. */
interface LibraryFolder {
  readonly name: string;
  readonly folder: string;
}

/** What one player suite's serial tests share. */
export interface PlayerStage {
  readonly media: MediaService;
  /** The admin who owns the libraries and is signed in on `page`. */
  readonly owner: Client;
  readonly page: Page;
  /** Each stream `page` negotiated, in order. */
  readonly streams: ReadonlyArray<NegotiatedStream>;
  /**
   * The id of the title scanned as `name`.
   *
   * @throws When no library scanned it.
   */
  readonly titleId: (name: string) => TitleId;
  /** Plays `name` from its start on `page`, expects a stream in `mode`, and notes its first frame. */
  readonly playFromStart: (name: string, mode: PlaybackMode) => Promise<void>;
  /** Notes the first frames on the test, then closes `page`, the libraries, and the service. */
  readonly close: () => Promise<void>;
}

/**
 * Starts a media service over `workspace`, scans each of `libraries` as a new admin, and signs
 * that admin in on a page of its own.
 */
export const openPlayerStage = async (
  stack: StackEnv,
  browser: Browser,
  workspace: string,
  libraries: ReadonlyArray<LibraryFolder>,
): Promise<PlayerStage> => {
  buildMediaService();

  const media = await startMediaService(offline(stack), [workspace]);
  const owner = await signInClient(stack, await createPerson(stack, "admin"));
  const { platform } = owner;
  const run = Date.now().toString(36);

  const ids = await Promise.all(
    libraries.map(({ name, folder }) =>
      createLibrary(platform, { name: `${name} ${run}`, folders: [folder] }),
    ),
  );

  const scanned = await Promise.all(ids.map((id) => titlesByName(platform, id)));
  const titles = new Map<string, TitleId>();

  for (const byName of scanned) byName.forEach((id, name) => titles.set(name, id));

  const context = await browser.newContext();
  const page = await context.newPage();
  const streams = recordStreams(page);
  const firstFrames: Array<{ readonly mode: string; readonly ms: number }> = [];

  await signIn(page, owner.person);

  const titleId = (name: string): TitleId => {
    const id = titles.get(name);

    if (id === undefined) throw new Error(`${name} was not scanned`);

    return id;
  };

  return {
    media,
    owner,
    page,
    streams,
    titleId,
    playFromStart: async (name, mode) => {
      const before = streams.length;

      await page.goto(moviesPath(`/watch/${titleId(name)}?start=0`));
      await expectPlayingPast(page, 0.5);
      await expect.poll(() => streams.slice(before).at(-1)?.mode).toBe(mode);
      firstFrames.push({ mode, ms: await firstFrameMs(page) });
    },
    close: async () => {
      test.info().annotations.push({
        type: "first-frame",
        description: firstFrames.map(({ mode, ms }) => `${mode} ${String(ms)} ms`).join(", "),
      });

      console.log(`First frame by mode: ${JSON.stringify(firstFrames)}`);
      await context.close();
      await Promise.all(ids.map((libraryId) => removeLibrary(platform, libraryId)));
      await platform.dispose();
      await media.stop();
    },
  };
};
