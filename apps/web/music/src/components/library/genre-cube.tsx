import { Artwork } from "./artwork";

/**
 * The three faces the eye sees, each a square of half the cube's width skewed into place, as the
 * Lar mark is drawn.
 */
const FACES = [
  { name: "left", at: "top-1/4 left-[6.7%]", matrix: "matrix(.866,.5,0,1,0,0)", shade: 0.1 },
  { name: "right", at: "top-1/2 left-1/2", matrix: "matrix(.866,-.5,0,1,0,0)", shade: 0.32 },
  { name: "top", at: "top-1/4 left-[6.7%]", matrix: "matrix(.866,-.5,.866,.5,0,0)", shade: 0 },
] as const;

/**
 * A genre as a cube of its covers, one to a face. One or two covers wrap around it, and a genre
 * with none takes the colors of its name. Decorative: the name beside it says what it is.
 */
export function GenreCube({
  name,
  covers,
}: {
  readonly name: string;
  readonly covers: ReadonlyArray<string>;
}) {
  return (
    <span aria-hidden className="relative block aspect-square w-full">
      {/* Shows as a dark crease where two faces meet, in place of a hairline of the page. */}
      <span className="absolute inset-0 bg-black [clip-path:polygon(50%_1%,92%_25.5%,92%_74.5%,50%_99%,8%_74.5%,8%_25.5%)]" />
      {FACES.map((face, index) => (
        <Artwork
          key={face.name}
          url={covers[index % Math.max(covers.length, 1)] ?? null}
          seed={name}
          className={`absolute! size-[50.3%] origin-top-left rounded-none ${face.at}`}
          style={{ transform: face.matrix }}
        >
          <span className="absolute inset-0 bg-black" style={{ opacity: face.shade }} />
        </Artwork>
      ))}
    </span>
  );
}
