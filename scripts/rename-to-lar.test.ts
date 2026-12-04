import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("rename-to-lar.ts", import.meta.url));

/**
 * The environment without git's own variables. A commit hook sets them to this repository's index,
 * and the temporary repository's git calls must not reach it.
 */
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);

interface Fixture {
  readonly path: string;
  /** Where the file is after the `cli` stage. */
  readonly cliPath: string;
  readonly before: string;
  /** After the `scope` stage. */
  readonly scope: string;
  /** After the `scope` and `cli` stages. */
  readonly cli: string;
  /** After the `scope`, `cli`, and `clients` stages. */
  readonly clients: string;
  /** After the `scope`, `cli`, `clients`, and `settings` stages. */
  readonly settings: string;
}

/** A fixture file; a stage that leaves it alone needs no text of its own. */
const fixture = (file: {
  readonly path: string;
  readonly cliPath?: string;
  readonly before: string;
  readonly scope?: string;
  readonly cli?: string;
  readonly clients?: string;
  readonly settings?: string;
}): Fixture => {
  const scope = file.scope ?? file.before;
  const cli = file.cli ?? scope;
  const clients = file.clients ?? cli;

  return {
    path: file.path,
    cliPath: file.cliPath ?? file.path,
    before: file.before,
    scope,
    cli,
    clients,
    settings: file.settings ?? clients,
  };
};

