import { cn } from "@lar-media/ui/lib/utils";
import type { ReactNode } from "react";

/** The fill classes of a cube's three visible faces. */
export interface Faces {
  readonly top: string;
  readonly left: string;
  readonly right: string;
}

/**
 * An isometric cube. `children` draw on its left face, in a 24-unit box such as a Lucide icon's.
 * Decorative: the text beside it names what it stands for.
 */
export function Cube({
  faces,
  className,
  children,
}: {
  readonly faces: Faces;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden className={cn("shrink-0", className)}>
      <polygon points="6.7,25 50,0 93.3,25 50,50" className={faces.top} />
      <polygon points="6.7,25 50,50 50,100 6.7,75" className={faces.left} />
      <polygon points="50,50 93.3,25 93.3,75 50,100" className={faces.right} />
      {children === undefined ? null : (
        <g
          transform="matrix(1.335 0.771 0 1.542 12.329 34.75)"
          fill="none"
          stroke="white"
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {children}
        </g>
      )}
    </svg>
  );
}

/**
 * Each Lar app's cube: the faces in its app icon's colours (`brand/lar-movies.svg` and
 * `brand/lar-music.svg`), with Lucide's `play` or `music` on the left face, as on the icon.
 */
const APP_CUBES = {
  movies: {
    faces: { top: "fill-[#ff5a6e]", left: "fill-[#e11d48]", right: "fill-[#8f1232]" },
    picture: (
      <path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />
    ),
  },
  music: {
    faces: { top: "fill-[#4be38a]", left: "fill-[#16a34a]", right: "fill-[#0c6a31]" },
    picture: (
      <>
        <path d="M9 18V5l12-2v13" />
        <circle cx="6" cy="18" r="3" />
        <circle cx="18" cy="16" r="3" />
      </>
    ),
  },
} as const satisfies Record<string, { readonly faces: Faces; readonly picture: ReactNode }>;

/** A Lar app with its own cube: Lar Movies or Lar Music. */
export type CubeApp = keyof typeof APP_CUBES;

/** The cube of the Lar app `app`. Decorative: the text beside it names the app. */
export function AppCube({ app, className }: { readonly app: CubeApp; readonly className: string }) {
  const { faces, picture } = APP_CUBES[app];

  return (
    <Cube faces={faces} className={className}>
      {picture}
    </Cube>
  );
}
