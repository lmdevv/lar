import { inspect } from "node:util";

import { ArtistId } from "@lar-media/contracts/ids";
import type { ArtistArtworkTarget } from "@lar-media/contracts/models/music";
import { Data, Effect } from "effect";
import { describe, expect, it } from "vitest";

import { LAR_TEST_TIMEOUT, runScoped } from "../testing/music-fixtures.ts";
import { USER_AGENT } from "../provider-http.ts";
import type * as ArtistArtworkClient from "./provider-client.ts";
import {
  fakeJpeg,
  fakePng,
  type FakeProviderReply,
  type FakeProviderRequest,
  fakeProviderServer,
  imageReply,
  jsonReply,
  makeTestClient,
  PRIVATE_HOST,
} from "./testing.ts";

const PORTRAIT_JPG = fakeJpeg(1000, 1000);

const BANNER_JPG = fakeJpeg(1920, 1080);

const WIDE_WIKIMEDIA_PNG = fakePng(1600, 900);

const TINY_PNG = fakePng(200, 200);

const target = (overrides: Partial<ArtistArtworkTarget> = {}): ArtistArtworkTarget => ({
  artistId: ArtistId.make("artist-1"),
  artistName: "Daft Punk",
  albums: ["Random Access Memories", "Discovery"],
  tracks: ["Get Lucky", "One More Time"],
  needsPortrait: true,
  needsCover: true,
  audioDbApiKey: null,
  fanartApiKey: null,
  ...overrides,
});

const deezerRoutes = (pictures: Readonly<Record<string, string>>) => ({
  "/deezer/search/artist": jsonReply(200, { data: [{ id: 27, name: "Daft Punk", ...pictures }] }),
  "/deezer/artist/27/albums": jsonReply(200, { data: [{ title: "Discovery" }] }),
  "/deezer/artist/27/top": jsonReply(200, { data: [] }),
});

const audioDbRoutes = (images: Readonly<Record<string, string>>) => ({
  "/audiodb/api/v1/json/123/search.php": jsonReply(200, {
    artists: [{ idArtist: "1", strArtist: "Daft Punk", ...images }],
  }),
  "/audiodb/api/v1/json/123/searchalbum.php": jsonReply(200, {
    album: [{ idArtist: "1", strAlbum: "Discovery" }],
  }),
});

const redirect = (location: string): FakeProviderReply => ({
  status: 302,
  body: "",
  headers: { location },
});

class AbortedBefore extends Data.TaggedError("AbortedBefore") {}

