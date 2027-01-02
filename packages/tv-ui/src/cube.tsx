/**
 * Lar's isometric cube: the product mark, a person, a loading state, and the field behind the
 * screens that have no artwork.
 */
import { Image } from "expo-image";
import { useEffect, useId, useState } from "react";
import { StyleSheet, View } from "react-native";
import Svg, {
  Circle,
  Defs,
  G,
  LinearGradient,
  Path,
  Pattern,
  Polygon,
  Rect,
  Stop,
  Text as SvgText,
} from "react-native-svg";

import { personFaces, STONE_FACES, useTvTheme } from "./theme";
import type { CubeFaces } from "./theme";

/** The cube's width for a height of 1, so its left corner meets the edge of the text around it. */
const CUBE_ASPECT = 0.866;

const CUBE_VIEW = "6.7 0 86.6 100";

/** Maps a 24-unit square onto the cube's left face. */
const LEFT_FACE = "matrix(1.335 .771 0 1.542 12.329 34.75)";

function Faces({ faces }: { readonly faces: CubeFaces }) {
  return (
    <>
      <Polygon points="6.7,25 50,0 93.3,25 50,50" fill={faces.top} />
      <Polygon points="6.7,25 50,50 50,100 6.7,75" fill={faces.left} />
      <Polygon points="50,50 93.3,25 93.3,75 50,100" fill={faces.right} />
    </>
  );
}

/** Props for `ProductCube`. */
export interface ProductCubeProps {
  readonly size: number;
}

/** The active product's mark. Decorative: the text beside it names the app. */
export function ProductCube({ size }: ProductCubeProps) {
  const { cube, product } = useTvTheme();

  return (
    <Svg width={size * CUBE_ASPECT} height={size} viewBox={CUBE_VIEW}>
      <Faces faces={cube} />
      <G
        transform={LEFT_FACE}
        fill="none"
        stroke="#ffffff"
        strokeWidth={2.4}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {product === "movies" ? (
          <Path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />
        ) : (
          <>
            <Path d="M9 18V5l12-2v13" />
            <Circle cx={6} cy={18} r={3} />
            <Circle cx={18} cy={16} r={3} />
          </>
        )}
      </G>
    </Svg>
  );
}

/** Props for `PersonCube`. */
export interface PersonCubeProps {
  readonly name: string;
  readonly size: number;
  /** Shades the cube while another in its row has focus. */
  readonly shaded?: boolean;
}

/** A person as a cube in their own colours, with their initial. Name the person beside it. */
export function PersonCube({ name, size, shaded = false }: PersonCubeProps) {
  const initial = name.trim().slice(0, 1).toUpperCase();

  return (
    <Svg width={size * CUBE_ASPECT} height={size} viewBox={CUBE_VIEW}>
      <Faces faces={personFaces(name)} />
      <G transform={LEFT_FACE}>
        <SvgText
          x={12}
          y={22}
          fontFamily="InterTight-Bold"
          fontSize={27}
          textAnchor="middle"
          fill="#ffffff"
        >
          {initial}
        </SvgText>
      </G>
      {shaded ? (
        <Polygon points="6.7,25 50,0 93.3,25 93.3,75 50,100 6.7,75" fill="rgba(0,0,0,0.4)" />
      ) : null}
    </Svg>
  );
}

const ART_FADE_MS = 320;

/** Three covers, for the left, right, and top faces of a cube. */
export type CubeCovers = readonly [left: string, right: string, top: string];

/** The covers a cube needs from `urls`, or null when there are too few different ones. */
export const cubeCovers = (urls: ReadonlyArray<string>): CubeCovers | null => {
  const [left, right, top] = new Set(urls);

  return left === undefined || right === undefined || top === undefined ? null : [left, right, top];
};

/** Props for `ArtCube`. */
export interface ArtCubeProps {
  readonly covers: CubeCovers;
  readonly size: number;
  /** Outlines the cube in white, as focus does other artwork. */
  readonly focused?: boolean | undefined;
}

/** Room around the cube for its focused outline. */
const OUTLINE_ROOM = 8;

