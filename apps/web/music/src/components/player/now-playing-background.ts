import type { CSSProperties } from "react";

import { artTint } from "../../lib/art";

export const nowPlayingBackground = ([light, deep]: readonly [
  light: string,
  deep: string,
]): CSSProperties => {
  const glow = artTint(light, "light");
  const shade = artTint(deep, "deep");

  return {
    backgroundImage: `radial-gradient(ellipse 110% 90% at 22% 35% in oklab, ${glow} 0%, ${shade} 55%, var(--color-dark-bg) 100%)`,
  };
};
