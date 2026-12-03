import { describe, expect, it } from "vitest";

import { QUARTER_HEIGHT, TILE_HEIGHT, TILE_WIDTH, cubeUnder } from "./cube-lattice";
import type { Cube } from "./cube-lattice";

const ROW_HEIGHT = TILE_HEIGHT / 2;

const expectCube = (cube: Cube, x: number, y: number): void => {
  expect(cube.x).toBeCloseTo(x);
  expect(cube.y).toBeCloseTo(y);
};

describe("cubeUnder", () => {
  it("finds the cube whose top face holds the point", () => {
    const middle = -QUARTER_HEIGHT;

    expectCube(cubeUnder(0, middle), 0, 0);
    expectCube(cubeUnder(20, middle), 0, 0);
    expectCube(cubeUnder(0, middle + 11), 0, 0);
    expectCube(cubeUnder(0, middle - 11), 0, 0);
  });

  it("finds cubes of the row set half a cube across", () => {
    expectCube(cubeUnder(TILE_WIDTH / 2, ROW_HEIGHT - QUARTER_HEIGHT), TILE_WIDTH / 2, ROW_HEIGHT);
    expectCube(cubeUnder(TILE_WIDTH * 3.5 + 4, ROW_HEIGHT - 12), TILE_WIDTH * 3.5, ROW_HEIGHT);
  });

  it("finds the same cube one pattern repeat away", () => {
    const near = cubeUnder(30, 40);
    const far = cubeUnder(30 + TILE_WIDTH * 7, 40 + TILE_HEIGHT * 3);

    expectCube(far, near.x + TILE_WIDTH * 7, near.y + TILE_HEIGHT * 3);
  });

  it("names a cube above the first row", () => {
    expectCube(
      cubeUnder(TILE_WIDTH / 2, -ROW_HEIGHT - QUARTER_HEIGHT),
      TILE_WIDTH / 2,
      -ROW_HEIGHT,
    );
  });
});
