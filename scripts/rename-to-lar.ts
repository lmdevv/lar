// Renames the product from [media] to Lar in the files git tracks or would track (ADS-443), one
// stage per pull request of the rename. A stage is a list of exact patterns, and the files and
// folders it moves. A run rewrites and moves only what still matches, so a second run changes
// nothing, and a branch cut before a stage landed catches up by rerunning that stage after its
// rebase.
//
//   node scripts/rename-to-lar.ts [stage...]          rewrite, with every stage when none is named
//   node scripts/rename-to-lar.ts --check [stage...]  print each line a run would still change and
//                                                     each file it would move, and exit 1 when
//                                                     there is one
//
// Stages:
//
//   scope    the workspace scope @media/* (and the interim @lar/*) becomes @lar-media/*, and the
//            root package media becomes lar
//   cli      the command media becomes lar, its npm package @lmdevv/media becomes @lmdevv/lar, and
//            its binaries, sign-in folder, agent skill, and Nix option follow
//   clients  the names clients store and the iOS identities: the browser's IndexedDB database and
//            its keys, the iOS apps' keychain keys and shared keychain group, the music tabs' Web
//            Lock, and the bundle ids dev.lmdevv.movies and dev.lmdevv.music, which become
//            dev.lmdevv.lar.movies and dev.lmdevv.lar.music
//   settings every environment setting and build argument named MEDIA_* becomes LAR_*
//
// After a run, `pnpm install` rewrites pnpm-lock.yaml from the package files, and `pnpm fmt`
// rewraps the lines the new names made shorter or longer. The script never writes the lockfile, and
// --check reads it.
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

interface Rule {
  readonly pattern: RegExp;
  readonly replacement: string;
  /** The one file the rule rewrites, at its path after the stage's moves; every file when absent. */
  readonly file?: string;
  /** The paths, after the stage's moves, the rule leaves alone. */
  readonly except?: RegExp;
}

interface Move {
  /** A file, or a folder whose files all move. */
  readonly from: string;
  readonly to: string;
}

interface Stage {
  readonly moves: ReadonlyArray<Move>;
  readonly rules: ReadonlyArray<Rule>;
}

