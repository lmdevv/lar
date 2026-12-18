import { useEffect, useRef } from "react";

import type { CueLineCounts, PlacedCue } from "@/playback/subtitle-placement";
import {
  endAlignedPosition,
  snappedPosition,
  SubtitlePlacement,
} from "@/playback/subtitle-placement";
import type { SubtitleStyle } from "@/playback/subtitle-style";
import {
  DEFAULT_SUBTITLE_STYLE,
  subtitleFontSizePx,
  subtitleFontSizeVar,
} from "@/playback/subtitle-style";

/** Space between the top of the controls and the last line of a raised subtitle, in pixels. */
const GAP_PX = 8;

const DEFAULT_ROOT_FONT_PX = 16;

const COUNTED_KINDS: ReadonlySet<string> = new Set(["subtitles", "captions"]);

/** The parts of a `<video>` element that `CueLines` reads to measure cue text. */
export interface CueVideoBox {
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly textTracks: Iterable<{
    readonly kind: string;
    readonly cues: Iterable<TextTrackCue | PlacedCue> | null;
  }>;
  readonly ownerDocument: {
    readonly documentElement: Element | null;
    readonly defaultView: {
      readonly innerHeight: number;
      readonly getComputedStyle: (element: Element) => { readonly fontSize: string };
    } | null;
  } | null;
}

/** Measures rendered heights in pixels for cue contents at the active cue font size and width. */
export type MeasureCueHeights = (
  cues: ReadonlyArray<Pick<PlacedCue, "text">>,
  metrics: {
    readonly size: SubtitleStyle["size"];
    readonly fontPx: number;
    readonly widthPx: number;
  },
) => Array<number>;

const SAMPLE_LINE: Pick<PlacedCue, "text"> = { text: "M" };

const rootFontSizePx = (doc: CueVideoBox["ownerDocument"]): number => {
  const view = doc?.defaultView;
  const root = doc?.documentElement;

  if (view === null || view === undefined || root === null || root === undefined) {
    return DEFAULT_ROOT_FONT_PX;
  }

  const parsed = Number.parseFloat(view.getComputedStyle(root).fontSize);

  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ROOT_FONT_PX;
};

const isCueText = (cue: TextTrackCue | PlacedCue): cue is PlacedCue => "line" in cue;

const measureCueHeightsInDom: MeasureCueHeights = (cues, { size, fontPx, widthPx }) => {
  const mirror = document.createElement("div");

  // `font-family` and `--subtitle-font-size-*` match `video::cue` in the shared stylesheet.
  mirror.style.cssText = [
    "position:fixed",
    "top:0",
    "left:0",
    "visibility:hidden",
    "pointer-events:none",
    "contain:layout style",
    `width:${String(widthPx)}px`,
    `font-size:var(${subtitleFontSizeVar(size)},${String(fontPx)}px)`,
    "font-family:var(--font-sans)",
    "line-height:normal",
    "white-space:pre-line",
    "text-align:center",
  ].join(";");

  const blocks = cues.map((item) => {
    const block = document.createElement("div");

    if ("VTTCue" in globalThis && item instanceof VTTCue) block.append(item.getCueAsHTML());
    else block.append(document.createTextNode(item.text));

    return block;
  });

  mirror.append(...blocks);
  document.body.append(mirror);

  const heights = blocks.map((block) => block.getBoundingClientRect().height);

  mirror.remove();

  return heights;
};

/**
 * Counts the lines each cue wraps to over a video by laying its text out offscreen the way
 * Chromium and Firefox lay cues out: in `video::cue`'s font and active `subtitleStyle.size`,
 * wrapping at the box's width (the picture's, where bars show at its sides). Counts are kept per
 * cue until the box or subtitle size changes.
 */
export class CueLines implements CueLineCounts {
  readonly #video: CueVideoBox;
  readonly #measureHeights: MeasureCueHeights;
  readonly #counts = new WeakMap<PlacedCue, { readonly box: string; readonly lines: number }>();
  #size: SubtitleStyle["size"];
  #box = "";
  #fontPx = 0;
  #widthPx = 0;
  #lineHeightPx = 0;

  constructor(
    video: CueVideoBox,
    size: SubtitleStyle["size"] = DEFAULT_SUBTITLE_STYLE.size,
    measureHeights: MeasureCueHeights = measureCueHeightsInDom,
  ) {
    this.#video = video;
    this.#size = size;
    this.#measureHeights = measureHeights;
  }

  /** Updates the active subtitle size; takes effect on the next `lineHeight` check. */
  setSize(size: SubtitleStyle["size"]): void {
    this.#size = size;
  }

  readonly lineHeight = (): number => {
    this.#resize();

    return this.#lineHeightPx;
  };

  #resize(): void {
    const { clientWidth, clientHeight, videoWidth, videoHeight } = this.#video;

    if (clientWidth === 0 || clientHeight === 0) {
      this.#box = "";
      this.#fontPx = 0;
      this.#widthPx = 0;
      this.#lineHeightPx = 0;

      return;
    }

    const viewportHeight = this.#video.ownerDocument?.defaultView?.innerHeight ?? clientHeight;

