import type { HeldAnswer } from "@lar-media/sdk/react";
import { Option, Schema } from "effect";

const MONTHS = "photos.timeline.months";

const PAGE = "photos.timeline.page";

/**
 * The queries a launch saves for the next one to show at once: the server's setup and who is
 * signed in, which decide the phase, and the timeline's months and photos, of which
 * {@link chooseSaved} keeps the newest.
 */
export const SAVED_QUERIES = [
  "core.server.info",
  "core.auth.sessions.current",
  MONTHS,
  PAGE,
] as const;

/** At least how many photos a launch has to show: more than any screen holds at its smallest tiles. */
const SAVED_PHOTOS = 200;

const TIMELINE = "timeline";

const parse = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      shelf: Schema.String,
      month: Schema.optionalKey(Schema.String),
      paginationOpts: Schema.optionalKey(
        Schema.Struct({
          cursor: Schema.NullOr(Schema.String),
          endCursor: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
);

const readMonths = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ month: Schema.String, count: Schema.Finite })),
);

/** What an answer of the timeline is of: its months, or the first page of one of them. */
const partOf = ({ query, args }: HeldAnswer): "months" | { readonly month: string } | null => {
  const asked = Option.getOrNull(parse(args));

  if (asked?.shelf !== TIMELINE) return null;

  if (query === MONTHS) return "months";

  const { month, paginationOpts } = asked;

  return month !== undefined &&
    paginationOpts?.cursor === null &&
    paginationOpts.endCursor === undefined
    ? { month }
    : null;
};

/** The newest months that hold {@link SAVED_PHOTOS} photos together. */
const newestMonths = (answer: HeldAnswer | undefined): ReadonlySet<string> => {
  const newest = new Set<string>();
  let photos = 0;

  for (const { month, count } of Option.getOrElse(readMonths(answer?.value), () => [])) {
    if (photos >= SAVED_PHOTOS) break;

    newest.add(month);
    photos += count;
  }

  return newest;
};

/**
 * Of the timeline's answers, keeps the months and the first page of the newest ones, which is what
 * a launch opens on. The archive's and the trash's, and what a person scrolled to, are not saved.
 */
export const chooseSaved = <Answer extends HeldAnswer>(
  answers: ReadonlyArray<Answer>,
): ReadonlyArray<Answer> => {
  const parts = new Map(
    answers.flatMap((answer) =>
      answer.query === MONTHS || answer.query === PAGE ? [[answer, partOf(answer)] as const] : [],
    ),
  );

  const months = answers.find((answer) => parts.get(answer) === "months");
  const newest = newestMonths(months);

  return answers.filter((answer) => {
    const part = parts.get(answer);

    if (part === undefined || part === "months") return true;

    return part !== null && (months === undefined || newest.has(part.month));
  });
};
