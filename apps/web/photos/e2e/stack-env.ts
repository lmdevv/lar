import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));

const readEnvFile = (path: string): ReadonlyMap<string, string> => {
  if (!existsSync(path)) return new Map();

  return new Map(
    readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line) => {
        const separator = line.indexOf("=");

        return separator > 0
          ? [[line.slice(0, separator), line.slice(separator + 1)] as const]
          : [];
      }),
  );
};

/** What the suite needs from `scripts/dev-stack.sh up`. */
export interface StackEnv {
  readonly platformUrl: string;
  readonly adminKey: string;
  readonly mediaUrl: string;
  readonly signInUrl: string;
  /** The photos dev server's port; it serves `/photos/` and passes the rest to the account's. */
  readonly photosPort: number;
  readonly accountUrl: string;
  /** The media server's own environment. */
  readonly mediaEnv: Readonly<Record<string, string>>;
}

/** The stack's settings, or null when this worktree has no stack. */
export const stackEnv = (): StackEnv | null => {
  const web = readEnvFile(join(repoRoot, "apps/web/photos/.env.local"));
  const platform = readEnvFile(join(repoRoot, "packages/platform/.env.local"));
  const media = readEnvFile(join(repoRoot, "apps/media/.env.local"));
  const platformUrl = web.get("VITE_PLATFORM_URL");
  const mediaUrl = web.get("VITE_MEDIA_BASE_URL");
  const signInUrl = web.get("VITE_SIGN_IN_URL");
  const photosPort = web.get("PHOTOS_PORT");
  const accountUrl = web.get("ACCOUNT_DEV_URL");
  const adminKey = platform.get("CONVEX_SELF_HOSTED_ADMIN_KEY");

  if (
    platformUrl === undefined ||
    mediaUrl === undefined ||
    signInUrl === undefined ||
    photosPort === undefined ||
    accountUrl === undefined ||
    adminKey === undefined ||
    media.size === 0
  ) {
    return null;
  }

  return {
    platformUrl,
    adminKey,
    mediaUrl,
    signInUrl,
    photosPort: Number(photosPort),
    accountUrl,
    mediaEnv: Object.fromEntries(media),
  };
};
