import { MediaFileId as FileId } from "@lar-media/contracts/ids";
import { subtitleProvider, expectCue } from "./subtitle-provider";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { devices, expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";

import { createLibrary, removeLibrary, titlesByName, waitForScan } from "../stack/libraries";
import type { LibraryId, TitleId } from "../stack/libraries";
import { buildMediaService, startMediaService } from "../stack/media-service";
import type { MediaService } from "../stack/media-service";
import {
  NO_STACK,
  createPerson,
  moviesPath,
  reachableStack,
  signIn,
  signInClient,
  signedInPage,
} from "../stack/people";
import type { Client } from "../stack/people";
import { expectAboveTrigger } from "../menu-geometry";
import { recordStreams, refuseNextNegotiation } from "./negotiated-streams";
import type { NegotiatedStream } from "./negotiated-streams";
import {
  capture,
  encodeClip,
  episodeNfo,
  expectPlayingPast,
  expectPositionNear,
  movieNfo,
  offline,
  revealControls,
  showNfo,
  videoState,
  writeText,
} from "./playback-stack";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const SETUP_TIMEOUT_MS = 240_000;

const run = Date.now().toString(36);

const MOVIE = "Tidewater";

const SHOW = "Ebb Tide";

const TRACKS = "Audio, subtitles, and quality";

const SRT = `1
00:00:00,500 --> 00:00:10,000
The tide turns.
`;

const SUBTITLE_LANGUAGES = [
  "en",
  "fr",
  "de",
  "es",
  "it",
  "pt",
  "nl",
  "sv",
  "no",
  "da",
  "fi",
  "pl",
  "cs",
  "hu",
  "el",
  "tr",
  "ru",
  "uk",
  "ar",
  "he",
  "fa",
  "hin",
  "ja",
  "ko",
  "zh",
  "th",
  "vi",
  "id",
  "ro",
  "bg",
  "hr",
  "sr",
] as const;

let workspace = "";

let media: MediaService | undefined;

let provider: Awaited<ReturnType<typeof subtitleProvider>>;

let owner: Client;

let context: BrowserContext;

let page: Page;

let streams: ReadonlyArray<NegotiatedStream> = [];

let movieId: TitleId;

let showId: TitleId;

type MediaFileId = Awaited<
  ReturnType<Client["platform"]["movies"]["titles"]["versions"]>
>[number]["id"];

const files = new Map<string, MediaFileId>();

const libraries: Array<LibraryId> = [];

test.beforeAll(async ({ browser }) => {
  if (stack === null) return;

  test.setTimeout(SETUP_TIMEOUT_MS);
  workspace = await mkdtemp(join(tmpdir(), "media-web-versions-"));

  const films = join(workspace, "Films");
  const film = join(films, `${MOVIE} (2021)`);
  const shows = join(workspace, "Shows");
  const season = join(shows, `${SHOW} (2020)`, "Season 01");

  await Promise.all([
    encodeClip(join(film, `${MOVIE} (2021) {edition-Standard}.mp4`), {
      seconds: 60,
      video: "h264",
      audio: [{ codec: "aac", language: "eng" }],
    }),
    encodeClip(join(film, `${MOVIE} (2021) {edition-Remastered}.mkv`), {
      seconds: 60,
      video: "h264",
      size: "1280x720",
      audio: [{ codec: "aac", language: "eng" }],
    }),
    writeText(join(film, "movie.nfo"), movieNfo(MOVIE, 2021)),
    writeText(join(shows, `${SHOW} (2020)`, "tvshow.nfo"), showNfo(SHOW, 2020)),
    encodeClip(join(season, `${SHOW} - S01E01.mp4`), {
      seconds: 20,
      video: "h264",
      audio: [{ codec: "aac", language: "eng" }],
    }),
    encodeClip(join(season, `${SHOW} - S01E01 - 720p.mkv`), {
      seconds: 20,
      video: "h264",
      size: "1280x720",
      audio: [{ codec: "aac", language: "eng" }],
    }),
    writeText(join(season, `${SHOW} - S01E01.nfo`), episodeNfo(1, 1, "Neap")),
    ...SUBTITLE_LANGUAGES.map(async (language) =>
      writeText(join(season, `${SHOW} - S01E01.${language}.srt`), SRT),
    ),
  ]);

  const clip = join(season, `${SHOW} - S01E01.mp4`);
  const showFolder = join(shows, `${SHOW} (2020)`);
  await mkdir(join(showFolder, "Interviews"));
  await mkdir(join(season, "Featurettes"));
  await mkdir(join(showFolder, "Specials"));
  await Promise.all([
    copyFile(clip, join(film, "Preview-trailer.mp4")),
    copyFile(clip, join(film, "Preview-sample.mp4")),
    copyFile(clip, join(showFolder, "Interviews", "Cast interview.mp4")),
    copyFile(clip, join(season, "Featurettes", "On set.mp4")),
    copyFile(clip, join(showFolder, "Specials", "01 Reunion.mp4")),
  ]);

  buildMediaService();
  provider = await subtitleProvider();
  media = await startMediaService(offline(stack), [workspace], {
    ...provider.env,
    DATA_DIR: join(workspace, "data"),
  });
  owner = await signInClient(stack, await createPerson(stack, "admin"));

  const { platform } = owner;

  const [filmsId, showsId] = await Promise.all([
    createLibrary(platform, { name: `Versions films ${run}`, folders: [films] }),
    createLibrary(platform, { name: `Versions shows ${run}`, folders: [shows] }),
  ]);

  libraries.push(filmsId, showsId);

  const movie = (await titlesByName(platform, filmsId)).get(MOVIE);
  const show = (await titlesByName(platform, showsId)).get(SHOW);

  if (movie === undefined || show === undefined) throw new Error("The clips were not scanned");
  movieId = movie;
  showId = show;

  const versions = await platform.movies.titles.versions({ titleId: movieId });

  for (const version of versions) files.set(version.versionName ?? "", version.id);

  context = await browser.newContext();
  page = await context.newPage();
  streams = recordStreams(page);
  await signIn(page, owner.person);
});

test.afterAll(async () => {
  if (stack === null) return;

  await context.close();
  await Promise.all(libraries.map((libraryId) => removeLibrary(owner.platform, libraryId)));
  await owner.platform.dispose();
  await media?.stop();
  provider.close();
  await rm(workspace, { recursive: true, force: true });
});

/** The version of the film this person started last, as the core remembers it. */
const sessionFile = async (): Promise<MediaFileId | undefined> =>
  (await owner.platform.movies.titles.versions({ titleId: movieId })).find(
    (version) => version.lastPlayed,
  )?.id;

const fileOf = (edition: string): MediaFileId => {
  const id = files.get(edition);

  if (id === undefined) throw new Error(`The film has no ${edition} edition`);

  return id;
};

const firstEpisode = async () => {
  const {
    page: [episode],
  } = await owner.platform.movies.titles.episodes({
    titleId: showId,
    seasonNumber: 1,
    paginationOpts: { numItems: 10, cursor: null },
  });

  if (episode === undefined) throw new Error("The show has no episodes");

  return episode.id;
};

const versionGroup = (target: Page) =>
  target.getByRole("dialog", { name: TRACKS }).getByRole("radiogroup", { name: "Version" });

test("a title with two versions offers them beside Play, which plays the chosen one", async () => {
  await page.goto(moviesPath(`/title/${movieId}`));

  const select = page.getByRole("button", { name: "Version" });

  await expect(select).toContainText("Standard");
  await select.click();
  await expect(page.getByRole("menuitemradio")).toHaveCount(2);
  await capture(page, "05-04-version-select");
  await page.getByRole("menuitemradio", { name: /^Remastered/u }).click();
  await expect(select).toContainText("Remastered");

  const before = streams.length;

  await page.getByRole("link", { name: "Play", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`version=${fileOf("Remastered")}`, "u"));
  await expectPlayingPast(page, 0.5);
  await expect
    .poll(() => streams.slice(before).at(-1))
    .toMatchObject({ mode: "remux", height: 720 });
  await expect.poll(sessionFile).toBe(fileOf("Remastered"));
});

test("the player switches versions in place, keeping the position and the pause", async () => {
  await expectPlayingPast(page, 3);
  await page.getByTestId("player").press("k");
  await expect.poll(async () => (await videoState(page)).paused).toBe(true);

  const position = (await videoState(page)).currentTime;
  const before = streams.length;

  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await capture(page, "07-02c-versions");
  await versionGroup(page)
    .getByRole("radio", { name: /^Standard/u })
    .click();

  await expect
    .poll(() => streams.slice(before).at(-1))
    .toMatchObject({ mode: "direct", height: 360 });
  await expect.poll(sessionFile).toBe(fileOf("Standard"));
  await expectPositionNear(page, position, 0.5);
  expect((await videoState(page)).paused).toBe(true);
  // The switch saves where the old version stopped, not the detached element's 0.
  await expect
    .poll(async () => (await owner.platform.movies.titles.get({ titleId: movieId })).progress)
    .toMatchObject({ positionMs: expect.closeTo(position * 1000, -3) });

  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await expect(versionGroup(page).getByRole("radio", { name: /^Standard/u })).toBeChecked();
  await page.keyboard.press("Escape");

  await page.getByTestId("player").press("k");
  await expectPlayingPast(page, position + 0.5);

  const playingAt = (await videoState(page)).currentTime;

  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await versionGroup(page)
    .getByRole("radio", { name: /^Remastered/u })
    .click();
  await expect.poll(sessionFile).toBe(fileOf("Remastered"));
  await expectPlayingPast(page, playingAt);
});

test("a version the service cannot stream gives way to the one that played", async () => {
  await expectPlayingPast(page, 1);

  const position = (await videoState(page)).currentTime;
  const url = page.url();

  await refuseNextNegotiation(page);
  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await versionGroup(page)
    .getByRole("radio", { name: /^Standard/u })
    .click();

  await expect(page.getByText("This version couldn't play")).toBeVisible();
  await expect.poll(sessionFile).toBe(fileOf("Remastered"));
  await expectPlayingPast(page, position);
  expect(page.url()).toBe(url);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("the person's last version comes back on the title page and in a plain play", async () => {
  await page.goto(moviesPath(`/title/${movieId}`));
  await expect(page.getByRole("button", { name: "Version" })).toContainText("Remastered");

  const before = streams.length;

  await page.goto(moviesPath(`/watch/${movieId}?start=0`));
  await expectPlayingPast(page, 0.5);
  await expect.poll(() => streams.slice(before).at(-1)?.height).toBe(720);
  await expect.poll(sessionFile).toBe(fileOf("Remastered"));
});

test("an episode with two files offers both, on the show's page and in the player", async () => {
  await page.goto(moviesPath(`/title/${showId}`));

  const select = page.getByRole("button", { name: "Version" });

  await expect(select).toContainText("SD H.264");
  await select.click();
  await expect(page.getByRole("menuitemradio", { name: /^720p/u })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto(moviesPath(`/watch/${showId}?episodeId=${await firstEpisode()}&start=0`));
  await expectPlayingPast(page, 0.5);
  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await expect(versionGroup(page).getByRole("radio")).toHaveCount(2);
});

test("four columns and thirty-two subtitles stay inside a short full screen and a phone", async ({
  browser,
}) => {
  const episode = await firstEpisode();

  const size = page.viewportSize();

  try {
    await page.setViewportSize({ width: 1280, height: 400 });
    await page.goto(moviesPath(`/watch/${showId}?episodeId=${episode}&start=0`));
    await expectPlayingPast(page, 0.5);
    await page.getByTestId("player").press("k");
    await page.getByTestId("player").press("f");
    await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
    await revealControls(page);

    const trigger = page.getByRole("button", { name: TRACKS });

    // Opened from the keyboard, so Escape gives the trigger its focus back.
    await trigger.focus();
    await page.keyboard.press("Enter");

    const menu = page.getByRole("dialog", { name: TRACKS });

    await expect(
      menu.getByRole("radiogroup", { name: "Subtitles" }).getByRole("radio"),
    ).toHaveCount(33);
    expect(
      await menu.evaluate((popup) => document.fullscreenElement?.contains(popup) ?? false),
    ).toBe(true);
    await expectAboveTrigger(page, menu, trigger);

    await Promise.all(
      ["Version", "Audio", "Subtitles", "Quality"].map(async (heading) =>
        expect(
          menu.locator('[data-slot="track-column-heading"]', { hasText: heading }),
        ).toBeInViewport({ ratio: 1 }),
      ),
    );

    const subtitles = menu.getByRole("radiogroup", { name: "Subtitles" }).getByRole("radio");

    await subtitles.first().focus();
    await page.keyboard.press("ArrowUp");
    await expect(subtitles.last()).toBeFocused();
    await expect(subtitles.last()).toBeChecked();
    await expect(subtitles.last()).toBeInViewport({ ratio: 1 });
    await expect(
      menu.locator('[data-slot="track-column-heading"]', { hasText: "Subtitles" }),
    ).toBeInViewport({ ratio: 1 });
    await capture(page, "07-02d-many-subtitles");

    await page.keyboard.press("Shift+C");
    await expect(subtitles.first()).toBeChecked();
    await expect(subtitles.first()).toBeInViewport({ ratio: 1 });

    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(page.getByTestId("player")).toBeVisible();
    expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  } finally {
    await page.evaluate(async () => {
      if (document.fullscreenElement !== null) await document.exitFullscreen();
    });

    if (size !== null) await page.setViewportSize(size);
  }

  const handset = await signedInPage(browser, owner.person, { ...devices["iPhone 13 landscape"] });
  const phone = handset.context();

  try {
    await handset.goto(moviesPath(`/watch/${showId}?episodeId=${episode}&start=0`));
    await expectPlayingPast(handset, 0.5);
    await handset.getByTestId("player-video").tap();

    const pill = handset
      .getByRole("button")
      .filter({ has: handset.locator("svg.lucide-captions") });

    await pill.tap();

    const phoneMenu = handset.getByRole("dialog", { name: TRACKS });

    await expect(phoneMenu).toBeVisible();
    await expect(phoneMenu).toBeInViewport({ ratio: 1 });
    await handset.setViewportSize(devices["iPhone 13"].viewport);
    await expect
      .poll(async () => (await phoneMenu.boundingBox())?.y ?? -1)
      .toBeGreaterThanOrEqual(0);
    await expect(phoneMenu).toBeInViewport({ ratio: 1 });
    await phoneMenu.getByRole("button", { name: "Find subtitles" }).tap();
    await expect(phoneMenu.getByRole("textbox", { name: "Language", exact: true })).toBeVisible();
    await capture(handset, "subtitle-player-phone");
    await phoneMenu.getByRole("button", { name: "Back to tracks" }).tap();
    await expect(phoneMenu.getByRole("radiogroup", { name: "Subtitles" })).toBeVisible();
  } finally {
    await phone.close();
  }
});

const originals = async () => {
  const directory = join(workspace, "Films", `${MOVIE} (2021)`);

  return Promise.all(
    (await readdir(directory)).toSorted().map(async (name) => [
      name,
      createHash("sha256")
        .update(await readFile(join(directory, name)))
        .digest("hex"),
    ]),
  );
};

test("OpenSubtitles searches on demand, plays one edition and enforces live grants", async ({
  browser,
}) => {
  if (stack === null) return;
  test.setTimeout(120_000);
  const before = await originals();
  const edition = fileOf("Remastered");
  const fileId = FileId.make(edition);
  const [libraryId] = libraries;

  if (libraryId === undefined) throw new Error("No film library");
  const viewer = await signInClient(stack, await createPerson(stack, "viewer", "member"));

  const grant = {
    resource: { type: "library", id: libraryId },
    principal: {
      kind: "user",
      userId: (await viewer.platform.core.auth.sessions.current()).userId,
    },
  } as const;

  const list = () => owner.platform.movies.files.subtitles({ fileId: edition });
  const search = { fileId };
  const match = { fileId, providerId: 1042 };
  await page.goto(moviesPath(`/title/${movieId}`));
  const version = page.getByRole("button", { name: "Version" });
  await version.click();
  await page.getByRole("menuitemradio", { name: /^Remastered/u }).click();
  await page.getByRole("button", { name: "Find subtitles" }).click();
  await expect(page.getByRole("dialog", { name: "Find subtitles" })).toBeVisible();
  expect(provider.requests).toEqual([]);
  await page.keyboard.press("Escape");
  await page.goto(moviesPath(`/watch/${movieId}?version=${edition}&start=0`));
  await expectPlayingPast(page, 0.5);
  expect(provider.requests).toEqual([]);
  await expect(viewer.media.run("subtitles.search", search)).rejects.toHaveProperty(
    "_tag",
    "NotFound",
  );
  expect(provider.requests).toEqual([]);
  await owner.platform.core.permissions.grants.set({ ...grant, level: "view" });
  const other = await signedInPage(browser, viewer.person);

  try {
    await other.goto(moviesPath(`/watch/${movieId}?version=${edition}&start=0`));
    await expectPlayingPast(other, 0.5);
    await revealControls(page);
    const trigger = page.getByRole("button", { name: TRACKS });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const find = page.getByRole("button", { name: "Find subtitles" });
    const back = page.getByRole("button", { name: "Back to tracks" });
    await find.focus();
    await page.keyboard.press("Enter");
    await expect(back).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(find).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(back).toBeFocused();
    expect(provider.requests).toEqual([]);
    const language = page.getByRole("textbox", { name: "Language", exact: true });
    await language.fill("en");
    await language.press("Enter");
    await expect(page.getByText(/Shoreline.srt/u)).toBeVisible();
    await capture(page, "subtitle-results");
    await page.getByRole("button", { name: /Shoreline\.srt/u }).click();
    await expectCue(page);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: TRACKS })).toHaveCount(0);
    await expectCue(page);
    await capture(page, "subtitle-playing");

    const movieSearch =
      /^languages=en&moviehash=[0-9a-f]{16}&query=tidewater&type=movie&year=2021$/u;

    expect(provider.requests).toEqual([
      expect.stringMatching(movieSearch),
      expect.stringMatching(movieSearch),
      "download 1042",
      "cue without key",
    ]);
    expect(
      await other
        .getByTestId("player-video")
        .evaluate(
          (video) =>
            video instanceof HTMLVideoElement &&
            Array.from(video.textTracks).every((track) => track.mode === "disabled"),
        ),
    ).toBe(true);
    await expect(other.getByTestId("subtitle-cue")).toHaveCount(0);
    const saved = await owner.media.run("subtitles.download", match);
    expect(provider.requests).toHaveLength(4);
    expect((await list()).tracks).toEqual([saved]);
    expect(
      (await owner.platform.movies.files.subtitles({ fileId: fileOf("Standard") })).tracks,
    ).toEqual([]);
    await owner.platform.core.libraries.scan({ libraryId });
    await waitForScan(owner.platform, libraryId);
    expect((await list()).tracks).toEqual([saved]);
    await expect(viewer.media.run("subtitles.download", match)).rejects.toHaveProperty(
      "_tag",
      "Forbidden",
    );
    await expect(
      viewer.media.run("subtitles.remove", { fileId, id: saved.id }),
    ).rejects.toHaveProperty("_tag", "Forbidden");
    await expect(
      viewer.media.run("subtitles.search", { fileId, language: "zz" }),
    ).rejects.toHaveProperty("_tag", "Forbidden");
    await expect(
      owner.media.run("subtitles.search", { fileId, language: "zz" }),
    ).rejects.toHaveProperty("_tag", "RateLimited");
    await other.reload();
    await expectPlayingPast(other, 0.5);
    await revealControls(other);
    await other.getByRole("button", { name: TRACKS }).click();
    await expect(other.getByRole("button", { name: "Find subtitles" })).toHaveCount(0);
    await expect(other.getByRole("button", { name: "Edit segments" })).toHaveCount(0);
    const group = other.getByRole("radiogroup", { name: "Subtitles" });
    await group.getByRole("radio").last().click();
    await expectCue(other);
    await capture(other, "subtitle-viewer");
    await other.goto(moviesPath(`/title/${movieId}`));
    await expect(other.getByRole("button", { name: "Find subtitles" })).toHaveCount(0);
    await owner.platform.core.permissions.grants.remove(grant);
    await expect(viewer.media.run("subtitles.search", search)).rejects.toHaveProperty(
      "_tag",
      "NotFound",
    );
    await page.goto(moviesPath(`/title/${showId}`));
    const episodeButton = page.getByRole("button", { name: "Find subtitles for Neap" });
    await episodeButton.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "All languages", exact: true }).click();
    await expect(page.getByText(/Shoreline.srt/u)).toBeVisible();
    expect(provider.requests.at(-1)).toMatch(
      /^episode_number=1&(?:moviehash=[0-9a-f]{16}&)?query=ebb\+tide&season_number=1&type=episode$/u,
    );
    await capture(page, "subtitle-episode");
    await page.keyboard.press("Escape");
    await expect(episodeButton).toBeFocused();

    const phone = await signedInPage(browser, owner.person, { ...devices["iPhone 13"] });

    try {
      await phone.goto(moviesPath(`/title/${showId}`));
      await phone.getByRole("button", { name: "Find subtitles for Neap" }).tap();
      await phone.getByRole("button", { name: "All languages", exact: true }).tap();
      await expect(phone.getByText(/Shoreline.srt/u)).toBeVisible();
      await expect(phone).toHaveURL(new RegExp(`/title/${showId}`, "u"));
      await capture(phone, "subtitle-phone");
    } finally {
      await phone.context().close();
    }

    await owner.platform.core.permissions.grants.set({ ...grant, level: "edit" });

    const [episode] = await owner.platform.movies.titles.versions({
      titleId: showId,
      episodeId: await firstEpisode(),
    });

    if (episode === undefined) throw new Error("No episode edition");
    const otherFile = { fileId: FileId.make(episode.id) };
    await expect(viewer.media.run("subtitles.search", otherFile)).rejects.toHaveProperty(
      "_tag",
      "NotFound",
    );

    // An editor can remove a track on another edition while the provider is still responding.
    provider.beforeCue(async () => {
      await owner.media.run("subtitles.remove", { fileId, id: saved.id });
      await owner.platform.core.permissions.grants.remove(grant);
    });
    const standard = fileOf("Standard");
    await expect(
      viewer.media.run("subtitles.download", { ...match, fileId: FileId.make(standard) }),
    ).rejects.toHaveProperty("_tag", "NotFound");
    expect((await list()).tracks).toEqual([]);
    expect((await owner.platform.movies.files.subtitles({ fileId: standard })).tracks).toEqual([]);
    expect(await readdir(join(workspace, "data", "downloaded-subtitles"))).toEqual([]);
    expect(await originals()).toEqual(before);
  } finally {
    await other.context().close();
    await viewer.platform.dispose();
  }
});

