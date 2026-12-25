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
//   install  how people install it: the image ghcr.io/lmdevv/media becomes ghcr.io/lmdevv/lar, the
//            repository lmdevv/media becomes lmdevv/lar, and the Compose project, service, and
//            volumes, the image's user, and the NixOS module, its package, units, user, and
//            folders take lar names
//
// CI and the pre-commit hook run --check with every stage, so a branch written against the old
// names fails until it reruns the stages.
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
  [
    "install",
    {
      moves: [],
      rules: [
        // The image and the repository. The demo libraries' images keep the names they were
        // published under, ghcr.io/lmdevv/media-demo-library among them.
        { pattern: /ghcr\.io\/lmdevv\/media(?![\w-])/gu, replacement: "ghcr.io/lmdevv/lar" },
        {
          pattern: /(github\.com[/:]|github:)lmdevv\/media(?![\w-])/gu,
          replacement: "$1lmdevv/lar",
        },
        { pattern: /the repository `media`/gu, replacement: "the repository `lar`" },
        { pattern: /\bcd media(?=-\d|[\s/]|$)/gmu, replacement: "cd lar" },
        { pattern: /(?<=lmdevv\/lar )media-(?=\d)/gu, replacement: "lar-" },
        {
          pattern: /`media\/\$\{packageJson\.version\}/gu,
          replacement: "`lar/${packageJson.version}",
          file: "apps/media/src/music/lyrics/lrclib-client.ts",
        },
        // The image's user, which keeps uid 1000 so a volume's files keep their owner, and its
        // runtime folder. The media service's own names stay: its s6 service and bundle (media,
        // /app/media), its state (/data/server/media), its key, and its settings (media.env).
        { pattern: /\bmedia:media\b/gu, replacement: "lar:lar" },
        {
          pattern:
            /(?<=--re[ug]id=|\s-[og] |-user |-group |id -[gu] |--gid (?:1000 |"\$pgid" )?|nologin |-f1\)" )media(?![\w-])/gu,
          replacement: "lar",
          // Only in the image and the scripts that run commands in it.
          except: /^(?!deploy\/image\/|scripts\/stack-e2e\.sh$)/u,
        },
        { pattern: /\bthe media user\b/gu, replacement: "the lar user" },
        {
          pattern: /exec -u movies media /gu,
          replacement: "exec -u lar lar ",
          file: "docs/homelab.md",
        },
        // Both installs' runtime folders: the image's /run/media and the module's /run/media-*.
        { pattern: /\/run\/media(?![\w.])/gu, replacement: "/run/lar" },
        // The Compose project, its service, in the files that define it and the commands that name
        // it, and its volumes.
        {
          pattern: /^name: media$/gmu,
          replacement: "name: lar",
          file: "deploy/compose/compose.yaml",
        },
        { pattern: /^([ \t]+)media:$/gmu, replacement: "$1lar:" },
        {
          pattern:
            /(?<=\bcompose\b[^\n|;#`]*?\b(?:exec|logs|restart|ps|stop|start|kill|cp)\b[^\n|;#`]*? )media(?=[\s:"'`)]|$)/gmu,
          replacement: "lar",
        },
        { pattern: /(?<=# )media(?= turns \(healthy\))/gu, replacement: "lar" },
        {
          pattern: /(?<=the project )`media`|`media`(?= (?:service|container|image)\b)/gu,
          replacement: "`lar`",
        },
        { pattern: /(?<=\b(?:the|one) )`media`$/gmu, replacement: "`lar`" },
        { pattern: /\bCOMPOSE_PROJECT_NAME=media-/gu, replacement: "COMPOSE_PROJECT_NAME=lar-" },
        { pattern: /\bmedia_(?=media-(?:data|transcode)\b|<name>)/gu, replacement: "lar_" },
        {
          pattern: /(?:(?<![\w/.-])|(?<=_))media-(data|transcode)(?![\w-])/gu,
          replacement: "lar-$1",
        },
        // The images and projects the packaged-stack test and CI build and run.
        { pattern: /\bmedia:ci\b/gu, replacement: "lar:ci" },
        { pattern: /\bmedia-e2e\b/gu, replacement: "lar-e2e" },
        {
          pattern: /(?<=image=")media:(?=\$\{project\})/gu,
          replacement: "lar:",
          file: "scripts/stack-e2e.sh",
        },
        // The packaged-stack test's check that the service state is the image user's, by name.
        {
          pattern: /(?<=== ")media(?= \$PUID)/gu,
          replacement: "lar",
          file: "scripts/stack-e2e.sh",
        },
        // The NixOS module, the flake's names for it and for the server package, and a host's
        // flake input.
        { pattern: /\bservices\.media(?![\w-])/gu, replacement: "services.lar" },
        { pattern: /\bnixosModules\.media(?![\w-])/gu, replacement: "nixosModules.lar" },
        { pattern: /\binputs\.media(?=\.)/gu, replacement: "inputs.lar" },
        { pattern: /\bnix flake update media\b/gu, replacement: "nix flake update lar" },
        { pattern: /(?<=`)media\.(?=nixosModules\.|packages\.)/gu, replacement: "lar." },
        { pattern: /\bpkgs\.media(?![\w-])/gu, replacement: "pkgs.lar" },
        {
          pattern: /(?<=packages\.(?:''\$\{[^}]*\}|\$\{[^}]*\}|<system>)\.)media(?![\w-])/gu,
          replacement: "lar",
        },
        { pattern: /(?<=\.#|lmdevv\/lar#)media(?![\w-])/gu, replacement: "lar" },
        {
          pattern:
            /^([ \t]+)media = (?=(?:pkgs|final)\.callPackage \.\/nix\/package\.nix|import \.\/nix\/module\.nix|\{$)/gmu,
          replacement: "$1lar = ",
          file: "flake.nix",
        },
        {
          pattern: /(?<=inherit |then |default = |cli = )media(?=;| )/gu,
          replacement: "lar",
          file: "flake.nix",
        },
        { pattern: /pname = "media";/gu, replacement: 'pname = "lar";', file: "nix/package.nix" },
        { pattern: /name = "media";/gu, replacement: 'name = "lar";', file: "nix/vm-test.nix" },
        {
          pattern: /\brelease\.media\b/gu,
          replacement: "release.lar",
          file: "docs/fresh-install.md",
        },
        { pattern: /(?<=\$out\/lib\/|\}\/lib\/)media(?![\w-])/gu, replacement: "lar" },
        // The module's units, user and group, container, and commands, and the package's binaries.
        // The TypeScript modules named for the media server, such as the SDK's media-server.ts,
        // keep their names, as do imports from other media servers.
        {
          pattern:
            /(?<![\w@])media-(?=(?:server(?! imports?\b)|proxy|core-convex|core-configure|configure-(?:account|movies|music))(?!\w))/gu,
          replacement: "lar-",
          except: /^(?:apps\/(?!docs\/|cli\/skills\/)|packages\/)/u,
        },
        { pattern: /(?<=\$out\/bin\/)media-/gu, replacement: "lar-" },
        { pattern: /(?<=\/)media-convex-entry\.sh\b/gu, replacement: "lar-convex-entry.sh" },
        { pattern: /\bmedia-fonts\.conf\b/gu, replacement: "lar-fonts.conf" },
        { pattern: /\bmedia-(?=(?:home-)?module(?:-overlaps)?-check\b)/gu, replacement: "lar-" },
        { pattern: /\/var\/(lib|cache)\/media(?!\w)/gu, replacement: "/var/$1/lar" },
        { pattern: /\bhas a media name\b/gu, replacement: "has a lar name" },
        { pattern: /\bhas a `media` name\b/gu, replacement: "has a `lar` name" },
      ],
    },
  ],
]);

/**
 * Files no stage rewrites: this script and its test, which spell out the old names, the decision
 * records that chose the [media] names, which their amendments bring up to date, and the step that
 * copies an upgraded Compose install's data out of its old volume.
 */
const kept: ReadonlySet<string> = new Set([
  "scripts/rename-to-lar.ts",
  "scripts/rename-to-lar.test.ts",
  "docs/decisions/0001-one-repo-named-media.md",
  "docs/decisions/0021-one-cli-and-one-agent-skill.md",
  "docs/decisions/0029-the-nixos-module-uses-media-names-beside-the-old-installs.md",
  "deploy/compose/copy-media-data.sh",
]);

/**
 * Sections of a file no stage rewrites, each from its heading to the next heading of the same level
 * or above outside a code block: the upgrade steps, which name what an install had before.
 */
const keptSections: ReadonlyArray<{ readonly file: string; readonly heading: string }> = [
  { file: "docs/operations.md", heading: "### From 0.11 or earlier" },
];

const keptSectionFiles: ReadonlySet<string> = new Set(keptSections.map((section) => section.file));

/** The indexes of the lines of the file at `path` that are in a kept section. */
const keptLines = (path: string, lines: ReadonlyArray<string>): ReadonlySet<number> => {
  const indexes = new Set<number>();

  for (const { heading } of keptSections.filter((section) => section.file === path)) {
    const start = lines.indexOf(heading);

    if (start === -1) throw new Error(`rename-to-lar: ${path} has no heading "${heading}" to keep`);

    const level = heading.indexOf(" ");
    let fenced = false;

    for (let index = start; index < lines.length; index += 1) {
      const line = lines[index] ?? "";

      if (line.startsWith("```")) fenced = !fenced;

      const hashes = fenced ? -1 : (/^#+ /u.exec(line)?.[0].length ?? -1);

      if (index > start && hashes !== -1 && hashes - 1 <= level) break;

      indexes.add(index);
    }
  }

  return indexes;
};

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

/** A rule paired with a stateless regex for whole-file screening. */
interface CompiledRule {
  readonly rule: Rule;
  readonly testPattern: RegExp;
}

const compileRule = (rule: Rule): CompiledRule => ({
  rule,
  testPattern: new RegExp(rule.pattern.source, rule.pattern.flags.replace("g", "")),
});

const isCombinable = (rule: Rule): boolean =>
  /^[gmu]*$/u.test(rule.pattern.flags) &&
  !/\\[1-9]/u.test(rule.pattern.source) &&
  !/\(\?<?![^)]*(?:\\s|\\n)/u.test(rule.pattern.source);

const globalRules: ReadonlyArray<CompiledRule> = rules
  .filter((rule) => rule.file === undefined && rule.except === undefined)
  .map(compileRule);

const combinableGlobalRules: ReadonlyArray<CompiledRule> = globalRules.filter(({ rule }) =>
  isCombinable(rule),
);

const extraGlobalRules: ReadonlyArray<CompiledRule> = globalRules.filter(
  ({ rule }) => !isCombinable(rule),
);

const exceptRules: ReadonlyArray<CompiledRule> = rules
  .filter((rule) => rule.file === undefined && rule.except !== undefined)
  .map(compileRule);

const fileRules: ReadonlyMap<string, ReadonlyArray<CompiledRule>> = (() => {
  const byFile = new Map<string, Array<CompiledRule>>();

  for (const rule of rules) {
    if (rule.file === undefined) continue;

    const list = byFile.get(rule.file);
    const compiled = compileRule(rule);

    if (list === undefined) byFile.set(rule.file, [compiled]);
    else list.push(compiled);
  }

  return byFile;
})();

const globalPattern: RegExp | undefined =
  combinableGlobalRules.length === 0
    ? undefined
    : new RegExp(
        combinableGlobalRules.map(({ rule }) => `(?:${rule.pattern.source})`).join("|"),
        "mu",
      );

/** The rules that apply to the file at `path`. */
const rulesFor = (path: string): ReadonlyArray<Rule> =>
  rules.filter(
    (rule) => (rule.file === undefined || rule.file === path) && rule.except?.test(path) !== true,
  );

/** `text`, with every rule in `applicable` applied in order. */
const applyRules = (applicable: ReadonlyArray<Rule>, text: string): string => {
  let result = text;

  for (const rule of applicable) {
    result = result.replace(rule.pattern, rule.replacement);
  }

  return result;
};

/** `text`, from the file at `path`, with every rule for that file applied in order. */
const rewrite = (path: string, text: string): string => applyRules(rulesFor(path), text);

/** Whether any rule that applies to `path` matches `text`. */
const matchesAnyFor = (path: string, text: string): boolean => {
  if (globalPattern?.test(text) === true) return true;

  for (const { testPattern } of extraGlobalRules) {
    if (testPattern.test(text)) return true;
  }

  for (const { rule, testPattern } of exceptRules) {
    if (rule.except?.test(path) !== true && testPattern.test(text)) return true;
  }

  for (const { rule, testPattern } of fileRules.get(path) ?? []) {
    if (rule.except?.test(path) !== true && testPattern.test(text)) return true;
  }

  return false;
};

/** `text`, from the file at `path`, rewritten outside its kept sections. */
const renamed = (path: string, text: string): string => {
  const lines = text.split("\n");
  const keptIndexes = keptLines(path, lines);

  if (keptIndexes.size === 0) return rewrite(path, text);

  // Runs of lines that are all in a kept section or all outside one.
  const runs = lines.reduce<Array<{ readonly kept: boolean; readonly lines: Array<string> }>>(
    (result, line, index) => {
      const last = result.at(-1);

      if (last?.kept === keptIndexes.has(index)) last.lines.push(line);
      else result.push({ kept: keptIndexes.has(index), lines: [line] });

      return result;
    },
    [],
  );

  return runs
    .map((run) => (run.kept ? run.lines.join("\n") : rewrite(path, run.lines.join("\n"))))
    .join("\n");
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
const stale = (path: string, to: string, text: string): ReadonlyArray<string> => {
  const matched = matchesAnyFor(to, text);

  // Files with kept sections still run `keptLines` so a missing heading fails the check.
  if (!keptSectionFiles.has(to) && !matched) return [];

  const lines = text.split("\n");
  const keptIndexes = keptLines(to, lines);

  if (!matched) return [];

  const applicable = rulesFor(to);

  return lines.flatMap((line, index) =>
    keptIndexes.has(index) || applyRules(applicable, line) === line
      ? []
      : [`${path}:${String(index + 1)}: ${Buffer.from(line, "latin1").toString("utf8")}`],
  );
};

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
    console.error(
      "rename-to-lar: run `node scripts/rename-to-lar.ts`, then `pnpm install` and `pnpm fmt`",
    );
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
