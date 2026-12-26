/** What heif-info prints about the pictures of a HEIC or AVIF. Pure: that comes in as text. */

/** The colours a picture is in, by the numbers of ITU-T H.273. */
export interface HeifColour {
  readonly primaries: number;
  readonly transfer: number;
}

/** One picture a HEIC or AVIF lists, which may be in many tiles. */
export interface HeifPicture {
  /** Whether it is the one a viewer shows. */
  readonly primary: boolean;
  /** What its numbers say of its colours; null when it has a colour profile, or says nothing. */
  readonly colour: HeifColour | null;
}

/** The start of what is said of one picture: `image: 4032x3024 (id=49), primary`. */
const PICTURE = /^image: \d+x\d+ \(id=\d+\)(, primary)?.*$/gmu;

const colourOf = (said: string): HeifColour | null => {
  const primaries = /^ +colour primaries: (\d+)/mu.exec(said)?.[1];
  const transfer = /^ +transfer characteristics: (\d+)/mu.exec(said)?.[1];

  // A profile outranks the numbers, which are listed after it.
  return !/^ +color profile: nclx$/mu.test(said) ||
    primaries === undefined ||
    transfer === undefined
    ? null
    : { primaries: Number(primaries), transfer: Number(transfer) };
};

/** The pictures heif-info listed in `output`, in the order heif-dec numbers them. */
export const heifPicturesOf = (output: string): ReadonlyArray<HeifPicture> => {
  const starts = [...output.matchAll(PICTURE)];

  return starts.map((start, index) => ({
    primary: start[1] !== undefined,
    colour: colourOf(output.slice(start.index, starts[index + 1]?.index)),
  }));
};
