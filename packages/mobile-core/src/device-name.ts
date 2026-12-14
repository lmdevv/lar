const MAX_NAME_LENGTH = 80;

/** Names an app in the device registry, keeping its label even when the phone's name is long. */
export const mobileDeviceName = (
  name: string | null,
  fallback: string,
  app: "Movies" | "Music",
): string => {
  const suffix = ` (${app})`;
  const named = name?.trim() ?? "";

  const base = (named === "" ? fallback : named)
    .slice(0, MAX_NAME_LENGTH - suffix.length)
    .replace(/[\uD800-\uDBFF]$/u, "");

  return `${base.trimEnd()}${suffix}`;
};
