import { strict as effectStrict } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "oxlint";

const commandOnly =
  "Declare a public function as a command in packages/commands and pass its handler to register from packages/platform/commands, or build a server function with serverQuery or serverMutation from convex/core/lib/serverFacing.ts.";

/**
 * `.repos` holds reference clones to read. An override's `no-restricted-imports` replaces the root
 * one, so every override lists this pattern again.
 */
const reposBan = {
  regex: "(^|/)\\.repos/",
  message: "`.repos` holds reference clones to read; import the package from node_modules.",
};

const genericBans = {
  paths: [
    {
      name: "convex/server",
      importNames: ["queryGeneric", "mutationGeneric", "actionGeneric"],
      message: commandOnly,
    },
  ],
  patterns: [reposBan],
};

const builderBans = {
  ...genericBans,
  patterns: [
    ...genericBans.patterns,
    {
      regex: "_generated/server$",
      importNames: ["query", "mutation", "action"],
      message: commandOnly,
    },
  ],
};

const convexAuthBan = {
  regex: "^@convex-dev/auth",
  message:
    "Read the caller through requireCaller in convex/core/auth/caller.ts; only convex/auth.ts and convex/core/auth/ use Convex Auth.",
};

const effectBan = {
  regex: "^(effect(/|$)|@effect/)",
  message:
    "Write Convex functions in plain TypeScript with `v` validators; Effect belongs to the media service, contracts, SDK, and CLI.",
};

/** Folders holding React components and hooks: the web and iOS apps and their shared packages. */
const reactCode = [
  "apps/web/**",
  "apps/mobile/**",
  "packages/ui/**",
  "packages/player/**",
  "packages/mobile-core/**",
  "packages/sdk/src/react.tsx",
];

/** Folders that render to the DOM. React Native components take their own accessibility props. */
const domCode = ["apps/web/**", "packages/ui/**"];

/** Folders the iOS apps run on Hermes: the apps and the packages they import. @lar-media/ui is web only. */
const iosCode = [
  "apps/mobile/**",
  "packages/mobile-core/**",
  "packages/player/**",
  "packages/sdk/**",
  "packages/contracts/**",
];

/** The Effect workspaces' sources, which read their settings through Effect's Config. */
const effectCode = [
  "apps/media/src/**",
  "apps/cli/src/**",
  "packages/sdk/src/**",
  "packages/contracts/src/**",
  "packages/tools/src/**",
];