const files: ReadonlyArray<Fixture> = [
  {
    path: "packages/sdk/src/interim.ts",
    before: 'import { Release } from "@lar/contracts/release";\n',
    scope: 'import { Release } from "@lar-media/contracts/release";\n',
  },
  {
    path: "package.json",
    before:
      '{\n  "name": "media",\n  "type": "module",\n  "devDependencies": { "@media/config": "workspace:*" }\n}\n',
    scope:
      '{\n  "name": "lar",\n  "type": "module",\n  "devDependencies": { "@lar-media/config": "workspace:*" }\n}\n',
  },
  {
    path: "packages/ui/package.json",
    before: '{\n  "name": "@media/ui"\n}\n',
    scope: '{\n  "name": "@lar-media/ui"\n}\n',
  },
  {
    path: "apps/web/src/page.tsx",
    before: 'import { Button } from "@media/ui/components/button";\n',
    scope: 'import { Button } from "@lar-media/ui/components/button";\n',
  },
  {
    path: "apps/web/src/styles.css",
    before: "@media (min-width: 40rem) {\n  a {\n    color: red;\n  }\n}\n",
  },
  {
    path: "apps/cli/src/output.ts",
    before: 'Context.Service<Output, Interface>()("@media/cli/Output");\n',
    scope: 'Context.Service<Output, Interface>()("@lmdevv/media/Output");\n',
    cli: 'Context.Service<Output, Interface>()("@lmdevv/lar/Output");\n',
  },
  {
    path: "packages/sdk/src/import-boundary.test.ts",
    before: 'const imports = /from "@media\\/(platform|server)/u;\n',
    scope: 'const imports = /from "@lar-media\\/(platform|server)/u;\n',
  },
  {
    path: "deploy/Dockerfile",
    before: [
      "RUN mkdir -p /out/node_modules/@media && cp -r config /out/node_modules/@media/config",
      "COPY deploy/image/media-cli.sh /usr/local/bin/media",
      "",
    ].join("\n"),
    scope: [
      "RUN mkdir -p /out/node_modules/@lar-media && cp -r config /out/node_modules/@lar-media/config",
      "COPY deploy/image/media-cli.sh /usr/local/bin/media",
      "",
    ].join("\n"),
    cli: [
      "RUN mkdir -p /out/node_modules/@lar-media && cp -r config /out/node_modules/@lar-media/config",
      "COPY deploy/image/lar-cli.sh /usr/local/bin/lar",
      "",
    ].join("\n"),
  },
  {
    path: ".github/ci.yml",
    before:
      'pnpm --filter "@media/mobile-$APP" bundle\nnpx @lmdevv/media\ncurl https://u:p@media.example\n',
    scope:
      'pnpm --filter "@lar-media/mobile-$APP" bundle\nnpx @lmdevv/media\ncurl https://u:p@media.example\n',
    cli: 'pnpm --filter "@lar-media/mobile-$APP" bundle\nnpx @lmdevv/lar\ncurl https://u:p@media.example\n',
  },
  {
    path: "apps/cli/package.json",
    before:
      '{\n  "name": "media",\n  "bin": { "media": "dist/media.js" },\n  "files": ["skills"]\n}\n',
    cli: '{\n  "name": "media",\n  "bin": { "lar": "dist/lar.js" },\n  "files": ["skills"]\n}\n',
  },
  {
    path: "docs/decisions/0001-one-repo-named-media.md",
    before:
      "- Workspace scope `@media/*`.\n- CLI binary `media`.\n- Shared keychain group `dev.lmdevv.media`.\n",
  },
  {
    path: "docs/decisions/0021-one-cli-and-one-agent-skill.md",
    before: "- One CLI binary, `media`, published as `@lmdevv/media`.\n",
  },
  {
    path: "pnpm-lock.yaml",
    before: "  '@media/config':\n    specifier: workspace:*\n",
  },
  {
    path: ".github/release.yml",
    before: [
      'pnpm --filter @lmdevv/media pack --pack-destination "$RUNNER_TEMP"',
      'npm publish "$RUNNER_TEMP/lmdevv-media-$version.tgz" --provenance',
      "BINARY: apps/cli/dist/sea/media-${{ matrix.target }}",
      'cd "$RUNNER_TEMP/dist" && sha256sum media-* | tee SHA256SUMS',
      '"$BINARY" --help | grep -q "Usage: media"',
      "The image \\`ghcr.io/lmdevv/media:$version\\` and \\`github:lmdevv/media\\` include the \\`media\\` CLI.",
      "",
    ].join("\n"),
    cli: [
      'pnpm --filter @lmdevv/lar pack --pack-destination "$RUNNER_TEMP"',
      'npm publish "$RUNNER_TEMP/lmdevv-lar-$version.tgz" --provenance',
      "BINARY: apps/cli/dist/sea/lar-${{ matrix.target }}",
      'cd "$RUNNER_TEMP/dist" && sha256sum lar-* | tee SHA256SUMS',
      '"$BINARY" --help | grep -q "Usage: lar"',
      "The image \\`ghcr.io/lmdevv/media:$version\\` and \\`github:lmdevv/media\\` include the \\`lar\\` CLI.",
      "",
    ].join("\n"),
  },
  {
    path: "README.md",
    before: [
      "`media` runs everything the app can. In the image: `docker compose exec media media auth login`.",
      "`docker compose exec media media` runs as root; `docker compose logs media` shows the service.",
      "npm install -g @lmdevv/media, or `media-<os>-<arch>` (`media-darwin-arm64` on a Mac):",
      "curl -fLO https://github.com/lmdevv/media/releases/latest/download/media-linux-x64",
      "mkdir -p ~/.local/bin && install -m 755 media-linux-x64 ~/.local/bin/media",
      "`homeManagerModules.media` with `programs.media`, beside `services.media`.",
      "Logins stay in `~/.config/media`; `media --help` lists `media <group>` and `media logs`.",
      "The media service, Intel's media driver, registry `media` commands, and media commands stay.",
      "Agents follow [apps/cli/skills/media/SKILL.md](apps/cli/skills/media/SKILL.md).",
      "",
    ].join("\n"),
    cli: [
      "`lar` runs everything the app can. In the image: `docker compose exec media lar auth login`.",
      "`docker compose exec media lar` runs as root; `docker compose logs media` shows the service.",
      "npm install -g @lmdevv/lar, or `lar-<os>-<arch>` (`lar-darwin-arm64` on a Mac):",
      "curl -fLO https://github.com/lmdevv/media/releases/latest/download/lar-linux-x64",
      "mkdir -p ~/.local/bin && install -m 755 lar-linux-x64 ~/.local/bin/lar",
      "`homeManagerModules.lar` with `programs.lar`, beside `services.media`.",
      "Logins stay in `~/.config/lar`; `lar --help` lists `lar <group>` and `lar logs`.",
      "The media service, Intel's media driver, registry `media` commands, and media commands stay.",
      "Agents follow [apps/cli/skills/lar/SKILL.md](apps/cli/skills/lar/SKILL.md).",
      "",
    ].join("\n"),
  },
  {
    path: "docs/architecture.md",
    before: [
      "  cli/  the `media` binary and the agent skill",
      "| [0021](decisions/0021-one-cli-and-one-agent-skill.md) | Ship one `media` CLI and one agent skill |",
      "",
    ].join("\n"),
    cli: [
      "  cli/  the `lar` binary and the agent skill",
      "| [0021](decisions/0021-one-cli-and-one-agent-skill.md) | Ship one `media` CLI and one agent skill |",
      "",
    ].join("\n"),
  },
  {
    path: "apps/cli/src/cli.ts",
    before: [
      "const close = grouped.map((words) => `media ${words}`);",
      "yield* output.err(`media: ${report.message}`);",
      '"Usage: media call <command-name>\\n\\nRun media commands for every name.",',
      '"Troubleshooting the media server",',
      "",
    ].join("\n"),
    cli: [
      "const close = grouped.map((words) => `lar ${words}`);",
      "yield* output.err(`lar: ${report.message}`);",
      '"Usage: lar call <command-name>\\n\\nRun lar commands for every name.",',
      '"Troubleshooting the media server",',
      "",
    ].join("\n"),
  },
  {
    path: "apps/cli/src/config.ts",
    before: [
      'const path = join(configHome, "media", "sessions", `${named}.json`);',
      "const pending = yield* platform.session.startDeviceSignIn(`media CLI on ${hostname()}`);",
      "readonly media: <A>(call: MediaCall<A>) => Effect.Effect<A>;",
      "/** The target of `--profile` (or `MEDIA_PROFILE`): the profile's file, overridden by `MEDIA_*`. */",
      "",
    ].join("\n"),
    cli: [
      'const path = join(configHome, "lar", "sessions", `${named}.json`);',
      "const pending = yield* platform.session.startDeviceSignIn(`Lar CLI on ${hostname()}`);",
      "readonly media: <A>(call: MediaCall<A>) => Effect.Effect<A>;",
      "/** The target of `--profile` (or `MEDIA_PROFILE`): the profile's file, overridden by `MEDIA_*`. */",
      "",
    ].join("\n"),
    settings: [
      'const path = join(configHome, "lar", "sessions", `${named}.json`);',
      "const pending = yield* platform.session.startDeviceSignIn(`Lar CLI on ${hostname()}`);",
      "readonly media: <A>(call: MediaCall<A>) => Effect.Effect<A>;",
      "/** The target of `--profile` (or `LAR_PROFILE`): the profile's file, overridden by `LAR_*`. */",
      "",
    ].join("\n"),
  },
  {
    path: "apps/cli/src/cli.test.ts",
    before: [
      "const media = (...argv: ReadonlyArray<string>) => runInProcess(argv, env);",
      'describe("the media command", () => {',
      '  expect((await media("--help")).stdout).toContain("Usage: media <group> <command> [flags]");',
      '  expect((await media("logs")).stderr.startsWith("media: Not signed in")).toBe(true);',
      "  const found = connection.media(call);",
      "",
    ].join("\n"),
    cli: [
      "const lar = (...argv: ReadonlyArray<string>) => runInProcess(argv, env);",
      'describe("the lar command", () => {',
      '  expect((await lar("--help")).stdout).toContain("Usage: lar <group> <command> [flags]");',
      '  expect((await lar("logs")).stderr.startsWith("lar: Not signed in")).toBe(true);',
      "  const found = connection.media(call);",
      "",
    ].join("\n"),
  },
  {
    path: "apps/media/src/music/testing/flac-comments.ts",
    before: 'const vendor = Buffer.from("media music tests");\n',
  },
  {
    path: "apps/cli/skills/media/SKILL.md",
    cliPath: "apps/cli/skills/lar/SKILL.md",
    before: [
      "---",
      "name: media",
      "description: Control a Lar server with the `media` CLI.",
      "---",
      "",
      "Skip this when `media --version` works. Read `references/music.md` for `media music`.",
      "",
    ].join("\n"),
    cli: [
      "---",
      "name: lar",
      "description: Control a Lar server with the `lar` CLI.",
      "---",
      "",
      "Skip this when `lar --version` works. Read `references/music.md` for `lar music`.",
      "",
    ].join("\n"),
  },
  {
    path: "apps/cli/skills/media/references/music.md",
    cliPath: "apps/cli/skills/lar/references/music.md",
    before: "- CLI: `media music albums list`\n",
    cli: "- CLI: `lar music albums list`\n",
  },
  {
    path: "deploy/image/media-cli.sh",
    cliPath: "deploy/image/lar-cli.sh",
    before: '# `docker compose exec media media ...`\nexec node /app/cli/media.mjs "$@"\n',
    cli: '# `docker compose exec media lar ...`\nexec node /app/cli/lar.mjs "$@"\n',
  },
  {
    path: "nix/cli.nix",
    before: [
      'pname = "media-cli";',
      'install -Dm644 apps/cli/dist/media.js "$out/lib/media/media.mjs"',
      'makeWrapper ${lib.getExe nodejs_24} "$out/bin/media" --add-flags "$out/lib/media/media.mjs"',
      'mainProgram = "media";',
      "",
    ].join("\n"),
    cli: [
      'pname = "lar-cli";',
      'install -Dm644 apps/cli/dist/lar.js "$out/lib/lar/lar.mjs"',
      'makeWrapper ${lib.getExe nodejs_24} "$out/bin/lar" --add-flags "$out/lib/lar/lar.mjs"',
      'mainProgram = "lar";',
      "",
    ].join("\n"),
  },
  {
    path: "nix/package.nix",
    before: 'makeWrapper ${lib.getExe nodejs} $out/bin/media-server \\\nmainProgram = "media";\n',
  },
  {
    path: "flake.nix",
    before: [
      "nixosModules.media = import ./nix/module.nix;",
      "homeManagerModules = {",
      "  media = ./nix/home-module.nix;",
      "  default = self.homeManagerModules.media;",
      "};",
      "services.media.enable = true;",
      "programs.media.enable = false;",
      "",
    ].join("\n"),
    cli: [
      "nixosModules.media = import ./nix/module.nix;",
      "homeManagerModules = {",
      "  lar = ./nix/home-module.nix;",
      "  default = self.homeManagerModules.lar;",
      "};",
      "services.media.enable = true;",
      "programs.lar.enable = false;",
      "",
    ].join("\n"),
  },
  {
    path: "scripts/stack-e2e.sh",
    before: [
      `check "the CLI reports the version" '[[ "$(in_media media --version)" == "$release" ]]'`,
      "in_media find /data/server/config/media/sessions -type f",
      "docker compose exec -u movies media vainfo",
      "",
    ].join("\n"),
    cli: [
      `check "the CLI reports the version" '[[ "$(in_media lar --version)" == "$release" ]]'`,
      "in_media find /data/server/config/lar/sessions -type f",
      "docker compose exec -u movies media vainfo",
      "",
    ].join("\n"),
  },
  {
    path: "packages/sdk/src/token-storage.ts",
    before:
      'const DEVICE = "media.device";\nconst REVOKED = "media.revoked:";\nconst PENDING = "media.signOut:";\n',
    clients:
      'const DEVICE = "lar.device";\nconst REVOKED = "lar.revoked:";\nconst PENDING = "lar.signOut:";\n',
  },
  {
    path: "packages/ui/src/lib/browser-session.ts",
    before: 'const shared = await openIndexedDb({\n  name: "media",\n',
    clients: 'const shared = await openIndexedDb({\n  name: "lar",\n',
  },
  {
    path: "apps/web/account/e2e/account.spec.ts",
    before: 'const opening = indexedDB.open("media");\nconst read = kv.get("media.session");\n',
    clients: 'const opening = indexedDB.open("lar");\nconst read = kv.get("lar.session");\n',
  },
  {
    path: "packages/mobile-core/src/records.ts",
    before:
      'const CONNECTION_KEY = "media.server";\nconst appKey = (server: string): string => `media.app.${server}`;\n',
    clients:
      'const CONNECTION_KEY = "lar.server";\nconst appKey = (server: string): string => `lar.app.${server}`;\n',
  },
  {
    path: "packages/player/src/use-connect.ts",
    before: 'const LEAD_LOCK = "media.music.connect";\n',
    clients: 'const LEAD_LOCK = "lar.music.connect";\n',
  },
  {
    path: "apps/mobile/music/app.json",
    before:
      '"scheme": "music",\n"bundleIdentifier": "dev.lmdevv.music",\n"$(AppIdentifierPrefix)dev.lmdevv.music",\n"$(AppIdentifierPrefix)dev.lmdevv.media"\n',
    clients:
      '"scheme": "music",\n"bundleIdentifier": "dev.lmdevv.lar.music",\n"$(AppIdentifierPrefix)dev.lmdevv.lar.music",\n"$(AppIdentifierPrefix)dev.lmdevv.lar"\n',
  },
  {
    path: ".agents/skills/verify-media/scripts/verify-media.sh",
    before:
      '# The bundle identifier is `dev.lmdevv.<app>`.\nxcrun simctl terminate $id dev.lmdevv.$app\nlog show --predicate \'subsystem == "dev.lmdevv.launch-clock"\'\ndocker build --label "media.verify.run=$run"\n',
    clients:
      '# The bundle identifier is `dev.lmdevv.lar.<app>`.\nxcrun simctl terminate $id dev.lmdevv.lar.$app\nlog show --predicate \'subsystem == "dev.lmdevv.launch-clock"\'\ndocker build --label "media.verify.run=$run"\n',
  },
  {
    path: "docs/decisions/0020-branded-clients-with-one-sign-in.md",
    before:
      "One origin's IndexedDB database `media` holds the record.\n\n| `media.revoked:<session>` | a sign-out |\n",
    clients:
      "One origin's IndexedDB database `lar` holds the record.\n\n| `lar.revoked:<session>` | a sign-out |\n",
  },
  {
    path: "oxlint.config.ts",
    before: '{ name: "media", specifier: "./tools/oxlint/media/index.ts" },\n',
  },
  {
    path: "apps/media/src/config.ts",
    before:
      'const file = "media.env";\nconst base = process.env.MEDIA_BASE_URL;\nnavigator.mediaSession.metadata = metadata;\n',
    settings:
      'const file = "media.env";\nconst base = process.env.LAR_BASE_URL;\nnavigator.mediaSession.metadata = metadata;\n',
  },
  {
    path: "deploy/compose/compose.yaml",
    before: [
      "x-old-settings: ${MEDIA_BASE_URL+${SETTINGS_RENAMED?rename MEDIA_ to LAR_: sed -i 's/^MEDIA_/LAR_/' .env}}",
      "    image: ${MEDIA_IMAGE:-ghcr.io/lmdevv/media:latest}",
      "      MEDIA_BASE_URL: ${MEDIA_BASE_URL:-http://localhost:8080}",
      '      - "${MEDIA_BIND:-127.0.0.1}:${MEDIA_PORT:-8080}:8080"',
      "",
    ].join("\n"),
    settings: [
      "x-old-settings: ${MEDIA_BASE_URL+${SETTINGS_RENAMED?rename MEDIA_ to LAR_: sed -i 's/^MEDIA_/LAR_/' .env}}",
      "    image: ${LAR_IMAGE:-ghcr.io/lmdevv/media:latest}",
      "      LAR_BASE_URL: ${LAR_BASE_URL:-http://localhost:8080}",
      '      - "${LAR_BIND:-127.0.0.1}:${LAR_PORT:-8080}:8080"',
      "",
    ].join("\n"),
  },
  {
    path: "deploy/image/Dockerfile",
    before: [
      "ENV MEDIA_BASE_URL=http://localhost:8080",
      "ARG MEDIA_VERSION=",
      "RUN VITE_PLATFORM_URL=__MEDIA_CONVEX_URL__ pnpm build",
      "",
    ].join("\n"),
    settings: [
      "ENV LAR_BASE_URL=http://localhost:8080",
      "ARG LAR_VERSION=",
      "RUN VITE_PLATFORM_URL=__MEDIA_CONVEX_URL__ pnpm build",
      "",
    ].join("\n"),
  },
  {
    path: "deploy/image/rootfs/etc/caddy/Caddyfile",
    before: ":{$MEDIA_PORT:8080} {\n\tbind {$MEDIA_BIND:0.0.0.0}\n",
    settings: ":{$LAR_PORT:8080} {\n\tbind {$LAR_BIND:0.0.0.0}\n",
  },
  {
    path: "nix/module.nix",
    before: [
      'media_ticket_keys="$(media-core-convex env get MEDIA_TICKET_KEYS)"',
      "        MEDIA_BIND = cfg.listenAddress;",
      "",
    ].join("\n"),
    settings: [
      'media_ticket_keys="$(media-core-convex env get LAR_TICKET_KEYS)"',
      "        LAR_BIND = cfg.listenAddress;",
      "",
    ].join("\n"),
  },
  {
    path: "apps/media/src/media-config.ts",
    before: [
      'const mediaBaseUrl = yield* Config.URL("MEDIA_BASE_URL");',
      'const mediaTicketKeys = yield* Config.option(Config.Redacted("MEDIA_TICKET_KEYS"));',
      "",
    ].join("\n"),
    settings: [
      'const mediaBaseUrl = yield* Config.URL("LAR_BASE_URL");',
      'const mediaTicketKeys = yield* Config.option(Config.Redacted("LAR_TICKET_KEYS"));',
      "",
    ].join("\n"),
  },
  {
    path: "packages/commands/src/cli.ts",
    before: [
      "/** `MEDIA_ARG_` and the field in upper snake case: `newPassword` is `MEDIA_ARG_NEW_PASSWORD`. */",
      'const variable = `MEDIA_ARG_${kebab(field.name).replaceAll("-", "_").toUpperCase()}`;',
      "",
    ].join("\n"),
    settings: [
      "/** `LAR_ARG_` and the field in upper snake case: `newPassword` is `LAR_ARG_NEW_PASSWORD`. */",
      'const variable = `LAR_ARG_${kebab(field.name).replaceAll("-", "_").toUpperCase()}`;',
      "",
    ].join("\n"),
  },
  {
    path: ".agents/skills/verify-media/scripts/verify-media.test.mjs",
    before: [
      "const env = { ...process.env, MEDIA_VERIFY_RUN: `test-${process.pid}` };",
      'const line = execFileSync("grep", ["-A1", "^  env -u MEDIA_", helper], { encoding: "utf8" });',
      "assert.deepEqual([...line.matchAll(/-u (MEDIA_\\w+)/g)].map((match) => match[1]), FOREIGN_SETTINGS);",
      "",
    ].join("\n"),
    settings: [
      "const env = { ...process.env, LAR_VERIFY_RUN: `test-${process.pid}` };",
      'const line = execFileSync("grep", ["-A1", "^  env -u LAR_", helper], { encoding: "utf8" });',
      "assert.deepEqual([...line.matchAll(/-u (LAR_\\w+)/g)].map((match) => match[1]), FOREIGN_SETTINGS);",
      "",
    ].join("\n"),
  },
  {
    path: "apps/web/account/e2e/media-server.ts",
    before: 'const url = env["MEDIA_BASE_URL"] ?? "";\n',
    settings: 'const url = env["LAR_BASE_URL"] ?? "";\n',
  },
  {
    path: "apps/web/movies/.env.example",
    before:
      "# images build with a placeholder that startup replaces with MEDIA_BASE_URL/convex.\nVITE_MEDIA_BASE_URL=\n",
    settings:
      "# images build with a placeholder that startup replaces with LAR_BASE_URL/convex.\nVITE_MEDIA_BASE_URL=\n",
  },
  {
    path: "apps/web/account/src/components/admin/guests.tsx",
    before: "<Muted>Set MEDIA_GUEST_URL to allow guest links.</Muted>\n",
    settings: "<Muted>Set LAR_GUEST_URL to allow guest links.</Muted>\n",
  },
  {
    path: "docs/decisions/0011-one-ticket-format-for-every-byte.md",
    before: "- **Keys.** `MEDIA_TICKET_KEYS` holds `<kid>:<key>` entries separated by commas.\n",
    settings: "- **Keys.** `LAR_TICKET_KEYS` holds `<kid>:<key>` entries separated by commas.\n",
  },
  // The names that only look alike: the web clients' constant, code constants, the browser's
  // MediaError codes, settings of the products before the merge, and the ticket keys' old name in
  // the step that moves them.
  {
    path: "apps/web/movies/src/env.ts",
    before: [
      "const configuredMediaUrl = ENV.VITE_MEDIA_BASE_URL;",
      'export const MEDIA_BASE_URL = configuredMediaUrl === "" ? window.location.origin : configuredMediaUrl;',
      "",
    ].join("\n"),
  },
  {
    path: "packages/player/src/html-audio-engine.ts",
    before: [
      'if (error?.code === MediaError.MEDIA_ERR_NETWORK) return "network";',
      "fetch(`${baseUrl}${MEDIA_ROUTES.health}`);",
      `const MEDIA_OFFLINE_MESSAGE = "Can't reach the media server. Retrying.";`,
      "",
    ].join("\n"),
  },
  {
    path: "apps/media/src/library/library-scanner.ts",
    before:
      'const MEDIA_EXTENSIONS = new Set(["mkv"]);\nconst MEDIA_ROW_ATTRIBUTE = "data-media-row";\n',
  },
  {
    path: "docs/decisions/0016-one-config-shape-and-aligned-versions.md",
    before: [
      "- **Config.** One environment prefix (`MEDIA_`, ADR 0001), one public URL, and one port.",
      "- Movies' `MEDIA_BASE_URL` and music's `MEDIA_DATA_DIR` meant other things.",
      "",
    ].join("\n"),
  },
  {
    path: "docs/spikes.md",
    before:
      "  variables (JWT keys, `PLAYBACK_TOKEN_SECRET`, `MEDIA_SERVICE_API_KEY`, `SITE_URL`,\n",
  },
  {
    path: "packages/platform/scripts/configure.ts",
    before: 'if (!names.has(TICKET_KEYS_SETTING) && names.has("MEDIA_TICKET_KEYS")) {\n',
  },
].map(fixture);

