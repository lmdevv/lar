import { Check, ChevronRight, Ellipsis } from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import type { ReactElement, ReactNode } from "react";
import { Pressable, View } from "react-native";
import type { GestureResponderEvent } from "react-native";

/** An action VoiceOver offers on a row, with what it does. */
export interface AccessibilityAction {
  readonly name: string;
  readonly label: string;
  readonly run: () => void;
}

import type { ArtistLine } from "@/lib/handoff";

import { ArtistAvatar } from "./artist-avatar";
import { Artwork } from "./artwork";
import { Icon } from "./icon";
import { IconButton } from "./icon-button";
import { Text } from "./text";
import type { TextTone } from "./text";

/** What sits in a row's leading lane. */
type RowLeading =
  | { readonly kind: "art"; readonly url: string | null; readonly recyclingKey?: string }
  | { readonly kind: "artist"; readonly artist: ArtistLine }
  | {
      readonly kind: "icon";
      readonly icon: LucideIcon;
      readonly tone?: TextTone;
      /** Transport glyphs and a liked heart are drawn filled. */
      readonly filled?: boolean;
    };

type RowTrailing =
  | {
      /** Decorative trailing content, such as `RowChevron` or `RowCheck`; a tap on it presses the row. */
      readonly trailing?: ReactNode;
      readonly trailingAction?: never;
    }
  | {
      readonly trailing?: never;
      /** An action with its own press, such as `RowMore` or a drag grip; VoiceOver reads it apart from the row. */
      readonly trailingAction?: ReactNode;
    };

export type RowProps = RowTrailing & {
  readonly title: string;
  readonly subtitle?: string;
  /** Muted by default; a failed download's subtitle is danger. */
  readonly subtitleTone?: TextTone;
  /** A 12pt glyph before the subtitle, such as a song's download state. */
  readonly subtitleGlyph?: ReactNode;
  readonly leading?: RowLeading;
  /**
   * A muted figure before the trailing lane: a count at 14/20 (`callout`, D09) or a size in mono
   * (D10). With a detail and no trailing content, the row drops the empty lane and the figure meets
   * the edge. The row's default label reads it after the subtitle.
   */
  readonly detail?: { readonly text: string; readonly variant: "callout" | "mono" } | undefined;
  /** The playing row: accent title at semibold. */
  readonly active?: boolean;
  /** A row that can't be used now, such as a song not downloaded while offline (D11, D13). */
  readonly dimmed?: boolean;
  readonly onPress?: ((press: GestureResponderEvent) => void) | undefined;
  /** The finger went down on a pressable row, before it is known to be a tap. */
  readonly onPressIn?: (() => void) | undefined;
  readonly onLongPress?: (() => void) | undefined;
  /**
   * Wraps the row's content, one view, in its touch-and-hold menu (`RowMenuLink`). The row stays
   * the button, so VoiceOver reads it as one element.
   */
  readonly menuAround?: ((content: ReactElement) => ReactElement) | undefined;
  /** Spoken after the label, such as how to reach the row's actions. */
  readonly accessibilityHint?: string | undefined;
  /** Actions VoiceOver offers on the row, such as More. */
  readonly accessibilityActions?: ReadonlyArray<AccessibilityAction> | undefined;
  /** Read instead of the title, subtitle, and detail, when they don't say enough. */
  readonly accessibilityLabel?: string | undefined;
};

function Leading({ leading }: { readonly leading: RowLeading }) {
  if (leading.kind === "art") {
    return (
      <Artwork
        url={leading.url}
        className="size-12 shrink-0 rounded-md"
        recyclingKey={leading.recyclingKey}
      />
    );
  }

  if (leading.kind === "artist") {
    return <ArtistAvatar artist={leading.artist} size="sm" className="shrink-0" />;
  }

  return (
    <View className="w-8 shrink-0 items-center">
      <Icon icon={leading.icon} tone={leading.tone ?? "default"} filled={leading.filled ?? false} />
    </View>
  );
}

