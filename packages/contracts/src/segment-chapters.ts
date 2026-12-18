import { foldSearchText } from "./search-text";
import type { MediaSegment, SegmentKind } from "./segments";

interface Chapter {
  readonly title: string | null;
  readonly startMs: number;
  readonly endMs: number;
}

// Match whole names. A scene called "After the Credits" or "Opening Night" is still a scene.
const labels = [
  [
    "intro",
    [
      "intro",
      "opening",
      "op",
      "opening theme",
      "opening song",
      "opening credits",
      "main titles",
      "title sequence",
      "theme song",
      "créditos iniciales",
      "cabecera",
      "abertura",
      "créditos iniciais",
      "générique de début",
      "générique d'ouverture",
      "vorspann",
      "sigla iniziale",
      "titoli di testa",
      "заставка",
      "опенинг",
      "オープニング",
      "オープニングテーマ",
      "OPテーマ",
      "片头",
      "片頭",
      "片头曲",
      "片頭曲",
      "오프닝",
    ],
  ],
  [
    "recap",
    [
      "recap",
      "previously",
      "previously on",
      "previous episode",
      "resumen",
      "anteriormente",
      "en episodios anteriores",
      "précédemment",
      "précédemment dans",
      "récapitulatif",
      "résumé",
      "rückblick",
      "bisher",
      "riassunto",
      "nelle puntate precedenti",
      "resumo",
      "nos episódios anteriores",
      "в предыдущих сериях",
      "前回までのあらすじ",
      "前回のあらすじ",
      "あらすじ",
      "前情提要",
      "前情回顾",
      "前情回顧",
      "지난 이야기",
    ],
  ],
  [
    "credits",
    [
      "credits",
      "end credits",
      "ending credits",
      "closing credits",
      "final credits",
      "end titles",
      "credit roll",
      "outro",
      "ed",
      "ending",
      "ending theme",
      "ending song",
      "créditos",
      "créditos finales",
      "créditos finais",
      "générique de fin",
      "abspann",
      "titoli di coda",
      "eindtitels",
      "титры",
      "эндинг",
      "エンディング",
      "エンディングテーマ",
      "EDテーマ",
      "エンドロール",
      "スタッフロール",
      "片尾",
      "片尾曲",
      "엔딩",
      "엔딩 크레딧",
    ],
  ],
  [
    "preview",
    [
      "preview",
      "next time",
      "next episode",
      "next episode preview",
      "on the next episode",
      "avance",
      "próximo episodio",
      "próximo capítulo",
      "prochain épisode",
      "vorschau",
      "anteprima",
      "в следующей серии",
      "予告",
      "次回予告",
      "下集预告",
      "下集預告",
      "다음 회 예고",
    ],
  ],
  [
    "commercial",
    [
      "commercial",
      "commercials",
      "commercial break",
      "ad break",
      "advertisements",
      "ads",
      "cm",
      "publicidad",
      "publicidade",
      "publicité",
      "werbung",
      "werbepause",
      "pubblicità",
      "реклама",
      "コマーシャル",
      "广告",
      "廣告",
      "광고",
    ],
  ],
] as const satisfies ReadonlyArray<readonly [SegmentKind, ReadonlyArray<string>]>;

const labelKey = (text: string): string =>
  foldSearchText(text.normalize("NFKC"))
    .replaceAll(/[\p{P}\s]+/gu, " ")
    .trim();

const kinds = new Map<string, SegmentKind>(
  labels.flatMap(([kind, names]) => names.map((name) => [labelKey(name), kind] as const)),
);

const kindOf = (title: string | null): SegmentKind | undefined => {
  if (title === null || title.length > 128) return undefined;

  const name = labelKey(title)
    .replace(/^(?:chapter )?\d{1,3} /u, "")
    .replace(/^(op|ed|cm) ?\d{1,2}$/u, "$1");

  return kinds.get(name);
};

// A chapter name alone is weak evidence when its position or length doesn't fit its role.
// Bound openings after cold opens, recaps at the head and previews and credits at the tail.
const plausible = (kind: SegmentKind, chapter: Chapter, durationMs: number): boolean => {
  const { startMs, endMs } = chapter;
  const length = endMs - startMs;

  if (length < 5000) return false;

  switch (kind) {
    case "intro":
      return startMs <= 900_000 && endMs <= durationMs * 0.5 && length <= 240_000;
    case "recap":
      return startMs <= 300_000 && endMs <= durationMs * 0.35 && length <= 300_000;
    case "credits":
      return startMs >= durationMs * 0.65 && length <= 1_200_000;
    case "preview":
      return startMs >= durationMs * 0.7 && length <= 180_000;
    case "commercial":
      return length <= Math.min(300_000, durationMs * 0.25);
    default:
      return false;
  }
};

/**
 * Skip candidates from one file's named chapters. A reversed, overlapping or out-of-file
 * chapter invalidates the timeline. Every chapter after credits, even an unnamed one, protects
 * the remaining footage. Allow a second of muxer padding only after the last chapter.
 */
export const classifyChapters = (
  chapters: ReadonlyArray<Chapter>,
  durationMs: number,
): MediaSegment[] => {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) return [];

  const segments: MediaSegment[] = [];
  let previousEnd = 0;

  for (const chapter of chapters) {
    const { title, startMs, endMs } = chapter;

    if (
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startMs < previousEnd ||
      endMs <= startMs ||
      endMs > durationMs
    )
      return [];

    previousEnd = endMs;
    const kind = kindOf(title);

    if (kind === undefined || !plausible(kind, chapter, durationMs)) continue;

    const span = { source: "chapter", confidence: 0.95, startMs, endMs } as const;

    if (kind === "credits") {
      const final = chapter === chapters.at(-1) && durationMs - endMs <= 1000;
      segments.push({ ...span, kind, final });
    } else {
      segments.push({ ...span, kind });
    }
  }

  return segments;
};