test("a video playlist plays the movie after the episode and stops there", async () => {
  if (stack === null) return;

  test.setTimeout(100_000);
  await page.goto(moviesPath("/my-list"));
  await page.getByText("Playlists", { exact: true }).click();

  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });

  await button("New playlist").focus();
  await page.keyboard.press("Enter");
  await page.getByLabel("Name", { exact: true }).fill("Weekend");
  await page.getByLabel("Description").fill("Watch together");
  await button("Create").click();
  await button("Edit playlist").click();
  await page.getByLabel("Name", { exact: true }).fill("Double bill");
  await button("Save").click();
  await expect(page.getByRole("heading", { name: "Double bill" })).toBeVisible();
  const guest = await createPerson(stack, "guest", "member");
  await button("Share").click();
  await button("Share with household").click();
  await button("Stop household sharing").click();
  const viewer = button(`viewer for ${guest.username}`);
  const editor = button(`collaborator for ${guest.username}`);
  await viewer.click();
  await expect(viewer).toHaveAttribute("aria-pressed", "true");
  await editor.click();
  await expect(viewer).toHaveAttribute("aria-pressed", "false");
  await expect(editor).toHaveAttribute("aria-pressed", "true");
  await editor.click();
  await expect(editor).toHaveAttribute("aria-pressed", "false");
  await button("Add videos").click();
  const search = page.getByLabel("Find a movie or show");
  await search.fill(MOVIE);
  await button(/^Add Tidewater/u).click();
  await expect(page.getByRole("link", { name: MOVIE })).toBeVisible();
  await search.fill(SHOW);
  await button(/^Browse Ebb Tide/u).click();
  await button("Season 1").click();
  await button("Add 1. Neap").click();
  await button("Move entry 2 up").click();
  const entries = page.getByRole("list").getByRole("link");
  await expect(entries.first()).toContainText("Neap");
  await button("Add videos").click();
  await capture(page, "playlist-order");
  await entries.first().click();
  await expectPlayingPast(page, 0.5);
  await page.keyboard.press("Space");
  await expect.poll(async () => (await videoState(page)).paused).toBe(true);
  await page.keyboard.press("Space");
  await expectPlayingPast(page, 1);
  await page.locator("video").evaluate((video) => {
    if (video instanceof HTMLVideoElement) video.currentTime = video.duration - 1;
  });
  await expect(page.getByRole("region", { name: "Up next in playlist" })).toContainText(MOVIE);
  await capture(page, "playlist-next");
  await expect(page).toHaveURL(new RegExp(`/watch/${movieId}\\?`, "u"), { timeout: 25_000 });
  await expectPlayingPast(page, 1);
  await revealControls(page);
  await capture(page, "playlist-movie");
  await page.locator("video").evaluate((video) => {
    if (video instanceof HTMLVideoElement) video.currentTime = video.duration - 1;
  });
  await expect.poll(async () => (await videoState(page)).paused).toBe(true);
  await expect(page.locator('[data-slot="next-episode"]')).toHaveCount(0);
  await page.goto(moviesPath("/playlists"));
  await button(/Double bill/u).click();
  await button("Remove entry 1").click();
  await expect(button("Remove entry 2")).toHaveCount(0);
  await button("Edit playlist").click();
  await button("Delete playlist").click();
  await button("Confirm deletion").click();
  await expect(button(/Double bill/u)).toHaveCount(0);
});

