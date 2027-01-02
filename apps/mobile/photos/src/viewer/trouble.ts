/** What stops the open photo from being seen or played as it should, said at the foot of it. */
export interface Trouble {
  readonly text: string;
  /** Tries again, when that can help. */
  readonly retry: (() => void) | null;
}

/** What of the photo it is that has trouble, with what matters most to the person first. */
const PARTS = ["film", "clip", "picture", "full"] as const;

export type Part = (typeof PARTS)[number];

/** The troubles of the open photo. Each of its parts speaks for itself alone. */
export type Troubles = Readonly<Partial<Record<Part, Trouble>>>;

/** Hears how a part is doing: null for well. */
export type OnTrouble = (part: Part, trouble: Trouble | null) => void;

export const NO_TROUBLE: Troubles = {};

/** The troubles after one part said how it is doing. */
export const troublesAfter = (
  troubles: Troubles,
  part: Part,
  trouble: Trouble | null,
): Troubles => {
  if (trouble !== null) return { ...troubles, [part]: trouble };

  const { [part]: gone, ...rest } = troubles;

  return gone === undefined ? troubles : rest;
};

/** The one to say, as there is room for one. */
export const firstTrouble = (troubles: Troubles): Trouble | null =>
  PARTS.map((part) => troubles[part]).find((trouble) => trouble !== undefined) ?? null;
