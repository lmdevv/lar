import { PlaybackSessionId } from "@lar-media/contracts/ids";
import {
  PlaybackApiError,
  PlaybackSessionEnded,
  PlaybackTokenInvalid,
  TranscodeCapacityReached,
  TranscodeFailed,
} from "@lar-media/contracts/media-playback";
import { Forbidden, NotFound } from "@lar-media/contracts/errors";
import { TransportError } from "@lar-media/sdk/effect";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { DownloadStep, SERVER_UNAVAILABLE, afterDownloadFailure, failureLine } from "./failures";

describe("afterDownloadFailure", () => {
  it("fetches a new ticket for an expired or ended one, and waits out a busy server", () => {
    expect(
      afterDownloadFailure(new PlaybackTokenInvalid({ reason: "expired", message: "expired" })),
    ).toStrictEqual(DownloadStep.Refetch());
    expect(
      afterDownloadFailure(
        new PlaybackSessionEnded({ sessionId: PlaybackSessionId.make("session") }),
      ),
    ).toStrictEqual(DownloadStep.Refetch());
    expect(afterDownloadFailure(new TranscodeCapacityReached({ limit: 2 }))).toStrictEqual(
      DownloadStep.Wait(),
    );
  });

  it("stops with H19's line for what the viewer can only retry", () => {
    expect(
      afterDownloadFailure(
        new TransportError({ operation: "downloads.prepare", message: "offline", cause: null }),
      ),
    ).toStrictEqual(DownloadStep.Interrupt({ message: SERVER_UNAVAILABLE }));
    expect(
      afterDownloadFailure(new TranscodeFailed({ streamId: "k", mode: "remux", reason: "other" })),
    ).toStrictEqual(
      DownloadStep.Interrupt({ message: "Your server couldn't prepare this download." }),
    );
    expect(
      afterDownloadFailure(
        Schema.decodeSync(PlaybackApiError)({
          _tag: "TranscodeFailed",
          streamId: "k",
          mode: "remux",
          reason: "driver-reset",
        }),
      ),
    ).toStrictEqual(
      DownloadStep.Interrupt({ message: "Your server couldn't prepare this download." }),
    );
    expect(afterDownloadFailure(new NotFound({ message: "No such item" }))).toStrictEqual(
      DownloadStep.Interrupt({ message: "No such item" }),
    );
  });

  it("shows the core's refusal, and the server's line for what it would retry", () => {
    expect(failureLine(new Forbidden({ message: "Guests cannot download" }))).toBe(
      "Guests cannot download",
    );
    expect(failureLine(new TranscodeCapacityReached({ limit: 2 }))).toBe(SERVER_UNAVAILABLE);
    expect(failureLine("broken")).toBe("Download stopped. Try again.");
  });
});