describe("ArtistArtworkClient", { timeout: LAR_TEST_TIMEOUT }, () => {
  const PORTRAIT_ONLY = target({ needsCover: false });

  const COVER_ONLY = target({ needsPortrait: false });

  /** Runs one lookup against providers that answer 404 wherever `routes` names no reply. */
  const lookUp = Effect.fnUntraced(function* (
    asked: ArtistArtworkTarget,
    routes: (
      baseUrl: string,
    ) => Readonly<
      Record<string, FakeProviderReply | ((request: FakeProviderRequest) => FakeProviderReply)>
    >,
    overrides: Partial<ArtistArtworkClient.Options> = {},
  ) {
    let table: ReturnType<typeof routes> = {};

    const server = yield* fakeProviderServer((request) => {
      const reply = table[request.path] ?? jsonReply(404, {});

      return "status" in reply ? reply : reply(request);
    });

    table = routes(server.url);
    const client = yield* makeTestClient(server.url, overrides);
    const again = client.lookup(asked, Effect.void);

    return {
      result: yield* again,
      again,
      paths: () => server.requests().map((request) => request.path),
      requests: server.requests,
    };
  });

  it("disambiguates Deezer candidates by catalog overlap and downloads TheAudioDB banner", () =>
    runScoped(
      Effect.gen(function* () {
        const { result, requests } = yield* lookUp(target(), (baseUrl) => ({
          "/deezer/search/artist": jsonReply(200, {
            data: [
              { id: 10, name: "Daft Punk", picture_xl: `${baseUrl}/img/wrong.jpg` },
              { id: 27, name: "Daft Punk", picture_xl: `${baseUrl}/img/daft-portrait.jpg` },
            ],
          }),
          "/deezer/artist/10/albums": jsonReply(200, { data: [{ title: "Unrelated Album" }] }),
          "/deezer/artist/10/top": jsonReply(200, { data: [{ title: "Unrelated Track" }] }),
          "/deezer/artist/27/albums": jsonReply(200, {
            data: [{ title: "Discovery (Remastered)" }],
          }),
          "/deezer/artist/27/top": jsonReply(200, { data: [{ title: "One More Time" }] }),
          "/img/daft-portrait.jpg": imageReply(PORTRAIT_JPG),
          "/audiodb/api/v1/json/123/search.php": jsonReply(200, {
            artists: [
              {
                idArtist: "111239",
                strArtist: "Daft Punk",
                strArtistFanart: `${baseUrl}/img/too-small.png`,
                strArtistWideThumb: `${baseUrl}/img/daft-banner.jpg`,
              },
            ],
          }),
          "/audiodb/api/v1/json/123/searchalbum.php": jsonReply(200, {
            album: [{ idArtist: "111239", strAlbum: "Random Access Memories" }],
          }),
          "/img/too-small.png": imageReply(TINY_PNG, "image/png"),
          "/img/daft-banner.jpg": imageReply(BANNER_JPG),
        }));

        expect(result.portrait?.provider).toBe("deezer");
        expect(result.portrait?.bytes).toEqual(PORTRAIT_JPG);
        expect(result.cover?.provider).toBe("theaudiodb");
        expect(result.cover?.bytes).toEqual(BANNER_JPG);
        expect(requests().every((req) => req.userAgent === USER_AGENT)).toBe(true);
      }),
    ));

  it("rejects Deezer placeholder silhouettes and falls back to MusicBrainz -> Wikidata -> Wikimedia Commons for both portrait and wide cover", () =>
    runScoped(
      Effect.gen(function* () {
        const mbid = "056e4f3e-d505-4dad-8ec1-d04f521cbb56";

        const { result } = yield* lookUp(target(), (baseUrl) => ({
          ...deezerRoutes({
            picture_xl:
              "https://e-cdns-images.dzcdn.net/images/artist//1000x1000-000000-80-0-0.jpg",
            picture_big:
              "https://e-cdns-images.dzcdn.net/images/artist/d41d8cd98f00b204e9800998ecf8427e/500x500.jpg",
          }),
          "/mb/ws/2/artist": jsonReply(200, { artists: [{ id: mbid, name: "Daft Punk" }] }),
          [`/mb/ws/2/artist/${mbid}`]: jsonReply(200, {
            id: mbid,
            name: "Daft Punk",
            relations: [
              { type: "wikidata", url: { resource: "https://www.wikidata.org/wiki/Q185828" } },
            ],
            "release-groups": [{ title: "Discovery" }],
          }),
          "/wd/wiki/Special:EntityData/Q185828.json": jsonReply(200, {
            entities: {
              Q185828: {
                claims: { P18: [{ mainsnak: { datavalue: { value: "Daft_Punk_Live.png" } } }] },
              },
            },
          }),
          "/wm/w/api.php": jsonReply(200, {
            query: {
              pages: {
                "123": {
                  imageinfo: [{ thumburl: `${baseUrl}/img/wikimedia-wide.png`, mime: "image/png" }],
                },
              },
            },
          }),
          "/img/wikimedia-wide.png": imageReply(WIDE_WIKIMEDIA_PNG, "image/png"),
          "/audiodb/api/v1/json/123/search.php": jsonReply(200, { artists: null }),
        }));

        expect(result.portrait?.provider).toBe("wikimedia");
        expect(result.portrait?.bytes).toEqual(WIDE_WIKIMEDIA_PNG);
        expect(result.cover?.provider).toBe("wikimedia");
        expect(result.cover?.bytes).toEqual(WIDE_WIKIMEDIA_PNG);
      }),
    ));

  it("uses optional Fanart.tv API key with corroborated MBID for cover banners", () =>
    runScoped(
      Effect.gen(function* () {
        const mbid = "056e4f3e-d505-4dad-8ec1-d04f521cbb56";
        const bestBanner = fakeJpeg(1920, 1080, 0xc2);

        const { result } = yield* lookUp(
          target({
            needsPortrait: false,
            needsCover: true,
            audioDbApiKey: "custom-adb",
            fanartApiKey: "fanart-secret",
          }),
          (baseUrl) => ({
            "/audiodb/api/v1/json/custom-adb/search.php": jsonReply(200, {
              artists: [{ idArtist: "1", strArtist: "Daft Punk", strMusicBrainzID: mbid }],
            }),
            "/audiodb/api/v1/json/custom-adb/searchalbum.php": jsonReply(200, {
              album: [{ idArtist: "1", strAlbum: "Discovery" }],
            }),
            [`/fanart/v3/music/${mbid}`]: (req) =>
              req.params["api_key"] === "fanart-secret"
                ? jsonReply(200, {
                    artistbackground: [
                      { url: `${baseUrl}/img/low-likes.jpg`, likes: "2" },
                      { url: `${baseUrl}/img/high-likes.jpg`, likes: "25" },
                    ],
                  })
                : jsonReply(404, {}),
            "/img/high-likes.jpg": imageReply(bestBanner),
            "/img/low-likes.jpg": imageReply(BANNER_JPG),
          }),
        );

        expect(result.portrait).toBeNull();
        expect(result.cover?.provider).toBe("fanarttv");
        expect(result.cover?.bytes).toEqual(bestBanner);
      }),
    ));

  it("reports ArtistArtworkUnavailable with Retry-After pause when providers rate-limit", () =>
    runScoped(
      Effect.gen(function* () {
        const { result } = yield* lookUp(PORTRAIT_ONLY, () => ({
          "/deezer/search/artist": jsonReply(429, { error: "quota" }, { "retry-after": "7" }),
        }));

        expect(result).toMatchObject({
          portrait: null,
          trouble: {
            _tag: "ArtistArtworkUnavailable",
            provider: "deezer",
            reason: "rate_limited",
            status: 429,
            pauseMs: 7000,
          },
        });
      }),
    ));

  it("stops immediately with zero further requests when before fails mid-lookup", () =>
    runScoped(
      Effect.gen(function* () {
        const server = yield* fakeProviderServer(() =>
          jsonReply(200, {
            data: [{ id: 27, name: "Daft Punk", picture_xl: "http://example.invalid/a.jpg" }],
          }),
        );

        const client = yield* makeTestClient(server.url);
        let calls = 0;

        const before = Effect.suspend(() => {
          calls += 1;

          return calls === 1 ? Effect.void : Effect.fail(new AbortedBefore());
        });

        const outcome = yield* Effect.result(
          client.lookup(target({ needsPortrait: true, needsCover: false }), before),
        );

        expect(outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "AbortedBefore" } });
        expect(server.requests().map((req) => req.path)).toEqual(["/deezer/search/artist"]);
      }),
    ));

  it("keeps a found portrait when the cover's provider is down, and says to try again", () =>
    runScoped(
      Effect.gen(function* () {
        const { result } = yield* lookUp(target(), (url) => ({
          ...deezerRoutes({ picture_xl: `${url}/portrait.jpg` }),
          "/portrait.jpg": imageReply(PORTRAIT_JPG),
          "/audiodb/api/v1/json/123/search.php": jsonReply(503, {}),
        }));

        expect(result.portrait?.bytes).toEqual(PORTRAIT_JPG);
        expect(result).toMatchObject({
          cover: null,
          trouble: { provider: "theaudiodb", reason: "server_error", status: 503 },
        });
      }),
    ));

  it("reports no trouble once another provider filled the slot", () =>
    runScoped(
      Effect.gen(function* () {
        const { result } = yield* lookUp(PORTRAIT_ONLY, (url) => ({
          "/deezer/search/artist": jsonReply(503, {}),
          ...audioDbRoutes({ strArtistThumb: `${url}/portrait.jpg` }),
          "/portrait.jpg": imageReply(PORTRAIT_JPG),
        }));

        expect(result.portrait?.provider).toBe("theaudiodb");
        expect(result.trouble).toBeNull();
      }),
    ));

  it("reads the errors Deezer sends with HTTP 200", () =>
    runScoped(
      Effect.gen(function* () {
        const cases = [
          [4, { _tag: "ArtistArtworkUnavailable", reason: "rate_limited" }],
          [700, { _tag: "ArtistArtworkUnavailable", reason: "server_error" }],
          [800, null],
          [500, { _tag: "ArtistArtworkMalformed", detail: "error code 500" }],
        ] as const;

        for (const [code, trouble] of cases) {
          const { result } = yield* lookUp(PORTRAIT_ONLY, () => ({
            "/deezer/search/artist": jsonReply(200, { error: { type: "E", message: "m", code } }),
          }));

          expect(result.portrait).toBeNull();

          if (trouble === null) expect(result.trouble).toBeNull();
          else expect(result.trouble).toMatchObject(trouble);
        }
      }),
    ));

  it("takes a refused key as no answer, and a refusal without one as trouble that may pass", () =>
    runScoped(
      Effect.gen(function* () {
        const { result: keyed } = yield* lookUp(COVER_ONLY, () => ({
          "/audiodb/api/v1/json/123/search.php": jsonReply(403, {}),
        }));

        const { result: open } = yield* lookUp(PORTRAIT_ONLY, () => ({
          "/deezer/search/artist": jsonReply(403, {}),
        }));

        expect(keyed.trouble).toBeNull();
        expect(open.trouble).toMatchObject({ provider: "deezer", reason: "rejected", status: 403 });
      }),
    ));

  it("tries the next image after one that is refused, not an image, or not public", () =>
    runScoped(
      Effect.gen(function* () {
        const { result, paths } = yield* lookUp(COVER_ONLY, (url) => ({
          ...audioDbRoutes({
            strArtistFanart: `${url}/gone.jpg`,
            strArtistWideThumb: `${url}/page.html`,
            strArtistFanart2: "http://127.0.0.1/banner.jpg",
            strArtistFanart3: `${url}/banner.jpg`,
          }),
          "/gone.jpg": jsonReply(403, {}),
          "/page.html": { status: 200, body: "<html>", contentType: "text/html" },
          "/banner.jpg": imageReply(BANNER_JPG),
        }));

        expect(result.cover?.bytes).toEqual(BANNER_JPG);
        expect(result.trouble).toBeNull();
        expect(paths().slice(-3)).toEqual(["/gone.jpg", "/page.html", "/banner.jpg"]);
      }),
    ));

  it("pauses the provider when an image answers 429", () =>
    runScoped(
      Effect.gen(function* () {
        const { result, again, paths } = yield* lookUp(COVER_ONLY, (url) => ({
          ...audioDbRoutes({
            strArtistFanart: `${url}/busy.jpg`,
            strArtistWideThumb: `${url}/banner.jpg`,
          }),
          "/busy.jpg": jsonReply(429, {}, { "retry-after": "20" }),
          "/banner.jpg": imageReply(BANNER_JPG),
        }));

        expect(result).toMatchObject({ cover: null, trouble: { status: 429, pauseMs: 20_000 } });

        // While it is paused, a lookup reports the pause at once instead of sleeping through it.
        const asked = paths().filter((path) => path.startsWith("/audiodb/")).length;

        expect(yield* again).toMatchObject({ trouble: { provider: "theaudiodb", status: 429 } });
        expect(paths().filter((path) => path.startsWith("/audiodb/"))).toHaveLength(asked);
      }),
    ));

  it("follows redirects to public hosts and none to a private address or another scheme", () =>
    runScoped(
      Effect.gen(function* () {
        const { result, paths } = yield* lookUp(COVER_ONLY, (url) => {
          const port = new URL(url).port;

          return {
            ...audioDbRoutes({
              strArtistFanart: `${url}/to-loopback`,
              strArtistWideThumb: `${url}/to-private`,
              strArtistFanart2: `${url}/to-file`,
              strArtistFanart3: `${url}/to-banner`,
            }),
            "/to-loopback": redirect(`http://127.0.0.1:${port}/secret.jpg`),
            "/to-private": redirect(`http://${PRIVATE_HOST}:${port}/secret.jpg`),
            "/to-file": redirect("file:///etc/passwd"),
            "/to-banner": redirect("/banner.jpg"),
            "/banner.jpg": imageReply(BANNER_JPG),
            "/secret.jpg": imageReply(BANNER_JPG),
          };
        });

        expect(result.cover?.bytes).toEqual(BANNER_JPG);
        expect(result.trouble).toBeNull();
        expect(paths()).not.toContain("/secret.jpg");
        expect(paths()).toContain("/banner.jpg");
      }),
    ));

  it("asks TheAudioDB for the library's own albums and matches them to the artist by id", () =>
    runScoped(
      Effect.gen(function* () {
        const { result, requests } = yield* lookUp(
          target({
            needsPortrait: false,
            albums: ["Greatest Hits", "Homework (Remastered)", "Discovery", "Alive", "Tron"],
          }),
          (url) => ({
            "/audiodb/api/v1/json/123/search.php": jsonReply(200, {
              artists: [
                { idArtist: "9", strArtist: "Daft Punk", strArtistFanart: `${url}/wrong.jpg` },
                { idArtist: "1", strArtist: "Daft Punk", strArtistFanart: `${url}/banner.jpg` },
              ],
            }),
            "/audiodb/api/v1/json/123/searchalbum.php": ({ params }) =>
              jsonReply(200, {
                album:
                  params["a"] === "Discovery" ? [{ idArtist: "1", strAlbum: "Discovery" }] : null,
              }),
            "/banner.jpg": imageReply(BANNER_JPG),
            "/wrong.jpg": imageReply(BANNER_JPG),
          }),
        );

        expect(result.cover?.provider).toBe("theaudiodb");
        expect(
          requests()
            .filter((request) => request.path.endsWith("searchalbum.php"))
            .map((request) => request.params["a"]),
        ).toEqual(["Homework", "Discovery"]);
        expect(requests().map((request) => request.path)).not.toContain("/wrong.jpg");
      }),
    ));

  it("keeps API keys out of what it reports about a failed request", () =>
    runScoped(
      Effect.gen(function* () {
        const { result } = yield* lookUp(
          target({ needsPortrait: false, audioDbApiKey: "key-secret" }),
          () => ({}),
          { audioDbBaseUrl: "http://unknown.test" },
        );

        expect(result.trouble).toMatchObject({ provider: "theaudiodb", reason: "network" });
        expect(inspect(result.trouble, { depth: 20 })).not.toContain("key-secret");
      }),
    ));
});