const stages: ReadonlyMap<string, Stage> = new Map([
  [
    "scope",
    {
      moves: [],
      rules: [
        // The CLI's service keys name its npm package, @lmdevv/media, which this stage keeps.
        { pattern: /@media\/cli\//gu, replacement: "@lmdevv/media/" },
        // `\/` is the slash in a regular expression's source. CSS `@media (` queries have no slash.
        { pattern: /@(?:media|lar)(\\?\/)/gu, replacement: "@lar-media$1" },
        // The scope's own folder in a node_modules.
        {
          pattern: /node_modules\/@(?:media|lar)(?![\w.-])/gu,
          replacement: "node_modules/@lar-media",
        },
        { pattern: /"name": "media"/gu, replacement: '"name": "lar"', file: "package.json" },
      ],
    },
  ],
  [
    "cli",
    {
      moves: [
        { from: "apps/cli/skills/media", to: "apps/cli/skills/lar" },
        { from: "deploy/image/media-cli.sh", to: "deploy/image/lar-cli.sh" },
      ],
      rules: [
        // The npm package, which its service keys and packed tarball name, and the folder its
        // placeholder is published from.
        { pattern: /@lmdevv\/media(?![\w-])/gu, replacement: "@lmdevv/lar" },
        { pattern: /\blmdevv-media-/gu, replacement: "lmdevv-lar-" },
        { pattern: /\/tmp\/media-stage\b/gu, replacement: "/tmp/lar-stage" },
        // The bundle, the standalone binaries, and where each install puts the command.
        {
          pattern: /"media": "dist\//gu,
          replacement: '"lar": "dist/',
          file: "apps/cli/package.json",
        },
        { pattern: /(?<![\w.@-])media\.(js|mjs|cjs|blob)\b/gu, replacement: "lar.$1" },
        {
          pattern:
            /(?<![\w.@-])media-(?=linux-|darwin-|<os>-|\$\{process\.platform\}|\$\{\{ matrix\.target \}\})/gu,
          replacement: "lar-",
        },
        { pattern: /\bsha256sum media-\*/gu, replacement: "sha256sum lar-*" },
        { pattern: /(?<![\w.@-])media-cli(?!\w)/gu, replacement: "lar-cli" },
        {
          pattern: /(\/usr\/local\/bin|~\/\.local\/bin|\$out\/bin)\/media(?![\w.-])/gu,
          replacement: "$1/lar",
        },
        { pattern: /\$out\/lib\/media\//gu, replacement: "$out/lib/lar/" },
        {
          pattern: /mainProgram = "media"/gu,
          replacement: 'mainProgram = "lar"',
          file: "nix/cli.nix",
        },
        // The folder that holds each profile's sign-in.
        { pattern: /"media", "sessions"/gu, replacement: '"lar", "sessions"' },
        {
          pattern: /\?\? "", "media"\)/gu,
          replacement: '?? "", "lar")',
          file: "apps/cli/src/stack/core-stack.test.ts",
        },
        {
          pattern: /(XDG_CONFIG_HOME|~\/\.config|\/config)\/media(?![\w.-])/gu,
          replacement: "$1/lar",
        },
        // The agent skill.
        { pattern: /(?<![\w.-])skills\/media(?![\w-])/gu, replacement: "skills/lar" },
        { pattern: /"skills", "media"/gu, replacement: '"skills", "lar"' },
        {
          pattern: /^name: media$/gmu,
          replacement: "name: lar",
          file: "apps/cli/skills/lar/SKILL.md",
        },
        // The Nix option and Home Manager module that install the command. The server's module,
        // services.media, keeps its name.
        { pattern: /\bprograms\.media(?![\w-])/gu, replacement: "programs.lar" },
        {
          pattern: /\bhomeManagerModules\.media(?![\w-])/gu,
          replacement: "homeManagerModules.lar",
        },
        {
          pattern: /^(\s+)media = \.\/nix\/home-module\.nix;/gmu,
          replacement: "$1lar = ./nix/home-module.nix;",
          file: "flake.nix",
        },
        // The command's name before one of its top-level words or global flags, in help, errors,
        // scripts, and prose. `media service`, `media server`, and the Compose service `media`
        // keep theirs. A music test file's vendor says `media music tests`, and the media
        // service's registry has `media commands`, so those two words need the command's context.
        {
          pattern:
            /(?<![\w/.@$-])media(?= (?:(?:auth|admin|movies|logs|diagnostics|call|help|--help|-h|--version|--human|--json|--profile|--format|--verbose|<group>|<command>)(?![\w-])|\$\{))/gu,
          replacement: "lar",
        },
        { pattern: /(?<![\w/.@$-])media(?= music(?! tests)(?![\w-]))/gu, replacement: "lar" },
        { pattern: /(?<=`|\["|[Rr]un |\bin )media(?= commands(?![\w-]))/gu, replacement: "lar" },
        { pattern: /\bexec media media(?![\w-])/gu, replacement: "exec media lar" },
        { pattern: /\bUsage: media(?![\w-])/gu, replacement: "Usage: lar" },
        { pattern: /(?<=["'`])media: (?=[A-Z$])/gu, replacement: "lar: " },
        {
          pattern: /\["media", command\.path/gu,
          replacement: '["lar", command.path',
          file: "apps/cli/src/core/command.ts",
        },
        // ADR 0021's title, which the architecture overview repeats, keeps the name it chose.
        {
          pattern:
            /(?<!Ship one )`media(?=\\?` (?:CLI|binary|executable|invocation|process|runs|signing|lines?|command line)\b)/gu,
          replacement: "`lar",
        },
        { pattern: /(?<=after )`media`/gu, replacement: "`lar`" },
        { pattern: /<media args>/gu, replacement: "<lar args>" },
        // The name the CLI signs in with, which the device list and its approval page show.
        { pattern: /(?<![\w/.@$-])media CLI\b/gu, replacement: "Lar CLI" },
        // The CLI's tests, and the helpers in them that run it.
        {
          pattern: /describe\("the media (binary|command|skill)"/gu,
          replacement: 'describe("the lar $1"',
        },
        { pattern: /describe\("media's groups"/gu, replacement: 'describe("lar\'s groups"' },
        {
          pattern: /(?<![\w.])media(?= = \(|\()/gu,
          replacement: "lar",
          file: "apps/cli/src/cli.test.ts",
        },
        {
          pattern: /(?<![\w.])media(?= = \(|\()/gu,
          replacement: "lar",
          file: "apps/cli/src/core/core.test.ts",
        },
      ],
    },
  ],
  [
    "clients",
    {
      moves: [],
      rules: [
        // A key as code and docs quote it. The media service's names, such as `media.env`, differ.
        {
          pattern:
            /(?<=["'`])media\.(?=(?:device|session|phone|server|app|accessible|probe)\b|revoked:|signOut:|music\.connect\b)/gu,
          replacement: "lar.",
        },
        { pattern: /indexedDB\.open\("media"\)/gu, replacement: 'indexedDB.open("lar")' },
        { pattern: /IndexedDB database `media`/gu, replacement: "IndexedDB database `lar`" },
        // The lint plugin is named media too, so the database's name is renamed only where it
        // opens.
        {
          pattern: /name: "media",/gu,
          replacement: 'name: "lar",',
          file: "packages/ui/src/lib/browser-session.ts",
        },
        {
          pattern: /name: "media",/gu,
          replacement: 'name: "lar",',
          file: "apps/web/account/src/session/token-storage.test.ts",
        },
        {
          pattern: /const NAME = "media";/gu,
          replacement: 'const NAME = "lar";',
          file: "apps/web/account/src/session/testing/browser-tabs.ts",
        },
        { pattern: /dev\.lmdevv\.media\b/gu, replacement: "dev.lmdevv.lar" },
        { pattern: /dev\.lmdevv\.(movies|music)\b/gu, replacement: "dev.lmdevv.lar.$1" },
        // A script's bundle id built from the app's name, and its placeholder in prose.
        { pattern: /dev\.lmdevv\.(?=\$|<app>)/gu, replacement: "dev.lmdevv.lar." },
      ],
    },
  ],
  [
    "settings",
    {
      moves: [],
      rules: [
        // Every name a process reads from its environment: the media service's settings, the
        // image's and Caddy's, Compose's, the NixOS module's, the CLI's (`MEDIA_ARG_<FIELD>`
        // among them), the build's version argument, and the development, test, and CI tools'.
        // Code constants and the browser's MediaError codes only look alike. A name followed by
        // `+` is the Compose guard asking whether an .env still sets the old name.
        {
          pattern:
            /\bMEDIA_(?=[A-Z*])(?!(?:ROUTES|EXTENSIONS|ROW_ATTRIBUTE|OFFLINE_MESSAGE)\b|ERR_|[A-Z0-9_]*\+)/gu,
          replacement: "LAR_",
          // The web clients' MEDIA_BASE_URL is a constant, the media service's address in the
          // browser. Three decision records and the spikes' log name settings of the products
          // before the merge. The core's configure script reads the ticket keys' old name to move
          // them.
          except:
            /^(?:apps\/web\/[^/]+\/src\/|docs\/decisions\/00(?:10|14|16)-|docs\/spikes\.md$|packages\/platform\/scripts\/configure\.ts$)/u,
        },
        // The account client names the guest address's setting, which turns guest links on.
        { pattern: /\bMEDIA_(?=GUEST_URL\b)/gu, replacement: "LAR_" },
        // A verify-media test finds the helper's `env -u` line by the prefix alone.
        {
          pattern: /(?<=-u \(?)MEDIA_(?=["\\])/gu,
          replacement: "LAR_",
          file: ".agents/skills/verify-media/scripts/verify-media.test.mjs",
        },
      ],
    },
  ],
]);

/**
 * Files no stage rewrites: this script and its test, which spell out the old names, and the
 * decision records that chose the [media] names, which their amendments bring up to date.
 */
const kept: ReadonlySet<string> = new Set([
  "scripts/rename-to-lar.ts",
  "scripts/rename-to-lar.test.ts",
  "docs/decisions/0001-one-repo-named-media.md",
  "docs/decisions/0021-one-cli-and-one-agent-skill.md",
  "docs/decisions/0029-the-nixos-module-uses-media-names-beside-the-old-installs.md",
]);

const LOCKFILE = "pnpm-lock.yaml";

const usage = "usage: node scripts/rename-to-lar.ts [--check] [stage...]";

const args = process.argv.slice(2);

const check = args.includes("--check");

const named = args.filter((arg) => arg !== "--check");

if (named.some((name) => !stages.has(name))) {
  console.error(usage);
  console.error(`stages: ${[...stages.keys()].join(", ")}`);
  process.exit(2);
}

const chosen = (named.length === 0 ? [...stages.keys()] : named).flatMap((name) => {
  const stage = stages.get(name);

  return stage === undefined ? [] : [stage];
});

const rules = chosen.flatMap((stage) => stage.rules);

const moves = chosen.flatMap((stage) => stage.moves);

/** Where the file at `path` belongs after the chosen stages' moves. */
const destination = (path: string): string =>
  moves.reduce(
    (current, move) =>
      current === move.from || current.startsWith(`${move.from}/`)
        ? `${move.to}${current.slice(move.from.length)}`
        : current,
    path,
  );

/** `text`, from the file at `path`, with every rule for that file applied in order. */
const renamed = (path: string, text: string): string => {
  let result = text;

  for (const rule of rules) {
    if ((rule.file === undefined || rule.file === path) && rule.except?.test(path) !== true) {
      result = result.replace(rule.pattern, rule.replacement);
    }
  }

  return result;
};

/** Whether a file or a symlink is at `path`. */
const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * The file's text, or none for a symlink, a submodule, a deleted file, or a binary one. Latin-1
 * keeps every byte as it is, and the patterns are ASCII, so a rewrite never touches other bytes.
 */
const textOf = (path: string): string | undefined => {
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return undefined;

  const bytes = readFileSync(path);

  return bytes.includes(0) ? undefined : bytes.toString("latin1");
};

/** Each line of the file a run would change, as `path:line: text`; `to` is where it moves. */
const stale = (path: string, to: string, text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .flatMap((line, index) =>
      renamed(to, line) === line
        ? []
        : [`${path}:${String(index + 1)}: ${Buffer.from(line, "latin1").toString("utf8")}`],
    );

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const listed = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);

const paths = [...new Set(listed.split("\0"))].filter((path) => path !== "" && !kept.has(path));

if (check) {
  const lines = paths.flatMap((path) => {
    const to = destination(path);
    const moved = to !== path && present(path) ? [`${path}: moves to ${to}`] : [];
    const text = textOf(path);

    return [...moved, ...(text === undefined ? [] : stale(path, to, text))];
  });

  for (const line of lines) console.log(line);

  if (lines.length > 0) {
    console.error(`rename-to-lar: ${String(lines.length)} lines still match`);
    process.exitCode = 1;
  }
} else {
  let moved = 0;

  for (const path of paths) {
    const to = destination(path);

    if (to !== path && present(path)) {
      mkdirSync(dirname(to), { recursive: true });
      renameSync(path, to);
      moved += 1;
    }
  }

  // A moved folder left behind holds only the empty folders its files were in.
  for (const { from } of moves) {
    if (
      lstatSync(from, { throwIfNoEntry: false })?.isDirectory() === true &&
      readdirSync(from, { recursive: true, withFileTypes: true }).every((entry) =>
        entry.isDirectory(),
      )
    ) {
      rmSync(from, { recursive: true });
    }
  }

  let rewritten = 0;

  for (const path of new Set(paths.map(destination))) {
    const text = path === LOCKFILE ? undefined : textOf(path);

    if (text === undefined) continue;

    const result = renamed(path, text);

    if (result !== text) {
      writeFileSync(path, result, "latin1");
      rewritten += 1;
    }
  }

  if (moved > 0) console.log(`rename-to-lar: moved ${String(moved)} files`);

  console.log(`rename-to-lar: rewrote ${String(rewritten)} files`);

  if (rewritten > 0) console.log("rename-to-lar: run pnpm fmt to rewrap the lines it changed");

  const lockfile = textOf(LOCKFILE);

  if (lockfile !== undefined && renamed(LOCKFILE, lockfile) !== lockfile) {
    console.log(`rename-to-lar: run pnpm install to rewrite ${LOCKFILE}`);
  }
}
