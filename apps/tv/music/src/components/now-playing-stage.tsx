import type { QueueItemId, TrackId } from "@lar-media/music-core/models";
import type { QueueItem } from "@lar-media/music-core/player/player-state";
import { lyricLineState, lyricsMoment } from "@lar-media/player/lyrics";
import type { LyricLine, LyricsAnswer } from "@lar-media/player/lyrics";
import { FocusRow } from "@lar-media/tv-ui/controls";
import { TV_MARGIN_X, TvMessage } from "@lar-media/tv-ui/layout";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ComponentRef } from "react";
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { SCRUBBER_TOP } from "@/components/now-playing-controls";
import { formatClock } from "@/lib/routes";
import {
  fitWholeRows,
  lyricLineOpacity,
  sameArtUrl,
  splitPlainLyrics,
  trackArtistSubtitle,
} from "@/lib/shelves";

const COVER_TOP = 110;

const CLEARANCE_ABOVE_SCRUBBER = 40;

const QUEUE_HEADING_HEIGHT = 42;

const QUEUE_HEADING_GAP = 14;

const QUEUE_SIDE_BLEED = 40;

const QUEUE_MAX_LIST_HEIGHT =
  SCRUBBER_TOP - CLEARANCE_ABOVE_SCRUBBER - COVER_TOP - QUEUE_HEADING_HEIGHT - QUEUE_HEADING_GAP;

const DEFAULT_STAGE_HEIGHT = 760;

const ACTIVE_ANCHOR_RATIO = 0.4;

const COMPACT_ROW_HEIGHT = 88;

const SUBTITLED_ROW_HEIGHT = 98;

const ART_ROW_HEIGHT = 100;

