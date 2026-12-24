/** Standard inline WebVTT cue node rendered by the web subtitle overlay. */
export type CueInlineNode =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "br" }
  | { readonly kind: "italic"; readonly children: ReadonlyArray<CueInlineNode> }
  | { readonly kind: "bold"; readonly children: ReadonlyArray<CueInlineNode> }
  | { readonly kind: "underline"; readonly children: ReadonlyArray<CueInlineNode> }
  | { readonly kind: "ruby"; readonly children: ReadonlyArray<CueInlineNode> }
  | { readonly kind: "rt"; readonly children: ReadonlyArray<CueInlineNode> };

/** Vertical region where a cue sits inside the video frame. */
export type CueRegion = "top" | "bottom";

/** One active subtitle cue ready for the overlay to render. */
export interface RenderedCue {
  readonly key: string;
  readonly region: CueRegion;
  readonly nodes: ReadonlyArray<CueInlineNode>;
}

/** Pixel insets of the fitted `object-contain` picture inside a `<video>` element's box. */
export interface PictureInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/** Minimal DOM node shape needed to walk `VTTCue.getCueAsHTML()` fragments. */
export interface CueDomNode {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly textContent: string | null;
  readonly childNodes: Iterable<CueDomNode>;
}

/** Minimal `VTTCue`-like shape read when converting active browser cues for rendering. */
export interface CueSnapshot {
  readonly id?: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly text?: string;
  readonly line?: LineAndPositionSetting;
  readonly snapToLines?: boolean;
  readonly getCueAsHTML?: () => { readonly childNodes: Iterable<CueDomNode> };
}

/** Hold-until-end lift state for bottom-anchored subtitles above player controls. */
export interface SubtitleLiftState {
  readonly liftPx: number;
  readonly heldCues: ReadonlySet<object>;
}

/** Neutral lift state with subtitles resting at the bottom edge of the picture. */
export const INITIAL_SUBTITLE_LIFT: SubtitleLiftState = {
  liftPx: 0,
  heldCues: new Set(),
};

const TEXT_NODE = 3;

const ELEMENT_NODE = 1;

const INLINE_TAGS: ReadonlyMap<string, "italic" | "bold" | "underline" | "ruby" | "rt"> = new Map([
  ["I", "italic"],
  ["B", "bold"],
  ["U", "underline"],
  ["RUBY", "ruby"],
  ["RT", "rt"],
]);

const collectInlineNodes = (nodes: Iterable<CueDomNode>): ReadonlyArray<CueInlineNode> => {
  const result: Array<CueInlineNode> = [];

  for (const node of nodes) {
    if (node.nodeType === TEXT_NODE) {
      const text = node.textContent ?? "";

      if (text !== "") result.push({ kind: "text", text });

      continue;
    }

    if (node.nodeType !== ELEMENT_NODE) continue;

    const tag = node.nodeName.toUpperCase();

    if (tag === "BR") {
      result.push({ kind: "br" });

      continue;
    }

    const children = collectInlineNodes(node.childNodes);

    if (children.length === 0) continue;

    const kind = INLINE_TAGS.get(tag);

    if (kind !== undefined) {
      result.push({ kind, children });
    } else {
      // Unwrap unknown tags (`<c>`, `<v>`, `<lang>`, etc.) without carrying over inline colors.
      result.push(...children);
    }
  }

  return result;
};

/**
 * Converts a `VTTCue.getCueAsHTML()` document fragment into safe inline nodes, preserving standard
 * inline WebVTT tags (`<i>`, `<b>`, `<u>`, `<ruby>`, `<rt>`, `<br>`) and stripping custom classes.
 */
export const cueNodesFromFragment = (fragment: {
  readonly childNodes: Iterable<CueDomNode>;
}): ReadonlyArray<CueInlineNode> => collectInlineNodes(fragment.childNodes);

/** Wraps plain cue text as a single inline text node when no HTML fragment is available. */
export const cueNodesFromText = (text: string): ReadonlyArray<CueInlineNode> =>
  text === "" ? [] : [{ kind: "text", text }];

/**
 * Places a cue at the bottom by default, and pins cues authored near the top of the frame
 * (snapped lines 0 to 2, or percentage lines 0% to 25%) to the top.
 */
export const cueRegion = (cue: Pick<CueSnapshot, "line" | "snapToLines">): CueRegion => {
  if (cue.line === undefined || cue.line === "auto" || !Number.isFinite(cue.line)) return "bottom";

  if (cue.snapToLines !== false) return cue.line >= 0 && cue.line <= 2 ? "top" : "bottom";

  return cue.line >= 0 && cue.line <= 25 ? "top" : "bottom";
};

