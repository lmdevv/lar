import { Fragment, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import {
  INITIAL_SUBTITLE_LIFT,
  activeRenderedCues,
  cueRegion,
  pictureInsets,
  resolveSubtitleLift,
} from "@/playback/subtitle-cues";
import type {
  CueInlineNode,
  CueSnapshot,
  PictureInsets,
  RenderedCue,
  SubtitleLiftState,
} from "@/playback/subtitle-cues";
import { subtitleStyleAttributes } from "@/playback/subtitle-style";
import type { SubtitleStyle } from "@/playback/subtitle-style";

/** Space between the top of visible controls and the last line of a raised subtitle, in pixels. */
const CONTROLS_GAP_PX = 8;

const ZERO_INSETS: PictureInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/** Props for `SubtitleOverlay`. */
export interface SubtitleOverlayProps {
  /** The `<video>` element whose hidden text track supplies active cues. */
  readonly video: HTMLVideoElement | null;
  /** The selected subtitle track ID, or null when subtitles are off, casting, or burned in. */
  readonly trackId: string | null;
  /** Active subtitle appearance settings. */
  readonly style: SubtitleStyle;
  /** Active subtitle delay in milliseconds; refreshes active cues after retiming while paused. */
  readonly delayMs: number;
  /** The topmost bottom control element to clear while `raised` is true, or null. */
  readonly controls: HTMLElement | null;
  /** Whether bottom controls or prompts are currently visible over the video. */
  readonly raised: boolean;
  /** Whether the browser owns subtitle rendering (PiP, AirPlay, Remote Playback, or iOS native fullscreen). */
  readonly native: boolean;
}

const renderInlineNode = (node: CueInlineNode, key: string): ReactNode => {
  switch (node.kind) {
    case "text":
      return <Fragment key={key}>{node.text}</Fragment>;
    case "br":
      return <br key={key} />;
    case "italic":
      return (
        <i key={key} className="italic">
          {renderInlineNodes(node.children, key)}
        </i>
      );
    case "bold":
      return (
        <b key={key} className="font-bold">
          {renderInlineNodes(node.children, key)}
        </b>
      );
    case "underline":
      return (
        <u key={key} className="underline">
          {renderInlineNodes(node.children, key)}
        </u>
      );
    case "ruby":
      return <ruby key={key}>{renderInlineNodes(node.children, key)}</ruby>;
    case "rt":
      return <rt key={key}>{renderInlineNodes(node.children, key)}</rt>;
    default:
      return node satisfies never;
  }
};

const renderInlineNodes = (nodes: ReadonlyArray<CueInlineNode>, prefix: string): ReactNode =>
  nodes.map((node, index) => renderInlineNode(node, `${prefix}-${String(index)}`));

const selectedTrack = (video: HTMLVideoElement, trackId: string): TextTrack | null => {
  for (const track of Array.from(video.textTracks)) {
    if (track.id === trackId) return track;
  }

  return null;
};

const readActiveCues = (track: TextTrack | null): ReadonlyArray<CueSnapshot & object> => {
  if (track === null || track.mode === "disabled") return [];

  return Array.from(track.activeCues ?? [], (cue): CueSnapshot & object => cue);
};

const insetsEqual = (a: PictureInsets, b: PictureInsets): boolean =>
  a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left;

/** Renders a list of cues in the given style; exported for unit tests alongside `SubtitleOverlay`. */
export function SubtitleCueGroup({
  cues,
  style,
  insets = ZERO_INSETS,
  liftPx = 0,
}: {
  readonly cues: ReadonlyArray<RenderedCue>;
  readonly style: SubtitleStyle;
  readonly insets?: PictureInsets;
  readonly liftPx?: number;
}) {
  if (cues.length === 0) return null;

  const topCues = cues.filter((cue) => cue.region === "top");
  const bottomCues = cues.filter((cue) => cue.region === "bottom");

  return (
    <div
      data-slot="subtitle-overlay"
      data-testid="subtitle-overlay"
      {...subtitleStyleAttributes(style)}
      aria-live="off"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      {topCues.length > 0 ? (
        <div
          data-slot="subtitle-region"
          data-region="top"
          className="absolute flex flex-col items-center gap-1.5 px-6"
          style={{
            left: `${String(insets.left)}px`,
            right: `${String(insets.right)}px`,
            top: `calc(${String(insets.top)}px + var(--spacing-6))`,
          }}
        >
          {topCues.map((cue) => (
            <div
              key={cue.key}
              dir="auto"
              data-slot="subtitle-cue"
              data-testid="subtitle-cue"
              className="max-w-full rounded-control px-2.5 py-1 text-center font-semibold whitespace-pre-line"
            >
              {renderInlineNodes(cue.nodes, cue.key)}
            </div>
          ))}
        </div>
      ) : null}
      {bottomCues.length > 0 ? (
        <div
          data-slot="subtitle-region"
          data-region="bottom"
          className="absolute flex flex-col items-center gap-1.5 px-6"
          style={{
            left: `${String(insets.left)}px`,
            right: `${String(insets.right)}px`,
            bottom:
              liftPx > 0
                ? `max(${String(liftPx)}px, calc(${String(insets.bottom)}px + var(--spacing-6)))`
                : `calc(${String(insets.bottom)}px + var(--spacing-6))`,
          }}
        >
          {bottomCues.map((cue) => (
            <div
              key={cue.key}
              dir="auto"
              data-slot="subtitle-cue"
              data-testid="subtitle-cue"
              className="max-w-full rounded-control px-2.5 py-1 text-center font-semibold whitespace-pre-line"
            >
              {renderInlineNodes(cue.nodes, cue.key)}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Draws the active WebVTT cues of the player's hidden `<track>` in normal DOM over `<video>` so
 * Lar's synced size, color, and backdrop choices apply consistently across Safari, Chromium, and
 * Firefox regardless of OS caption overrides.
 */
export function SubtitleOverlay({
  video,
  trackId,
  style,
  delayMs,
  controls,
  raised,
  native,
}: SubtitleOverlayProps) {
  const [active, setActive] = useState<ReadonlyArray<CueSnapshot & object>>([]);
  const [insets, setInsets] = useState<PictureInsets>(ZERO_INSETS);
  const [lift, setLift] = useState<SubtitleLiftState>(INITIAL_SUBTITLE_LIFT);
  const activeBottomRef = useRef<ReadonlyArray<object>>([]);
  const targetLiftRef = useRef(0);

  useEffect(() => {
    if (video === null || trackId === null || native) {
      activeBottomRef.current = [];
      setActive([]);
      setLift(INITIAL_SUBTITLE_LIFT);

      return undefined;
    }

    let boundTrack: TextTrack | null = null;

    const syncCues = (): void => {
      const next = readActiveCues(boundTrack);
      const nextBottom = next.filter((cue) => cueRegion(cue) === "bottom");

      activeBottomRef.current = nextBottom;
      setActive(next);
      setLift((previous) => resolveSubtitleLift(previous, targetLiftRef.current, nextBottom));
    };

    const rebind = (): void => {
      const nextTrack = selectedTrack(video, trackId);

      if (nextTrack !== boundTrack) {
        boundTrack?.removeEventListener("cuechange", syncCues);
        boundTrack = nextTrack;
        boundTrack?.addEventListener("cuechange", syncCues);
      }

      syncCues();
    };

    rebind();
    video.textTracks.addEventListener("addtrack", rebind);
    video.textTracks.addEventListener("removetrack", rebind);
    video.textTracks.addEventListener("change", rebind);
    video.addEventListener("load", rebind, true);
    video.addEventListener("seeked", syncCues);

    return () => {
      boundTrack?.removeEventListener("cuechange", syncCues);
      video.textTracks.removeEventListener("addtrack", rebind);
      video.textTracks.removeEventListener("removetrack", rebind);
      video.textTracks.removeEventListener("change", rebind);
      video.removeEventListener("load", rebind, true);
      video.removeEventListener("seeked", syncCues);
    };
  }, [video, trackId, native, delayMs]);

  useEffect(() => {
    if (video === null || trackId === null || native) {
      targetLiftRef.current = 0;
      setInsets(ZERO_INSETS);
      setLift(INITIAL_SUBTITLE_LIFT);

      return undefined;
    }

    const measure = (): void => {
      const nextInsets = pictureInsets({
        clientWidth: video.clientWidth,
        clientHeight: video.clientHeight,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
      });

      setInsets((current) => (insetsEqual(current, nextInsets) ? current : nextInsets));

      let nextTarget = 0;

      if (raised && controls !== null && video.clientWidth > 0 && video.clientHeight > 0) {
        const covered =
          video.getBoundingClientRect().bottom -
          controls.getBoundingClientRect().top +
          CONTROLS_GAP_PX;

        if (covered > 0) nextTarget = covered;
      }

      targetLiftRef.current = nextTarget;
      setLift((previous) => resolveSubtitleLift(previous, nextTarget, activeBottomRef.current));
    };

    const observer = new ResizeObserver(measure);

    observer.observe(video);

    if (raised && controls !== null) observer.observe(controls);

    video.addEventListener("resize", measure);
    video.addEventListener("loadedmetadata", measure);
    video.ownerDocument.defaultView?.addEventListener("resize", measure);
    measure();

    return () => {
      observer.disconnect();
      video.removeEventListener("resize", measure);
      video.removeEventListener("loadedmetadata", measure);
      video.ownerDocument.defaultView?.removeEventListener("resize", measure);
    };
  }, [video, trackId, controls, raised, native]);

  if (native || trackId === null) return null;

  return (
    <SubtitleCueGroup
      cues={activeRenderedCues(active)}
      style={style}
      insets={insets}
      liftPx={lift.liftPx}
    />
  );
}