export default defineConfig({
  extends: [effectStrict],
  plugins: ["typescript", "unicorn", "oxc", "import", "promise"],
  categories: { correctness: "error", suspicious: "error", perf: "error" },
  options: { typeAware: true, denyWarnings: true, reportUnusedDisableDirectives: "error" },
  ignorePatterns: [
    ".agent/**",
    ".agents/**",
    ".claude/**",
    ".codex/**",
    ".continue/**",
    ".cursor/**",
    ".gemini/**",
    ".opencode/**",
    ".pi/**",
    ".roo/**",
    ".windsurf/**",
    ".repos/**",
    "tools/oxlint/**",
    "**/dist/**",
    "packages/platform/convex/_generated/**",
    "apps/web/movies/src/routeTree.gen.ts",
    "apps/web/account/src/routeTree.gen.ts",
    "apps/web/music/src/routeTree.gen.ts",
    "apps/mobile/movies/src/uniwind-types.d.ts",
    "apps/mobile/music/src/uniwind-types.d.ts",
  ],
  jsPlugins: [
    { name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
    { name: "anti-slop-effect", specifier: "./tools/oxlint/anti-slop/effect/index.ts" },
    { name: "timmo-effect", specifier: "./tools/oxlint/timmo-effect/index.ts" },
    { name: "media", specifier: "./tools/oxlint/media/index.ts" },
  ],
  rules: {
    "typescript/no-explicit-any": "error",
    "typescript/no-non-null-assertion": "error",
    "typescript/ban-ts-comment": "error",
    "typescript/consistent-type-imports": "error",
    "typescript/no-floating-promises": "error",
    "typescript/no-misused-promises": "error",
    "typescript/await-thenable": "error",
    "typescript/only-throw-error": "error",
    "typescript/no-unsafe-argument": "error",
    "typescript/no-unsafe-assignment": "error",
    "typescript/no-unsafe-call": "error",
    "typescript/no-unsafe-member-access": "error",
    "typescript/no-unsafe-return": "error",
    "typescript/no-unsafe-type-assertion": "error",
    "typescript/no-unnecessary-type-assertion": "error",
    "typescript/no-unnecessary-type-arguments": "error",
    "typescript/no-unnecessary-condition": "error",
    "typescript/strict-boolean-expressions": "error",
    "typescript/switch-exhaustiveness-check": "error",
    "typescript/prefer-nullish-coalescing": "error",
    "typescript/restrict-template-expressions": "error",
    "import/no-cycle": "error",
    // Convex names every document's system fields this way.
    "eslint/no-underscore-dangle": ["error", { allow: ["_id", "_creationTime"] }],
    "import/no-unassigned-import": ["error", { allow: ["**/*.css"] }],
    "no-restricted-imports": ["error", { patterns: [reposBan] }],

    "oxc/no-accumulating-spread": "error",
    "anti-slop/no-array-filter-map": "error",
    "anti-slop/no-reduce-accumulator-copy": "error",
    "anti-slop/no-chained-type-assertions": "error",
    "anti-slop/no-conditional-empty-object-spread": "error",
    "anti-slop/no-known-value-widening": "error",
    "anti-slop/no-module-mocking": "error",
    "anti-slop/no-object-parameters": "error",
    "anti-slop/no-reflect-apply": "error",
    "anti-slop/no-reflect-get": "error",
    "anti-slop/no-runtime-typeof": "error",
    "anti-slop/no-shape-in-symbol-names": "error",
    "anti-slop/no-unknown-parameters": "error",
    "anti-slop/no-unknown-returns": "error",
    "anti-slop/no-unknown-type-aliases": "error",
    "anti-slop/no-unsafe-dictionary-type": "error",
    "anti-slop/no-widen-then-assert": "error",
    "anti-slop/require-readable-spacing": "error",
    "anti-slop/require-safety-comment-for-type-assertion": "error",

    "anti-slop-effect/no-manual-effect-error-tag": "error",
    "anti-slop-effect/no-manual-tag-comparison": "error",
    "anti-slop-effect/no-manual-tagged-construction": "error",
    "anti-slop-effect/prefer-effect-match": "error",

    "effecttsgo/effect-try-without-catch": "error",
    "timmo-effect/no-try-catch-in-effect-generators": "error",
    "timmo-effect/prefer-platform-services": "error",
  },
  overrides: [
    {
      files: ["**/*.test.ts", "**/*.test.tsx", "**/test/**"],
      rules: { "anti-slop-effect/no-manual-tagged-construction": "off" },
    },
    {
      files: ["packages/platform/convex/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          { ...builderBans, patterns: [...builderBans.patterns, convexAuthBan, effectBan] },
        ],
      },
    },
    {
      files: ["packages/platform/convex/**"],
      rules: {
        "media/movies-writer": "error",
        "media/music-writer": "error",
        "no-restricted-globals": [
          "error",
          {
            name: "fetch",
            message:
              "Convex functions never call out: the media service signs in as a service principal and subscribes to the core (ADR 0010).",
          },
        ],
      },
    },
    {
      files: ["apps/media/**"],
      rules: { "media/no-privileged-fs": "error" },
    },
    {
      files: ["packages/platform/convex/auth.ts", "packages/platform/convex/core/auth/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          { ...builderBans, patterns: [...builderBans.patterns, effectBan] },
        ],
      },
    },
    {
      // The media-service guard: the only module in convex/ that builds public functions itself.
      files: ["packages/platform/convex/core/lib/serverFacing.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          { ...genericBans, patterns: [...genericBans.patterns, convexAuthBan, effectBan] },
        ],
      },
    },
    {
      files: reactCode,
      plugins: ["react"],
      rules: {
        // Categories leave it out as pedantic; it catches hooks called outside components and hooks.
        "react/rules-of-hooks": "error",
        // Every JSX build uses the automatic runtime (tsconfig `jsx: react-jsx`).
        "react/react-in-jsx-scope": "off",
        // Fixed lists, such as skeleton slots, code digits, and lyric lines, key by position.
        "react/no-array-index-key": "off",
        // Effects that create a socket, engine, or controller store it in state as they start.
        "react/set-state-in-effect": "off",
        // react/exhaustive-deps checks the same dependency lists.
        "react/exhaustive-effect-dependencies": "off",
        "react/immutability": "off",
        "react/refs": "off",
        // Expo Router calls the stack header's buttons as render functions.
        "react/no-unstable-nested-components": [
          "error",
          { propNamePattern: "{render*,headerLeft,headerRight}" },
        ],
      },
    },
    {
      files: domCode,
      plugins: ["jsx-a11y"],
      rules: {
        // The focus policy (packages/ui/src/lib/focus-policy.ts) decides where focus starts.
        "jsx-a11y/no-autofocus": "off",
        // The player adds its caption tracks from the stream as it loads.
        "jsx-a11y/media-has-caption": "off",
        // Roles stay where a native element would change the layout, such as flex rows.
        "jsx-a11y/prefer-tag-over-role": "off",
        "media/no-hidden-focus-ring": "error",
        "media/overlay-focus-return": "error",
      },
    },
    {
      files: ["apps/web/**"],
      rules: { "media/no-preload-current-session": "error" },
    },
    {
      files: ["apps/web/*/src/components/**"],
      rules: { "media/no-duplicate-shared-ui": "error" },
    },
    {
      // App-local UI primitives awaiting consolidation into @lar-media/ui; remove each as it moves.
      files: [
        "apps/web/account/src/components/page-header.tsx",
        "apps/web/music/src/components/command/command-menu.tsx",
        "apps/web/music/src/components/ui/badge.tsx",
        "apps/web/music/src/components/ui/button.tsx",
        "apps/web/music/src/components/ui/chip.tsx",
        "apps/web/music/src/components/ui/dialog.tsx",
        "apps/web/music/src/components/ui/dropdown-menu.tsx",
        "apps/web/music/src/components/ui/input.tsx",
        "apps/web/music/src/components/ui/skeleton.tsx",
        "apps/web/music/src/components/ui/spinner.tsx",
        "apps/web/music/src/components/ui/switch.tsx",
      ],
      rules: { "media/no-duplicate-shared-ui": "off" },
    },
    {
      files: ["apps/mobile/*/src/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@lar-media/mobile-core/scanned-code",
                importNames: ["readScannedCode"],
                message:
                  "Use useQrScanner from @lar-media/mobile-core/scan-action so QR parsing, deduplication, and scan actions stay shared.",
              },
              {
                name: "@lar-media/mobile-core/use-accounts",
                importNames: ["useMakeSignInInvite"],
                message:
                  "Use useSignInQrInvite from @lar-media/mobile-core/sign-in-react instead of wiring sign-in QR invites app-locally.",
              },
            ],
            patterns: [reposBan],
          },
        ],
      },
    },
    {
      files: ["apps/web/account/src/session/*.test.*", "packages/platform/test/**"],
      rules: { "media/no-flaky-test-waits": "error" },
    },
    {
      files: iosCode,
      rules: { "media/no-change-array-by-copy": "error" },
    },
    {
      files: effectCode,
      rules: {
        "effecttsgo/process-env": "error",
        "effecttsgo/process-env-in-effect": "error",
        "media/redacted-secret-config": "error",
      },
    },
    {
      // Tests and their helpers run in Node and set up the processes they start.
      files: ["**/*.test.ts", "**/*.test.tsx", "**/testing/**"],
      rules: {
        "media/no-change-array-by-copy": "off",
        "effecttsgo/process-env": "off",
        "effecttsgo/process-env-in-effect": "off",
      },
    },
    {
      // It tells an empty variable from an unset one, which Effect's environment provider cannot.
      files: ["apps/cli/src/invocation.ts"],
      rules: { "effecttsgo/process-env": "off" },
    },
    {
      // The YouTube trailer player needs allow-scripts and allow-same-origin to play. The rule
      // rejects that pair, which only lets a frame of this site's own origin lift its sandbox,
      // and the trailer frame is cross-origin (youtube-nocookie.com).
      files: ["apps/web/movies/src/components/browse/trailer-dialog.tsx"],
      plugins: ["react"],
      rules: { "react/iframe-missing-sandbox": "off" },
    },
  ],
});
