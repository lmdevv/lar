const MAX_NAME_LENGTH = 64;

/** Names an app in the device registry, keeping its label even when the phone's name is long. */
export const mobileDeviceName = (
  name: string | null,
  fallback: string,
  app: "Movies" | "Music" | "Photos",
): string => {
  const suffix = ` (${app})`;
  const named = name?.normalize("NFKC").trim() ?? "";
  const room = MAX_NAME_LENGTH - suffix.length;

  const base = Array.from(named === "" ? fallback.normalize("NFKC") : named)
    .slice(0, room)
    .join("");

  return `${base.trimEnd()}${suffix}`;
};