/** Converts an ordered list of active browser cues into renderable cue records. */
export const activeRenderedCues = (cues: ReadonlyArray<CueSnapshot>): ReadonlyArray<RenderedCue> =>
  cues.flatMap((cue, index): ReadonlyArray<RenderedCue> => {
    const nodes =
      cue.getCueAsHTML !== undefined
        ? cueNodesFromFragment(cue.getCueAsHTML())
        : cueNodesFromText(cue.text ?? "");

    if (nodes.length === 0) return [];

    return [
      {
        key: `${cue.id ?? ""}:${String(cue.startTime)}:${String(cue.endTime)}:${String(index)}`,
        region: cueRegion(cue),
        nodes,
      },
    ];
  });

/**
 * Computes the pixel insets of the fitted `object-contain` picture inside a video element's box so
 * subtitles stay aligned with the picture when pillarboxed or letterboxed.
 */
export const pictureInsets = ({
  clientWidth,
  clientHeight,
  videoWidth,
  videoHeight,
}: {
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
}): PictureInsets => {
  if (clientWidth <= 0 || clientHeight <= 0 || videoWidth <= 0 || videoHeight <= 0) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }

  const boxRatio = clientWidth / clientHeight;
  const pictureRatio = videoWidth / videoHeight;

  if (Math.abs(boxRatio - pictureRatio) < 1e-4) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }

  if (boxRatio > pictureRatio) {
    const width = clientHeight * pictureRatio;
    const horizontal = Math.max(0, (clientWidth - width) / 2);

    return { top: 0, right: horizontal, bottom: 0, left: horizontal };
  }

  const height = clientWidth / pictureRatio;
  const vertical = Math.max(0, (clientHeight - height) / 2);

  return { top: vertical, right: 0, bottom: vertical, left: 0 };
};

/**
 * Resolves the vertical lift for bottom subtitles so cues rise above visible controls and keep
 * their raised position until every cue active when controls hid has ended.
 */
export const resolveSubtitleLift = (
  previous: SubtitleLiftState,
  targetLiftPx: number,
  activeBottomCues: ReadonlyArray<object>,
): SubtitleLiftState => {
  const target = Number.isFinite(targetLiftPx) ? Math.max(0, targetLiftPx) : 0;

  if (target > 0) {
    return { liftPx: target, heldCues: new Set(activeBottomCues) };
  }

  if (previous.liftPx > 0 && previous.heldCues.size > 0) {
    const stillShowing = activeBottomCues.some((cue) => previous.heldCues.has(cue));

    if (stillShowing) return previous;
  }

  return previous.liftPx === 0 && previous.heldCues.size === 0 ? previous : INITIAL_SUBTITLE_LIFT;
};

/** Minimal `<video>` shape needed to keep native text track modes in sync with the overlay. */
export interface SubtitleTrackHost {
  readonly textTracks: ArrayLike<Pick<TextTrack, "id" | "mode">> &
    Pick<EventTarget, "addEventListener" | "removeEventListener">;
  readonly addEventListener: EventTarget["addEventListener"];
  readonly removeEventListener: EventTarget["removeEventListener"];
}

/**
 * Keeps the selected text track `"hidden"` in-page so `SubtitleOverlay` paints it, and hands off
 * to `"showing"` only when the video leaves the DOM (PiP, AirPlay, Remote Playback, or Safari
 * native fullscreen). While in-page, reconciles browser-driven `"change"` and `"loadedmetadata"`
 * flips back to `"hidden"` or `"disabled"`.
 */
export const bindSubtitleTrackModes = (
  video: SubtitleTrackHost,
  selectedTrackId: string | null,
  nativeSubtitles: boolean,
): (() => void) => {
  const tracks = video.textTracks;
  const activeMode: TextTrackMode = nativeSubtitles ? "showing" : "hidden";

  const reconcile = (): void => {
    for (const track of Array.from(tracks)) {
      const desired: TextTrackMode = track.id === selectedTrackId ? activeMode : "disabled";

      if (track.mode !== desired) track.mode = desired;
    }
  };

  reconcile();
  tracks.addEventListener("addtrack", reconcile);

  if (!nativeSubtitles) {
    tracks.addEventListener("change", reconcile);
    video.addEventListener("loadedmetadata", reconcile);
  }

  return () => {
    tracks.removeEventListener("addtrack", reconcile);

    if (!nativeSubtitles) {
      tracks.removeEventListener("change", reconcile);
      video.removeEventListener("loadedmetadata", reconcile);
    }
  };
};
