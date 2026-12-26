import type { CDPSession, Page } from "@playwright/test";

/** Where a finger touches the page. */
export type Point = readonly [x: number, y: number];

/** Fingers, moved by the browser's own input so holds, drags, and scrolls are real ones. */
export const fingerOn = async (page: Page) => {
  const session: CDPSession = await page.context().newCDPSession(page);

  const send = (type: "touchStart" | "touchMove" | "touchEnd", points: ReadonlyArray<Point>) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map(([x, y], id) => ({ x, y, id })),
    });

  const move = (x: number, y: number) => send("touchMove", [[x, y]]);

  return {
    down: (x: number, y: number) => send("touchStart", [[x, y]]),
    /** Puts a second finger down beside the first. */
    both: (first: Point, second: Point) => send("touchStart", [first, second]),
    move,
    up: () => send("touchEnd", []),
    /** Moves two fingers apart or together over the page, and lifts them. */
    pinch: async (from: readonly [Point, Point], to: readonly [Point, Point]): Promise<void> => {
      const between = ([fromX, fromY]: Point, [toX, toY]: Point): Point => [
        (fromX + toX) / 2,
        (fromY + toY) / 2,
      ];

      await send("touchStart", from);
      await send("touchMove", [between(from[0], to[0]), between(from[1], to[1])]);
      await send("touchMove", to);
      await send("touchEnd", []);
    },
    swipe: (x: number, y: number, by: number) =>
      session.send("Input.synthesizeScrollGesture", { x, y, yDistance: by, speed: 3000 }),
    /**
     * Draws a finger over the page from one point to another, and lifts it. Chromium takes no tap
     * right after one lifted while it still moves, on any page, so it can rest there first.
     */
    drag: async (
      [fromX, fromY]: Point,
      [toX, toY]: Point,
      { restMs = 0 }: { readonly restMs?: number } = {},
    ): Promise<void> => {
      await send("touchStart", [[fromX, fromY]]);
      await move(fromX + (toX - fromX) / 3, fromY + (toY - fromY) / 3);
      await move(fromX + ((toX - fromX) * 2) / 3, fromY + ((toY - fromY) * 2) / 3);
      await move(toX, toY);

      if (restMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, restMs));
        await move(toX + 1, toY);
      }

      await send("touchEnd", []);
    },
  };
};
