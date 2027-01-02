import { useEffect, useState } from "react";
import { Text as Span, View } from "react-native";

import { Text } from "@/components/ui/text";
import type { PlaybackPreferences } from "@lar-media/movies-core/preferences";
import { cuesAt, parseWebVtt } from "@lar-media/movies-core/player/webvtt";
import type { Cue } from "@lar-media/movies-core/player/webvtt";

/** Props for `SubtitleOverlay`. */
export interface SubtitleOverlayProps {
  /** The WebVTT URL of the text track shown, or null for none. */
  readonly url: string | null;
  readonly preview: boolean;
  readonly style: PlaybackPreferences["subtitleStyle"];
  readonly positionSeconds: number;
  readonly delayMs: number;
  /** The controls are up, so the cues sit above the scrubber. */
  readonly raised: boolean;
}

const useCues = (url: string | null): ReadonlyArray<Cue> => {
  const [loaded, setLoaded] = useState<{
    readonly url: string;
    readonly cues: ReadonlyArray<Cue>;
  } | null>(null);

  useEffect(() => {
    if (url === null) return undefined;

    const controller = new AbortController();

    const load = async (): Promise<void> => {
      try {
        const response = await fetch(url, { signal: controller.signal });
        const text = response.ok ? await response.text() : "";

        setLoaded({ url, cues: parseWebVtt(text) });
      } catch {
        if (!controller.signal.aborted) setLoaded({ url, cues: [] });
      }
    };

    void load();

    return () => {
      controller.abort();
    };
  }, [url]);

  return loaded !== null && loaded.url === url ? loaded.cues : [];
};

/** The subtitles showing now. */
export function SubtitleOverlay({
  url,
  style,
  preview,
  positionSeconds,
  delayMs,
  raised,
}: SubtitleOverlayProps) {
  const cues = useCues(url);
  const showing = cuesAt(cues, positionSeconds, delayMs);

  if (showing.length === 0) return null;

  const variant = { small: "labelStrong", medium: "bodyStrong", large: "subheading" } as const;

  const shadow =
    style.backdrop === "shadow"
      ? { textShadowColor: "black", textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 3 }
      : undefined;

  return (
    <View
      pointerEvents="none"
      className={`absolute left-0 items-center ${preview ? "right-80 bottom-8 px-6" : raised ? "right-0 bottom-36 px-24" : "right-0 bottom-8 px-24"}`}
    >
      <View
        className={`items-center rounded-control px-2 py-1 ${style.backdrop === "box" ? "bg-scrim" : ""}`}
      >
        {showing.flatMap((cue) =>
          cue.lines.map((spans, line) => (
            <Text
              key={`${String(cue.start)}-${String(line)}`}
              variant={variant[style.size]}
              style={{ color: style.color === "yellow" ? "#fde047" : "white", ...shadow }}
              tone="onMedia"
              className="text-center"
            >
              {spans.map((span, index) => (
                <Span key={String(index)} className={span.italic ? "italic" : ""}>
                  {span.text}
                </Span>
              ))}
            </Text>
          )),
        )}
      </View>
    </View>
  );
}
