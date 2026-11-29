import { Predicate } from "effect";

import type { PressedKind } from "./handoff";

/** A screen in a stack, as React Navigation's state lists it. */
interface StackRoute {
  readonly name: string;
  readonly params?: object | undefined;
}

/** A stack's state, as React Navigation reports it. */
interface StackState {
  readonly index: number;
  readonly routes: ReadonlyArray<StackRoute>;
}

/**
 * Whether the screen `state` shows now is the page of `kind` for record `id`, such as `album/[id]`
 * with that id: what a row's preview opened when its screen loses focus.
 */
export const showsPageOf = (
  state: StackState | undefined,
  kind: PressedKind,
  id: string,
): boolean => {
  const top = state?.routes[state.index];

  return (
    top !== undefined &&
    (top.name === `${kind}/[id]` || top.name.startsWith(`${kind}/[id]/`)) &&
    Predicate.hasProperty(top.params, "id") &&
    top.params.id === id
  );
};
