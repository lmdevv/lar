import { Schema } from "effect";

import { ordinaryKinds, segmentSources } from "../segments";

const fields = {
  startMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  endMs: Schema.Int.check(Schema.isGreaterThan(0)),
  confidence: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  source: Schema.Literals(segmentSources),
};

/** An interval on one cut of a movie or episode. Only credits can end the story. */
export const MediaSegment = Schema.Union([
  Schema.Struct({ ...fields, kind: Schema.Literal("credits"), final: Schema.Boolean }),
  Schema.Struct({ ...fields, kind: Schema.Literals(ordinaryKinds) }),
]).check(Schema.makeFilter((segment) => segment.startMs < segment.endMs));

/** A valid interval before checking its end against the file's duration. */
export type MediaSegment = typeof MediaSegment.Type;