    const fontPx = subtitleFontSizePx(
      this.#size,
      viewportHeight,
      rootFontSizePx(this.#video.ownerDocument),
    );

    // Wrapping at the picture's width, narrower than the box when bars show at its sides, never
    // counts fewer lines than a browser draws.
    const pictureWidth =
      videoHeight === 0 ? clientWidth : (clientHeight * videoWidth) / videoHeight;

    const widthPx = Math.min(clientWidth, pictureWidth);
    const box = `${this.#size}:${String(fontPx)}x${String(widthPx)}`;

    if (box === this.#box) return;

    this.#box = box;
    this.#fontPx = fontPx;
    this.#widthPx = widthPx;
    this.#lineHeightPx =
      fontPx === 0
        ? 0
        : (this.#measureHeights([SAMPLE_LINE], { size: this.#size, fontPx, widthPx })[0] ?? 0);
  }

  /** The lines `cue` takes on screen. */
  readonly count = (cue: PlacedCue): number => {
    const counted = this.#counts.get(cue);

    if (counted?.box === this.#box) return counted.lines;

    const short = this.#short(cue);

    if (short !== undefined) {
      this.#counts.set(cue, { box: this.#box, lines: short });

      return short;
    }

    return this.#measure(cue);
  };

  /**
   * The lines of a cue whose every line is too short to wrap, with no layout: no character is
   * wider than the text is tall, and tags only lengthen the text.
   */
  #short(cue: PlacedCue): number | undefined {
    if (this.#fontPx === 0) return undefined;

    const lines = cue.text.split("\n");
    const ems = this.#widthPx / this.#fontPx;

    return lines.every((line) => line.length <= ems) ? lines.length : undefined;
  }

  /**
   * Lays out `cue` and every other cue of the video still to count at this size together, in one
   * layout, and returns `cue`'s lines.
   */
  #measure(cue: PlacedCue): number {
    if (this.#lineHeightPx === 0) return 1;

    const pending = new Set<PlacedCue>([cue]);

    for (const track of this.#video.textTracks) {
      if (!COUNTED_KINDS.has(track.kind)) continue;

      for (const each of track.cues ?? []) {
        if (
          isCueText(each) &&
          this.#counts.get(each)?.box !== this.#box &&
          this.#short(each) === undefined
        )
          pending.add(each);
      }
    }

    const cues = Array.from(pending);

    const heights = this.#measureHeights(cues, {
      size: this.#size,
      fontPx: this.#fontPx,
      widthPx: this.#widthPx,
    });

    let lines = 1;

    for (const [index, each] of cues.entries()) {
      const counted = Math.max(1, Math.round((heights[index] ?? 0) / this.#lineHeightPx));

      this.#counts.set(each, { box: this.#box, lines: counted });

      if (each === cue) lines = counted;
    }

    return lines;
  }
}

/**
 * WebKit alone lays a cue's last line exactly on an end-aligned percentage line. Firefox has
 * `lineAlign` but centres such a cue, and Chromium lacks it; both pin a snapped cue by its first
 * line.
 */
const alignsCueEnds = (): boolean =>
  "lineAlign" in VTTCue.prototype && "webkitPresentationMode" in HTMLVideoElement.prototype;

/**
 * Holds `video`'s text subtitles above `controls` while `raised` is set, and lowers them back to
 * the bottom once the line showing when it is cleared ends. Lowers them as well while the iPhone
 * plays the video in its own full screen player, where the page's controls do not show.
 *
 * @param controls - The topmost row of the controls along the bottom of the video, or null where
 *   none show over it.
 * @param raised - The controls show, and the subtitles show in this page: not while casting, in
 *   picture in picture, or on another screen.
 * @param subtitleSize - Active `subtitleStyle.size`, matching `video[data-subtitle-size]::cue`.
 */
export const useSubtitlePlacement = ({
  video,
  controls,
  raised,
  subtitleSize,
}: {
  readonly video: HTMLVideoElement | null;
  readonly controls: HTMLElement | null;
  readonly raised: boolean;
  readonly subtitleSize: SubtitleStyle["size"];
}): void => {
  const placed = useRef<SubtitlePlacement | null>(null);
  const cueLines = useRef<CueLines | null>(null);

  useEffect(() => {
    if (video === null) return undefined;

    const lines = alignsCueEnds() ? null : new CueLines(video, DEFAULT_SUBTITLE_STYLE.size);

    const placement = new SubtitlePlacement(
      video,
      lines === null ? endAlignedPosition(video) : snappedPosition(lines),
    );

    cueLines.current = lines;
    placed.current = placement;

    return () => {
      placement.dispose();
      cueLines.current = null;
      placed.current = null;
    };
  }, [video]);

  useEffect(() => {
    const placement = placed.current;

    if (video === null || placement === null) return undefined;

    cueLines.current?.setSize(subtitleSize);

    if (!raised || controls === null) {
      placement.raise(0);

      return undefined;
    }

    const update = (): void => {
      const covered =
        video.getBoundingClientRect().bottom - controls.getBoundingClientRect().top + GAP_PX;

      const noBox = video.clientWidth === 0 || video.clientHeight === 0;
      const atBottom = video.webkitDisplayingFullscreen === true || noBox || covered <= 0;

      placement.raise(atBottom ? 0 : covered);
    };

    const observer = new ResizeObserver(update);

    observer.observe(video);
    observer.observe(controls);
    // `resize` fires when the picture's own size is known or changes.
    video.addEventListener("resize", update);
    video.addEventListener("webkitbeginfullscreen", update);
    video.addEventListener("webkitendfullscreen", update);
    video.ownerDocument.defaultView?.addEventListener("resize", update);
    update();

    return () => {
      observer.disconnect();
      video.removeEventListener("resize", update);
      video.removeEventListener("webkitbeginfullscreen", update);
      video.removeEventListener("webkitendfullscreen", update);
      video.ownerDocument.defaultView?.removeEventListener("resize", update);
    };
  }, [video, controls, raised, subtitleSize]);
};