/** A list row; pressable when it has `onPress`. */
export function Row({
  title,
  subtitle,
  subtitleTone = "muted",
  subtitleGlyph,
  leading,
  trailing,
  trailingAction,
  detail,
  active = false,
  dimmed = false,
  onPress,
  onPressIn,
  onLongPress,
  menuAround,
  accessibilityHint,
  accessibilityActions,
  accessibilityLabel,
}: RowProps) {
  const action = trailingAction ?? undefined;

  const content = (
    <>
      {leading === undefined ? null : <Leading leading={leading} />}
      <View className="min-w-0 flex-1">
        <Text
          variant={active ? "bodyStrong" : "bodyMedium"}
          tone={active ? "accent" : "default"}
          numberOfLines={1}
        >
          {title}
        </Text>
        {subtitle === undefined ? null : subtitleGlyph === undefined ? (
          <Text variant="secondary" tone={subtitleTone} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : (
          <View className="flex-row items-center gap-1">
            {subtitleGlyph}
            <Text variant="secondary" tone={subtitleTone} numberOfLines={1} className="shrink">
              {subtitle}
            </Text>
          </View>
        )}
      </View>
      {detail === undefined ? null : (
        <Text variant={detail.variant} tone="muted" className="shrink-0">
          {detail.text}
        </Text>
      )}
      {action !== undefined || (detail !== undefined && trailing === undefined) ? null : (
        <View className="w-8 shrink-0 items-center">{trailing}</View>
      )}
    </>
  );

  const label =
    accessibilityLabel ??
    [title, subtitle, detail?.text].filter((part) => part !== undefined && part !== "").join(", ");

  const pressable = onPress !== undefined || onLongPress !== undefined || menuAround !== undefined;

  const layout = "flex-row items-center gap-3 py-2";
  const inset = action === undefined ? "" : "pr-3";

  // A menu's preview and items render beside its content, so the content's view holds the gap.
  const target =
    menuAround === undefined
      ? `min-w-0 flex-1 ${layout} ${inset}`
      : `min-w-0 flex-1 justify-center ${inset}`;

  return (
    <View
      className={`min-h-row-touch flex-row border-b border-border ${dimmed ? "opacity-disabled" : ""}`}
    >
      <Pressable
        accessibilityRole={pressable ? "button" : "none"}
        accessibilityLabel={label}
        accessibilityHint={accessibilityHint}
        accessibilityActions={accessibilityActions?.map(({ name, label: spoken }) => ({
          name,
          label: spoken,
        }))}
        onAccessibilityAction={
          accessibilityActions === undefined
            ? undefined
            : (event) =>
                accessibilityActions
                  .find(({ name }) => name === event.nativeEvent.actionName)
                  ?.run()
        }
        pointerEvents={pressable ? "auto" : "box-none"}
        onPress={onPress}
        onPressIn={onPressIn}
        onLongPress={onLongPress}
        className={pressable ? `${target} active:opacity-60` : target}
      >
        {menuAround === undefined ? content : menuAround(<View className={layout}>{content}</View>)}
      </Pressable>
      {action === undefined ? null : (
        <View className="w-8 shrink-0 items-center justify-center py-2">{action}</View>
      )}
    </View>
  );
}

/** The trailing chevron of a row that opens a page. */
export function RowChevron() {
  return <Icon icon={ChevronRight} size="inline" />;
}

/** The trailing accent check of the selected row. */
export function RowCheck() {
  return <Icon icon={Check} tone="accent" size="inline" />;
}

/** The `trailingAction` ellipsis that opens a row's actions, with a 44pt target over the 32pt lane. */
export function RowMore({
  label,
  onPress,
}: {
  readonly label: string;
  readonly onPress: () => void;
}) {
  return <IconButton icon={Ellipsis} label={label} tone="muted" size="inline" onPress={onPress} />;
}
