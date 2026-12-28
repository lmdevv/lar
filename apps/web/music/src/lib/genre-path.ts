const PLAIN = /[A-Za-z0-9-]/;

/**
 * A genre's name as one path segment: ASCII letters, digits, and `-` as they are, a space as `_`,
 * and every other UTF-8 byte as `~` and two hex digits. No browser, router, proxy, or file server
 * decodes or splits it, and it never reads as `..` or as a file name with an extension, which the
 * media service answers with a 404.
 */
export const genrePath = (name: string): string =>
  Array.from(new TextEncoder().encode(name), (byte) => {
    const character = String.fromCodePoint(byte);

    if (character === " ") return "_";

    return PLAIN.test(character) ? character : `~${byte.toString(16).padStart(2, "0")}`;
  }).join("");

/** The name `genrePath` wrote; a segment it did not write reads as itself, a name typed by hand. */
export const genreOfPath = (segment: string): string => {
  const encoded = segment.replaceAll("%", "%25").replaceAll("_", " ").replaceAll("~", "%");

  try {
    return decodeURIComponent(encoded);
  } catch {
    return segment;
  }
};