/** The cube's outer edges, `grown` points outside it. */
const cubeOutline = (size: number, grown: number): string => {
  const middle = size * (CUBE_ASPECT / 2);
  const reach = 1 + grown / middle;

  return [
    [0, -0.5],
    [1, -0.25],
    [1, 0.25],
    [0, 0.5],
    [-1, 0.25],
    [-1, -0.25],
  ]
    .map(([across = 0, down = 0]) => {
      const x = OUTLINE_ROOM + middle + across * middle * reach;
      const y = OUTLINE_ROOM + size / 2 + down * size * reach;

      return `${x},${y}`;
    })
    .join(" ");
};

/** A collection drawn as a cube with one of its covers on each face, lit from above. */
export function ArtCube({ covers, size, focused = false }: ArtCubeProps) {
  const theme = useTvTheme();
  const edge = size / 2;
  const middle = size * (CUBE_ASPECT / 2);
  const [left, right, top] = covers;

  const faces = [
    { url: top, place: { left: 0, top: size / 4 }, face: styles.artTop, shade: undefined },
    { url: left, place: { left: 0, top: size / 4 }, face: styles.artLeft, shade: styles.dim },
    { url: right, place: { left: middle, top: edge }, face: styles.artRight, shade: styles.dark },
  ];

  return (
    <View pointerEvents="none" style={{ width: size * CUBE_ASPECT, height: size }}>
      {faces.map(({ url, place, face, shade }) => (
        <View
          key={url}
          collapsable={false}
          style={[
            styles.artFace,
            { width: edge, height: edge, backgroundColor: theme.surface },
            place,
            face,
          ]}
        >
          <Image
            source={{ uri: url }}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
            transition={ART_FADE_MS}
          />
          {shade === undefined ? null : <View style={[StyleSheet.absoluteFill, shade]} />}
        </View>
      ))}
      <Svg
        style={styles.outline}
        width={size * CUBE_ASPECT + 2 * OUTLINE_ROOM}
        height={size + 2 * OUTLINE_ROOM}
      >
        <Polygon
          points={cubeOutline(size, focused ? 2 : 0)}
          fill="none"
          stroke="#ffffff"
          strokeOpacity={focused ? 1 : 0.25}
          strokeWidth={focused ? 4 : 2}
          strokeLinejoin="round"
        />
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  outline: {
    position: "absolute",
    top: -OUTLINE_ROOM,
    left: -OUTLINE_ROOM,
  },
  artFace: {
    position: "absolute",
    overflow: "hidden",
    transformOrigin: "top left",
  },
  artTop: {
    transform: [{ skewY: "-30deg" }, { scaleX: 0.866 }, { skewX: "45deg" }],
  },
  artLeft: {
    transform: [{ skewY: "30deg" }, { scaleX: 0.866 }],
  },
  artRight: {
    transform: [{ skewY: "-30deg" }, { scaleX: 0.866 }],
  },
  dim: {
    backgroundColor: "rgba(0,0,0,0.22)",
  },
  dark: {
    backgroundColor: "rgba(0,0,0,0.52)",
  },
});

const LOADING_FACES = ["top", "right", "left"] as const;

const LOADING_STEP_MS = 260;

/** Props for `LoadingCube`. */
export interface LoadingCubeProps {
  readonly size?: number;
  readonly label: string;
}

/** A stone cube whose faces light in turn while something loads. */
export function LoadingCube({ size = 96, label }: LoadingCubeProps) {
  const { cube } = useTvTheme();
  const [step, setStep] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setStep((current) => current + 1), LOADING_STEP_MS);

    return () => clearInterval(timer);
  }, []);

  const lit = LOADING_FACES[step % LOADING_FACES.length] ?? "top";

  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={label}>
      <Svg width={size * CUBE_ASPECT} height={size} viewBox={CUBE_VIEW}>
        <Faces faces={{ ...STONE_FACES, [lit]: cube[lit] }} />
      </Svg>
    </View>
  );
}

const HALF_WIDTH = 25.03;

const QUARTER_HEIGHT = 14.45;

const topFace = (x: number, y: number): string =>
  `${x},${y} ${x - HALF_WIDTH},${y - QUARTER_HEIGHT} ${x},${y - 2 * QUARTER_HEIGHT} ${x + HALF_WIDTH},${y - QUARTER_HEIGHT}`;