/** The order git lists paths in. */
const byPath = (left: Fixture, right: Fixture): number =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repository with a copy of the script and every fixture file in its `before` form. */
const repository = (): string => {
  const root = mkdtempSync(join(tmpdir(), "rename-to-lar-"));

  roots.push(root);
  mkdirSync(join(root, "scripts"));
  copyFileSync(script, join(root, "scripts/rename-to-lar.ts"));

  for (const file of files) {
    mkdirSync(dirname(join(root, file.path)), { recursive: true });
    writeFileSync(join(root, file.path), file.before);
  }

  execFileSync("git", ["init", "--quiet"], { cwd: root, env });
  execFileSync("git", ["add", "."], { cwd: root, env });

  return root;
};

const run = (root: string, ...args: ReadonlyArray<string>) =>
  spawnSync("node", [join(root, "scripts/rename-to-lar.ts"), ...args], { encoding: "utf8", env });

const contents = (root: string, at: "path" | "cliPath" = "path") =>
  files.map((file) => readFileSync(join(root, file[at]), "utf8"));

/** The lockfile as `pnpm install` writes it after the `scope` stage. */
const installed = (root: string) =>
  writeFileSync(
    join(root, "pnpm-lock.yaml"),
    "  '@lar-media/config':\n    specifier: workspace:*\n",
  );

