import { Redacted, Result, Schema } from "effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { ClientDiagnosticsRequest, PlaybackDiagnostics } from "./diagnostics";

/** A batch as a player sends it over the wire, parsed as the media service parses its body. */
const decodeBatch = Schema.decodeUnknownResult(Schema.toCodecJson(ClientDiagnosticsRequest));

const encodeBatch = Schema.encodeSync(Schema.toCodecJson(ClientDiagnosticsRequest));

const PLAYBACK = "0f1e2d3c-4b5a-4968-8776-655443322110";

/** A batch with every music event, with `fields` in place of its own. */
const musicBatch = <Fields extends object>(fields: Fields) => ({
  token: "t1.k1.media.1.2.play.track.song1.s.p.u.s.mac",
  platform: "web",
  startId: PLAYBACK,
  events: [
    {
      ageMs: 0,
      observation: {
        _tag: "StartupEnded",
        positionSeconds: 0,
        durationMs: 840,
        endedBy: "playing",
        stages: { negotiatedMs: 310 },
      },
    },
    { ageMs: 10, observation: { _tag: "BufferingStarted", positionSeconds: 61 } },
    {
      ageMs: 20,
      observation: {
        _tag: "BufferingEnded",
        positionSeconds: 61,
        durationMs: 2300,
        endedBy: "playing",
      },
    },
    {
      ageMs: 30,
      observation: {
        _tag: "PlayerError",
        source: "mse",
        kind: "decode",
        detail: "PIPELINE_ERROR_DECODE",
        fatal: true,
      },
    },
    {
      ageMs: 40,
      observation: {
        _tag: "Recovery",
        action: "transcode",
        reason: "the original failed (decode)",
      },
    },
    { ageMs: 50, observation: { _tag: "TicketRenewal", trigger: "refused", renewed: true } },
    {
      ageMs: 55,
      observation: { _tag: "TicketRenewal", trigger: "due", renewed: false, abandoned: true },
    },
    { ageMs: 60, observation: { _tag: "Unplayable", reason: "failed" } },
    { ageMs: 70, observation: { _tag: "EventsDropped", count: 12 } },
  ],
  ...fields,
});

const decodeBatchText = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.toCodecJson(ClientDiagnosticsRequest)),
);

/** A batch of the one event whose JSON is `observation`, decoded from its JSON text. */
const one = (observation: string) =>
  decodeBatchText(
    `{"token":"t1.k1","platform":"web","events":[{"ageMs":0,"observation":${observation}}]}`,
  );

describe("music diagnostics", () => {
  it("takes a music player's batch: every music event, the start it continues, no buffered amount", () => {
    const sent = musicBatch({});
    const decoded = decodeBatch(sent);

    expect(Result.isSuccess(decoded)).toBe(true);

    if (Result.isFailure(decoded)) return;

    expect(decoded.success.startId).toBe(PLAYBACK);
    expect(decoded.success.events).toHaveLength(sent.events.length);

    // What the player sends is what the service reads back, the token kept out of sight.
    expect(Redacted.value(decoded.success.token)).toBe(sent.token);
    expect(encodeBatch(decoded.success)).toEqual(sent);
  });

  it("takes a start's first playback, which names no start", () => {
    const { startId: _, ...first } = musicBatch({});

    expect(Result.isSuccess(decodeBatch(first))).toBe(true);
  });

  it("takes any playback id a music ticket signs as the start", () => {
    fc.assert(
      fc.property(fc.uuid(), (id) => Result.isSuccess(decodeBatch(musicBatch({ startId: id })))),
    );
  });

  it("refuses a start that is no playback id, so no other text rides in it", () => {
    for (const startId of ["", "Song Title", "a".repeat(65), "p1&ticket=x", "/music/a.flac"]) {
      expect(Result.isFailure(decodeBatch(musicBatch({ startId }))), startId).toBe(true);
    }
  });

  it("refuses music events outside their closed sets", () => {
    expect(Result.isSuccess(one(JSON.stringify({ _tag: "Unplayable", reason: "refused" })))).toBe(
      true,
    );
    expect(
      Result.isFailure(
        one(JSON.stringify({ _tag: "TicketRenewal", trigger: "later", renewed: true })),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        one(
          JSON.stringify({
            _tag: "TicketRenewal",
            trigger: "due",
            renewed: false,
            abandoned: false,
          }),
        ),
      ),
    ).toBe(true);
    expect(Result.isFailure(one(JSON.stringify({ _tag: "Unplayable", reason: "skipped" })))).toBe(
      true,
    );
    expect(Result.isFailure(one(JSON.stringify({ _tag: "EventsDropped", count: 0 })))).toBe(true);
    expect(
      Result.isFailure(one(JSON.stringify({ _tag: "Recovery", action: "shrug", reason: "x" }))),
    ).toBe(true);
    expect(
      Result.isFailure(
        one(
          JSON.stringify({
            _tag: "PlayerError",
            source: "vlc",
            kind: "decode",
            detail: "",
            fatal: true,
          }),
        ),
      ),
    ).toBe(true);
  });

  it("names the app whose playback a timeline shows", () => {
    const timeline = {
      sessionId: PLAYBACK,
      firstSeenAt: 1,
      lastSeenAt: 2,
      platform: "ios",
      counts: {
        streams: 1,
        stalls: 0,
        stalledMs: 0,
        slowSegments: 0,
        failedRequests: 0,
        playerErrors: 0,
        recoveries: 0,
        slowFragments: 0,
        droppedFrames: 0,
      },
      drift: { status: "not-measured", reason: "A song has no picture" },
      missing: [],
      truncated: false,
      entries: [
        {
          at: 1,
          sessionId: PLAYBACK,
          source: "player",
          kind: "ticket-renewal",
          level: "INFO",
          streamId: null,
          summary: "Renewed",
          details: {},
        },
      ],
    };

    const decode = Schema.decodeUnknownResult(Schema.toCodecJson(PlaybackDiagnostics));

    expect(Result.isSuccess(decode({ ...timeline, app: "music" }))).toBe(true);
    expect(Result.isFailure(decode({ ...timeline, app: "account" }))).toBe(true);
  });
});