function SyncedLyricsView({
  trackId,
  lines,
  positionMs,
}: {
  readonly trackId: TrackId;
  readonly lines: ReadonlyArray<LyricLine>;
  readonly positionMs: number;
}) {
  const theme = useTvTheme();
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const lineOffsetsRef = useRef<Map<number, number>>(new Map());
  const lastScrolledRef = useRef("");
  const [stageHeight, setStageHeight] = useState(DEFAULT_STAGE_HEIGHT);

  const anchor = Math.round(stageHeight * ACTIVE_ANCHOR_RATIO);
  const moment = lyricsMoment(lines, positionMs);
  const activeLine = moment.started;
  const focalIndex = activeLine >= 0 ? activeLine : 0;
  const scrollKey = `${String(activeLine)}:${String(anchor)}`;

  useEffect(() => {
    lineOffsetsRef.current.clear();
    lastScrolledRef.current = "";
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [trackId]);

  useEffect(() => {
    if (activeLine < 0) {
      if (lastScrolledRef.current === "") return;

      lastScrolledRef.current = "";
      scrollRef.current?.scrollTo({ y: 0, animated: true });

      return;
    }

    const offset = lineOffsetsRef.current.get(activeLine);

    if (offset === undefined || lastScrolledRef.current === scrollKey) return;

    lastScrolledRef.current = scrollKey;
    scrollRef.current?.scrollTo({ y: Math.max(0, offset - anchor), animated: true });
  }, [activeLine, anchor, scrollKey]);

  return (
    <ScrollView
      ref={scrollRef}
      style={styles.lyricsColumn}
      showsVerticalScrollIndicator={false}
      onLayout={(event) => {
        const nextHeight = event.nativeEvent.layout.height;

        if (nextHeight > 0) setStageHeight(nextHeight);
      }}
      contentContainerStyle={{
        paddingTop: anchor,
        paddingBottom: Math.round(stageHeight * (1 - ACTIVE_ANCHOR_RATIO)),
        gap: 32,
      }}
    >
      {lines.map((line, index) => {
        const state = lyricLineState(index, moment);
        const active = state === "active";

        const opacity = active ? 1 : lyricLineOpacity(index - focalIndex, state === "past");

        return (
          <Text
            key={`${String(line.startMs)}:${String(index)}`}
            onLayout={(event) => {
              const y = event.nativeEvent.layout.y;

              lineOffsetsRef.current.set(index, y);

              if (index === activeLine && lastScrolledRef.current !== scrollKey) {
                lastScrolledRef.current = scrollKey;
                scrollRef.current?.scrollTo({ y: Math.max(0, y - anchor), animated: false });
              }
            }}
            style={[styles.syncedLine, { color: theme.text, opacity }]}
          >
            {line.text}
          </Text>
        );
      })}
    </ScrollView>
  );
}

function PlainLyricsBlock({
  text,
  onInteract,
}: {
  readonly text: string;
  readonly onInteract: () => void;
}) {
  const theme = useTvTheme();
  const [focused, setFocused] = useState(false);

  return (
    <Pressable
      accessibilityRole="text"
      onFocus={() => {
        setFocused(true);
        onInteract();
      }}
      onBlur={() => setFocused(false)}
      onPress={onInteract}
      style={styles.plainBlock}
    >
      <Text style={[styles.plainLine, { color: focused ? theme.text : theme.textMuted }]}>
        {text}
      </Text>
    </Pressable>
  );
}

function PlainLyricsView({
  text,
  onInteract,
}: {
  readonly text: string;
  readonly onInteract: () => void;
}) {
  const blocks = useMemo(() => splitPlainLyrics(text), [text]);

  return (
    <ScrollView
      style={styles.lyricsColumn}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={styles.plainScroll}
    >
      {blocks.map((block, index) => (
        <PlainLyricsBlock
          key={`${String(index)}:${block.slice(0, 16)}`}
          text={block}
          onInteract={onInteract}
        />
      ))}
    </ScrollView>
  );
}

const plainLyricsOf = (answer: LyricsAnswer): string | null => {
  if (answer === "loading" || answer === "failed") return null;

  if (answer.status === "pending" && answer.fallback?.body.type === "plain") {
    return answer.fallback.body.text;
  }

  if (answer.status === "plain" && answer.main.body.type === "plain") {
    return answer.main.body.text;
  }

  return null;
};

/** Props for `NowPlayingLyrics`. */
export interface NowPlayingLyricsProps {
  readonly trackId: TrackId;
  readonly answer: LyricsAnswer;
  readonly positionMs: number;
  readonly onRetry?: (() => void) | undefined;
  readonly onInteract: () => void;
}

/** Renders synced lyrics pinned at 40% height, or focus-scrollable plain lyrics. */
export function NowPlayingLyrics({
  trackId,
  answer,
  positionMs,
  onRetry,
  onInteract,
}: NowPlayingLyricsProps) {
  if (answer === "loading") return null;

  if (answer === "failed") {
    return (
      <View style={styles.lyricsColumn}>
        <TvMessage
          title="Lyrics did not load"
          actions={onRetry === undefined ? undefined : [{ label: "Try again", onPress: onRetry }]}
        />
      </View>
    );
  }

  if (answer.status === "synced" && answer.main.body.type === "synced") {
    return (
      <SyncedLyricsView trackId={trackId} lines={answer.main.body.lines} positionMs={positionMs} />
    );
  }

  const plainText = plainLyricsOf(answer);

  if (plainText !== null) {
    return <PlainLyricsView text={plainText} onInteract={onInteract} />;
  }

  return null;
}

/** Props for `NowPlayingQueue`. */
export interface NowPlayingQueueProps {
  readonly items: ReadonlyArray<QueueItem>;
  readonly currentArtist: string;
  readonly currentArtUrl: string | null;
  /** One-based queue position of the first item in `items`. */
  readonly startPosition: number;
  readonly onJump: (itemId: QueueItemId) => void;
  readonly onInteract: () => void;
}

/**
 * Up Next, level with the cover and as tall as the whole rows that fit above the scrubber. Rows
 * drop the artwork and artist when every song shares the playing one's.
 */
export function NowPlayingQueue({
  items,
  currentArtist,
  currentArtUrl,
  startPosition,
  onJump,
  onInteract,
}: NowPlayingQueueProps) {
  const theme = useTvTheme();

  if (items.length === 0) {
    return (
      <View style={styles.emptyQueue}>
        <Text style={[TYPE.heading, { color: theme.textSubtle }]}>Nothing up next</Text>
      </View>
    );
  }

  const oneCover = items.every((item) => sameArtUrl(item.artUrl, currentArtUrl));

  const oneArtist = items.every(
    (item) => trackArtistSubtitle(item.artist, currentArtist) === undefined,
  );

  const numberedHeight = oneArtist ? COMPACT_ROW_HEIGHT : SUBTITLED_ROW_HEIGHT;

  const { height } = fitWholeRows(
    QUEUE_MAX_LIST_HEIGHT,
    oneCover ? numberedHeight : ART_ROW_HEIGHT,
  );

  return (
    <View style={styles.queueColumn}>
      <Text style={[TYPE.heading, styles.queueHeading, { color: theme.textMuted }]}>Up Next</Text>

      <FlatList
        data={items}
        keyExtractor={(item) => item.itemId}
        showsVerticalScrollIndicator={false}
        style={[styles.queueList, { height }]}
        contentContainerStyle={styles.queueContent}
        renderItem={({ item, index }) => (
          <FocusRow
            leadingImageUrl={oneCover ? undefined : item.artUrl}
            leadingText={oneCover ? String(startPosition + index) : undefined}
            title={item.title}
            subtitle={oneArtist ? undefined : item.artist}
            detail={formatClock(item.durationMs)}
            onFocus={onInteract}
            onPress={() => onJump(item.itemId)}
          />
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  lyricsColumn: {
    flex: 1,
    marginTop: 60,
    marginBottom: 32,
    marginLeft: 100,
    marginRight: TV_MARGIN_X,
  },
  syncedLine: {
    fontFamily: "InterTight-ExtraBold",
    fontSize: 64,
    lineHeight: 80,
    letterSpacing: -1.8,
  },
  plainScroll: {
    paddingTop: 50,
    paddingBottom: 120,
    gap: 32,
  },
  plainBlock: {
    paddingVertical: 6,
  },
  plainLine: {
    fontFamily: "InterTight-SemiBold",
    fontSize: 34,
    lineHeight: 48,
    letterSpacing: -0.4,
  },
  queueColumn: {
    flex: 1,
    marginTop: COVER_TOP,
    marginLeft: 100,
    marginRight: TV_MARGIN_X,
  },
  queueHeading: {
    marginBottom: QUEUE_HEADING_GAP,
  },
  queueList: {
    flexGrow: 0,
    marginHorizontal: -QUEUE_SIDE_BLEED,
  },
  queueContent: {
    paddingHorizontal: QUEUE_SIDE_BLEED,
  },
  emptyQueue: {
    flex: 1,
    marginTop: COVER_TOP,
    marginLeft: 100,
    marginRight: TV_MARGIN_X,
  },
});