describe("rename-to-lar.ts", { timeout: 30_000 }, () => {
  it("renames the workspace scope and the root package, and nothing else", () => {
    const root = repository();

    const { status, stdout } = run(root, "scope");

    expect({ status, stdout }).toEqual({
      status: 0,
      stdout: [
        "rename-to-lar: rewrote 8 files",
        "rename-to-lar: run pnpm fmt to rewrap the lines it changed",
        "rename-to-lar: run pnpm install to rewrite pnpm-lock.yaml",
        "",
      ].join("\n"),
    });
    expect(contents(root)).toEqual(files.map((file) => file.scope));
  });

  it("renames the command, its package, binaries, sign-in folder, and Nix option, and moves its skill", () => {
    const root = repository();

    run(root, "scope");

    const { status, stdout } = run(root, "cli");

    expect({ status, stdout }).toEqual({
      status: 0,
      stdout: [
        "rename-to-lar: moved 3 files",
        "rename-to-lar: rewrote 16 files",
        "rename-to-lar: run pnpm fmt to rewrap the lines it changed",
        "",
      ].join("\n"),
    });
    expect(contents(root, "cliPath")).toEqual(files.map((file) => file.cli));
    expect(
      ["apps/cli/skills/media", "deploy/image/media-cli.sh"].filter((path) =>
        existsSync(join(root, path)),
      ),
    ).toEqual([]);
  });

  it("renames the names clients store and the iOS identities, and nothing else", () => {
    const root = repository();

    run(root, "scope", "cli");

    const { status, stdout } = run(root, "clients");

    expect({ status, stdout }).toEqual({
      status: 0,
      stdout: [
        "rename-to-lar: rewrote 8 files",
        "rename-to-lar: run pnpm fmt to rewrap the lines it changed",
        "",
      ].join("\n"),
    });
    expect(contents(root, "cliPath")).toEqual(files.map((file) => file.clients));
  });

  it("changes nothing on a second run", () => {
    const root = repository();

    run(root);

    const { status, stdout } = run(root);

    expect({ status, stdout }).toEqual({
      status: 0,
      stdout:
        "rename-to-lar: rewrote 0 files\nrename-to-lar: run pnpm install to rewrite pnpm-lock.yaml\n",
    });
    expect(contents(root, "cliPath")).toEqual(files.map((file) => file.settings));
  });

  it("reports what still names the old scope, the lockfile included", () => {
    const root = repository();

    expect(run(root, "--check", "scope")).toMatchObject({
      status: 1,
      stdout: [
        '.github/ci.yml:1: pnpm --filter "@media/mobile-$APP" bundle',
        'apps/cli/src/output.ts:1: Context.Service<Output, Interface>()("@media/cli/Output");',
        'apps/web/src/page.tsx:1: import { Button } from "@media/ui/components/button";',
        "deploy/Dockerfile:1: RUN mkdir -p /out/node_modules/@media && cp -r config /out/node_modules/@media/config",
        'package.json:2:   "name": "media",',
        'package.json:4:   "devDependencies": { "@media/config": "workspace:*" }',
        'packages/sdk/src/import-boundary.test.ts:1: const imports = /from "@media\\/(platform|server)/u;',
        'packages/sdk/src/interim.ts:1: import { Release } from "@lar/contracts/release";',
        'packages/ui/package.json:2:   "name": "@media/ui"',
        "pnpm-lock.yaml:1:   '@media/config':",
        "",
      ].join("\n"),
    });

    run(root, "scope");
    installed(root);

    expect(run(root, "--check", "scope")).toMatchObject({ status: 0, stdout: "", stderr: "" });
  });

  it("reports each line the cli stage would still change, and each file it would move", () => {
    const root = repository();

    run(root, "scope");
    installed(root);

    const changed = files.toSorted(byPath).flatMap((file) => {
      const after = file.cli.split("\n");
      const moved = file.cliPath === file.path ? [] : [`${file.path}: moves to ${file.cliPath}`];

      return moved.concat(
        file.scope
          .split("\n")
          .flatMap((line, index) =>
            line === after[index] ? [] : [`${file.path}:${String(index + 1)}: ${line}`],
          ),
      );
    });

    expect(run(root, "--check", "cli")).toMatchObject({
      status: 1,
      stdout: [...changed, ""].join("\n"),
    });

    run(root, "cli");

    expect(run(root, "--check", "scope", "cli")).toMatchObject({
      status: 0,
      stdout: "",
      stderr: "",
    });
  });

  it("reports each line the clients stage would still change", () => {
    const root = repository();

    run(root, "scope", "cli");
    installed(root);

    const changed = files.toSorted(byPath).flatMap((file) => {
      const after = file.clients.split("\n");

      return file.cli
        .split("\n")
        .flatMap((line, index) =>
          line === after[index] ? [] : [`${file.cliPath}:${String(index + 1)}: ${line}`],
        );
    });

    expect(run(root, "--check", "clients")).toMatchObject({
      status: 1,
      stdout: [...changed, ""].join("\n"),
    });

    run(root, "clients");

    expect(run(root, "--check", "scope", "cli", "clients")).toMatchObject({
      status: 0,
      stdout: "",
      stderr: "",
    });
  });

  it("renames every MEDIA_ setting to LAR_, and leaves the names that only look alike", () => {
    const root = repository();

    run(root, "scope", "cli", "clients");

    const { status, stdout } = run(root, "settings");

    expect({ status, stdout }).toEqual({
      status: 0,
      stdout: [
        "rename-to-lar: rewrote 13 files",
        "rename-to-lar: run pnpm fmt to rewrap the lines it changed",
        "",
      ].join("\n"),
    });
    expect(contents(root, "cliPath")).toEqual(files.map((file) => file.settings));
  });

  it("reports each line the settings stage would still change, and none once every stage ran", () => {
    const root = repository();

    run(root, "scope", "cli", "clients");
    installed(root);

    const changed = files
      .toSorted((left, right) =>
        left.cliPath < right.cliPath ? -1 : left.cliPath > right.cliPath ? 1 : 0,
      )
      .flatMap((file) => {
        const after = file.settings.split("\n");

        return file.clients
          .split("\n")
          .flatMap((line, index) =>
            line === after[index] ? [] : [`${file.cliPath}:${String(index + 1)}: ${line}`],
          );
      });

    expect(run(root, "--check", "settings")).toMatchObject({
      status: 1,
      stdout: [...changed, ""].join("\n"),
    });

    run(root, "settings");

    expect(run(root, "--check")).toMatchObject({ status: 0, stdout: "", stderr: "" });
  });

  it("refuses a stage it doesn't know", () => {
    const root = repository();

    expect(run(root, "unknown")).toMatchObject({ status: 2, stdout: "" });
    expect(contents(root)).toEqual(files.map((file) => file.before));
  });
});