test("local extras follow the parent grant, survive scans and leave progress alone", async () => {
  if (stack === null) return;
  test.setTimeout(120_000);
  const { platform } = owner;
  const { extras, history, titles, play } = platform.movies;
  const mediaFiles = await originals();
  const paginationOpts = { numItems: 50, cursor: null };
  const film = { titleId: movieId };
  const show = { titleId: showId };
  const [libraryId] = libraries;
  const [trailer] = (await extras.list({ ...film, paginationOpts })).page;

  if (!libraryId || !trailer) throw new Error("Missing trailer");
  const target = { ...film, fileId: trailer.fileId };
  expect((await extras.list({ ...film, paginationOpts })).page.map((item) => item.kind)).toEqual([
    "trailer",
  ]);
  expect((await titles.get(film)).versions).toHaveLength(2);
  expect(
    (await extras.list({ ...show, paginationOpts })).page.map((item) => item.kind).toSorted(),
  ).toEqual(["featurette", "interview"]);
  expect(
    (await extras.list({ ...show, seasonNumber: 1, paginationOpts })).page.map(
      (item) => item.title,
    ),
  ).toEqual(["On set"]);
  expect(
    (
      await titles.episodes({
        ...show,
        seasonNumber: 0,
        paginationOpts: { numItems: 5, cursor: null },
      })
    ).page,
  ).toHaveLength(1);

  const interview = (await extras.list({ ...show, paginationOpts })).page.find(
    (item) => item.kind === "interview",
  );

  if (!interview) throw new Error("Missing interview");
  await extras.edit({ ...show, fileId: interview.fileId, order: -1 });
  const season = { ...show, seasonNumber: 1 };
  const first = await extras.list({ ...season, paginationOpts: { numItems: 1, cursor: null } });
  expect(first.page).toEqual([]);
  expect(first.isDone).toBe(false);

  const second = await extras.list({
    ...season,
    paginationOpts: { numItems: 1, cursor: first.continueCursor },
  });

  expect(second.page.map((item) => item.title)).toEqual(["On set"]);
  await expect(play.start({ ...target, ...show })).rejects.toHaveProperty("_tag", "NotFound");

  const viewer = await signInClient(stack, await createPerson(stack, "viewer", "member"));

  const grant = {
    resource: { type: "library", id: libraryId },
    principal: {
      kind: "user",
      userId: (await viewer.platform.core.auth.sessions.current()).userId,
    },
  } as const;

  const member = viewer.platform.movies;

  try {
    await expect(member.extras.list({ ...film, paginationOpts })).rejects.toHaveProperty(
      "_tag",
      "NotFound",
    );
    await platform.core.permissions.grants.set({ ...grant, level: "view" });
    expect((await member.extras.list({ ...film, paginationOpts })).page[0]?.canEdit).toBe(false);
    await expect(member.extras.edit({ ...target, hidden: true })).rejects.toHaveProperty(
      "_tag",
      "Forbidden",
    );
    const start = await member.play.start(target);
    expect(start.resumePositionMs).toBe(0);
    expect(
      await member.play.report({
        fileId: target.fileId,
        playbackId: start.playbackId,
        startedAt: start.startedAt,
        event: "tick",
        positionMs: 10000,
        durationMs: 20000,
        viewing: { watchedMs: 10000, session: false, utcOffsetMinutes: 0 },
      }),
    ).toEqual({ applied: false, watched: false });
    const now = Date.now();
    expect(
      await member.play.reportOffline({
        fileId: target.fileId,
        positionMs: 20000,
        durationMs: 20000,
        playedAt: now,
        sentAt: now,
      }),
    ).toEqual({ applied: false, watched: false });
    expect(await member.history.continueWatching()).toEqual([]);
    expect((await member.history.viewings({ paginationOpts })).page).toEqual([]);
    await extras.edit({ ...target, title: "First look", kind: "short", order: 5, hidden: true });
    await platform.core.libraries.scan({ libraryId, mode: "full" });
    await waitForScan(platform, libraryId);
    expect((await member.extras.list({ ...film, paginationOpts })).page).toEqual([]);
    await expect(member.play.start(target)).rejects.toHaveProperty("_tag", "NotFound");
    expect((await extras.list({ ...film, paginationOpts })).page).toEqual([
      { ...trailer, title: "First look", kind: "short", order: 5, hidden: true },
    ]);
    await page.goto(moviesPath(`/title/${movieId}`));
    const edit = page.getByRole("button", { name: "Edit First look" });
    await edit.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "Edit extra" })).toBeVisible();
    await capture(page, "edit-extra");
    await page.keyboard.press("Escape");
    await expect(edit).toBeFocused();
    await edit.click();
    await page.getByRole("button", { name: "Restore" }).click();
    const link = page.getByRole("link", { name: "First look" });
    await expect(link).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Edit extra" })).toHaveCount(0);
    await edit.click();
    await page.getByLabel("Title", { exact: true }).fill("Opening night");
    await page.getByLabel("Order", { exact: true }).fill("2");
    await page.getByRole("button", { name: "Kind", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Trailer" }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const restored = page.getByRole("link", { name: "Opening night" });
    await expect(restored).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Edit extra" })).toHaveCount(0);
    await restored.scrollIntoViewIfNeeded();
    await capture(page, "movie-extra");

    const progress = async () => ({
      movie: (await titles.get(film)).progress,
      next: (await titles.get(show)).nextEpisode,
      resume: await history.continueWatching(),
    });

    const before = await progress();
    await restored.click();
    await expectPlayingPast(page, 9.5);
    await page.keyboard.press("Space");
    await expect.poll(async () => (await videoState(page)).paused).toBe(true);
    await capture(page, "extra-halfway");
    await page.goto(moviesPath(`/title/${showId}`));
    const featurette = page.getByRole("link", { name: "On set" });
    await expect(page.getByRole("link", { name: "Cast interview" })).toBeVisible();
    await featurette.scrollIntoViewIfNeeded();
    await capture(page, "show-extras");
    await featurette.click();
    await expectPlayingPast(page, 1);
    await page.goBack();
    await expect(featurette).toBeVisible();
    expect(await progress()).toEqual(before);
    expect(await originals()).toEqual(mediaFiles);
    const seasonPicker = page.getByRole("button", { name: "Season", exact: true });
    await expect(page.getByRole("region", { name: "Season 1 extras" })).toContainText("On set");
    await seasonPicker.click();
    await page.getByRole("menuitemradio", { name: /Specials|Season 0/u }).click();
    await expect(page.getByRole("region", { name: "Extras", exact: true })).toContainText("On set");
    await expect(page.getByRole("region", { name: "Episodes" })).toContainText("Reunion");
    await capture(page, "specials-extras");
    await platform.core.permissions.grants.remove(grant);
    await expect(member.play.start(target)).rejects.toHaveProperty("_tag", "NotFound");
  } finally {
    await viewer.platform.dispose();
  }
});

