import { createRoute } from "@tanstack/react-router";
import { Schema } from "effect";

import { Route as rootRoute } from "@/routes/__root";
import { Route as appRoute } from "@/routes/_app";

import { HarnessScreen } from "./harness-screen";
import { drawPictures } from "./pictures";

const DEFAULT_COUNT = 200_000;

const DEFAULT_MONTHS = 180;

const DEFAULT_DELAY_MS = 40;

const Amount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const HarnessSearch = Schema.Struct({
  count: Schema.optionalKey(Amount),
  months: Schema.optionalKey(Amount),
  delay: Schema.optionalKey(Amount),
});

/**
 * `/photos/harness`: the timeline over a made-up collection, on the development server only.
 * `?count=` sets how many photos it holds, `?months=` how many months they span, and `?delay=` how
 * long each page of them takes.
 */
const harnessRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/harness",
  validateSearch: Schema.toStandardSchemaV1(HarnessSearch),
  loader: () => drawPictures(),
  component: function Harness() {
    const {
      count = DEFAULT_COUNT,
      months = DEFAULT_MONTHS,
      delay = DEFAULT_DELAY_MS,
    } = harnessRoute.useSearch();

    return (
      <HarnessScreen
        pictures={harnessRoute.useLoaderData()}
        count={count}
        months={months}
        delay={delay}
      />
    );
  },
});

/** Puts the harness beside the app's own routes. Call it before the router is made. */
export const addHarness = (): void => {
  rootRoute.addChildren([appRoute, harnessRoute]);
};