const rightFace = (x: number, y: number): string =>
  `${x},${y} ${x + HALF_WIDTH},${y - QUARTER_HEIGHT} ${x + HALF_WIDTH},${y + QUARTER_HEIGHT} ${x},${y + 2 * QUARTER_HEIGHT}`;

const leftFace = (x: number, y: number): string =>
  `${x},${y} ${x},${y + 2 * QUARTER_HEIGHT} ${x - HALF_WIDTH},${y + QUARTER_HEIGHT} ${x - HALF_WIDTH},${y - QUARTER_HEIGHT}`;

function FieldCube({
  x,
  y,
  faces,
}: {
  readonly x: number;
  readonly y: number;
  readonly faces: CubeFaces;
}) {
  return (
    <G>
      <Polygon points={topFace(x, y)} fill={faces.top} />
      <Polygon points={rightFace(x, y)} fill={faces.right} />
      <Polygon points={leftFace(x, y)} fill={faces.left} />
    </G>
  );
}

const TILE_WIDTH = 51.96;

const TILE_HEIGHT = 90;

const TILE: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [TILE_WIDTH, 0],
  [TILE_WIDTH / 2, TILE_HEIGHT / 2],
  [0, TILE_HEIGHT],
  [TILE_WIDTH, TILE_HEIGHT],
];

const FIELD_FACES: CubeFaces = { top: "#2c2e36", left: "#1b1c21", right: "#121317" };

/**
 * The cubes lit in the field, as column and half-row in the lattice. An odd half-row sits half a
 * column over.
 */
const LIT_CUBES: ReadonlyArray<readonly [number, number]> = [
  [12.5, 1],
  [14.5, 1],
  [14, 2],
];

const FIELD_WIDTH = 800;

const FIELD_HEIGHT = 450;

/** Props for `CubeField`. */
export interface CubeFieldProps {
  /** `lit` shows the product's cubes among the stone; `calm` keeps the lattice behind controls. */
  readonly mood: "lit" | "calm";
}

/** The lattice of cubes behind screens without artwork, fading into the ground on the left. */
export function CubeField({ mood }: CubeFieldProps) {
  const theme = useTvTheme();
  const id = useId().replace(/[^a-zA-Z0-9]/gu, "");

  return (
    <View pointerEvents="none" collapsable={false} style={StyleSheet.absoluteFill}>
      <Svg
        width="100%"
        height="100%"
        viewBox={`0 0 ${FIELD_WIDTH} ${FIELD_HEIGHT}`}
        preserveAspectRatio="xMaxYMin slice"
      >
        <Defs>
          <Pattern
            id={`field${id}`}
            width={TILE_WIDTH}
            height={TILE_HEIGHT}
            patternUnits="userSpaceOnUse"
          >
            {TILE.map(([x, y]) => (
              <FieldCube key={`${x},${y}`} x={x} y={y} faces={FIELD_FACES} />
            ))}
          </Pattern>
          <LinearGradient id={`across${id}`} x1="0" y1="0" x2="1" y2="0">
            <Stop offset="0" stopColor={theme.bg} stopOpacity={1} />
            <Stop offset="0.45" stopColor={theme.bg} stopOpacity={0.86} />
            <Stop offset="1" stopColor={theme.bg} stopOpacity={mood === "lit" ? 0.05 : 0.5} />
          </LinearGradient>
          <LinearGradient id={`down${id}`} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={theme.bg} stopOpacity={0} />
            <Stop offset="0.55" stopColor={theme.bg} stopOpacity={0.35} />
            <Stop offset="1" stopColor={theme.bg} stopOpacity={1} />
          </LinearGradient>
        </Defs>
        <Rect width={FIELD_WIDTH} height={FIELD_HEIGHT} fill={`url(#field${id})`} />
        {(mood === "lit" ? LIT_CUBES : []).map(([column, halfRow]) => (
          <FieldCube
            key={`${column},${halfRow}`}
            x={column * TILE_WIDTH}
            y={(halfRow * TILE_HEIGHT) / 2}
            faces={theme.cube}
          />
        ))}
        <Rect width={FIELD_WIDTH} height={FIELD_HEIGHT} fill={`url(#across${id})`} />
        <Rect width={FIELD_WIDTH} height={FIELD_HEIGHT} fill={`url(#down${id})`} />
      </Svg>
    </View>
  );
}