test("only movie versions can start or follow Watch Together, even with a paused parent session", async () => {
  const { together } = owner.platform.core;

  const [extra] = (
    await owner.platform.movies.extras.list({
      titleId: movieId,
      paginationOpts: { numItems: 10, cursor: null },
    })
  ).page;

  if (!extra) throw new Error("No movie extra");

  const watch = (fileId: MediaFileId) => moviesPath(`/watch/${movieId}?version=${fileId}&start=0`);
  const start = page.getByRole("button", { name: "Watch together" });
  const panel = page.getByRole("region", { name: "Watching together" });

  const playExtra = async (url = watch(extra.fileId)) => {
    await page.goto(url);
    await expectPlayingPast(page, 1);
    await revealControls(page);
    await expect(page.getByText(extra.title, { exact: true }).first()).toBeVisible();
    await expect(start).toHaveCount(0);
    await expect(panel).toHaveCount(0);
  };

  // A link can retain the parent movie's playlist item when it names an extra.
  const { playlists } = owner.platform.movies;
  const playlist = await playlists.create({ name: "Movie and episode" });

  try {
    await playlists.add({ ...playlist, titleId: movieId });
    await playlists.add({ ...playlist, titleId: showId, seasonNumber: 1 });

    const { page: rows } = await playlists.items({
      ...playlist,
      paginationOpts: { numItems: 2, cursor: null },
    });

    const [movie, episode] = rows;

    if (!movie || !episode?.video) throw new Error("Missing playlist entries");

    await playExtra(`${watch(extra.fileId)}&playlistItem=${movie.itemId}`);
    await page.getByTestId("player-video").evaluate((video) => {
      if (video instanceof HTMLVideoElement) video.currentTime = video.duration - 1;
    });
    await expect.poll(async () => (await videoState(page)).paused).toBe(true);
    await expect(page.getByRole("region", { name: "Up next in playlist" })).toHaveCount(0);
    await capture(page, "extra-outside-playlist");
  } finally {
    await playlists.remove(playlist);
  }

  await page.goto(watch(fileOf("Standard")));
  await expectPlayingPast(page, 1);
  await revealControls(page);
  await start.click();

  try {
    await expect(page.getByLabel("Session link")).toContainText("/together#mt_");
    await page.getByRole("button", { name: "Start session" }).click();
    await expect(panel).toBeVisible();
    const current = () => together.get({ domain: "movies" });

    await expect.poll(current).toMatchObject({ state: "joined", clock: { status: "playing" } });
    await page.getByTestId("player").press("k");
    await expect.poll(current).toMatchObject({ state: "joined", clock: { status: "paused" } });
    const session = await current();

    if (session?.state !== "joined") throw new Error("Missing parent session");

    await playExtra();
    await capture(page, "extra-outside-session");
    expect(await current()).toMatchObject({ sessionId: session.sessionId, clock: session.clock });
    await page.goto(watch(fileOf("Remastered")));
    await expect(panel).toBeVisible();
    await expect.poll(async () => (await videoState(page)).readyState).toBeGreaterThan(1);
    await expect.poll(async () => (await videoState(page)).paused).toBe(true);
    await capture(page, "version-in-session");
  } finally {
    await together.leave({ domain: "movies" });
  }
});
