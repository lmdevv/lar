/**
 * What an iPhone's JavaScript, Hermes, lacks and a browser has: `toSorted`, though not the other
 * methods that give a changed copy of an array, and all of `Intl` but three. Tests run in Node,
 * which has them all, so code that an app ships is searched for these instead.
 */
export const MISSING_IN_HERMES =
  /\.toSorted\(|\bIntl\.(?!(?:DateTimeFormat|NumberFormat|Collator)\b)/u;
