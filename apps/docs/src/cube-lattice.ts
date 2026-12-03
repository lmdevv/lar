/**
 * The lattice of isometric cubes the landing page's field is drawn on, in the field's own units.
 * A cube is named by the point where its three visible faces meet.
 */

const HALF_WIDTH = 25.03;

/** A quarter of a cube's height: how far the middle of a cube's top face sits above the cube. */
export const QUARTER_HEIGHT = 14.45;

/** The width of one repeat of the pattern, which is the distance between cubes in a row. */
export const TILE_WIDTH = 51.96;

/** The height of one repeat of the pattern: a row of cubes and the row set half a cube across. */
export const TILE_HEIGHT = 90;

const ROW_HEIGHT = TILE_HEIGHT / 2;

/** A cube of the lattice. */
export interface Cube {
  readonly x: number;
  readonly y: number;
}

/** The cubes one repeat of the pattern draws, so that tiling it leaves no gap. */
export const TILE_CUBES: ReadonlyArray<Cube> = [
  { x: 0, y: 0 },
  { x: TILE_WIDTH, y: 0 },
  { x: TILE_WIDTH / 2, y: ROW_HEIGHT },
  { x: 0, y: TILE_HEIGHT },
  { x: TILE_WIDTH, y: TILE_HEIGHT },
];

/** The corners of a cube's top face, as an SVG polygon's `points`. */
export const topFace = ({ x, y }: Cube): string =>
  `${x},${y} ${x - HALF_WIDTH},${y - QUARTER_HEIGHT} ${x},${y - 2 * QUARTER_HEIGHT} ${x + HALF_WIDTH},${y - QUARTER_HEIGHT}`;

/** The corners of a cube's right face, as an SVG polygon's `points`. */
export const rightFace = ({ x, y }: Cube): string =>
  `${x},${y} ${x + HALF_WIDTH},${y - QUARTER_HEIGHT} ${x + HALF_WIDTH},${y + QUARTER_HEIGHT} ${x},${y + 2 * QUARTER_HEIGHT}`;

/** The corners of a cube's left face, as an SVG polygon's `points`. */
export const leftFace = ({ x, y }: Cube): string =>
  `${x},${y} ${x},${y + 2 * QUARTER_HEIGHT} ${x - HALF_WIDTH},${y + QUARTER_HEIGHT} ${x - HALF_WIDTH},${y - QUARTER_HEIGHT}`;

const cubeInRow = (row: number, x: number): Cube => {
  const shift = Math.abs(row % 2) === 1 ? TILE_WIDTH / 2 : 0;

  return { x: Math.round((x - shift) / TILE_WIDTH) * TILE_WIDTH + shift, y: row * ROW_HEIGHT };
};

/** The cube whose top face has its middle nearest the point `x`, `y`. */
export const cubeUnder = (x: number, y: number): Cube => {
  const row = Math.round((y + QUARTER_HEIGHT) / ROW_HEIGHT);
  const distance = (cube: Cube): number => Math.hypot(cube.x - x, cube.y - QUARTER_HEIGHT - y);

  return [row - 1, row, row + 1]
    .map((each) => cubeInRow(each, x))
    .reduce((nearest, cube) => (distance(cube) < distance(nearest) ? cube : nearest));
};
