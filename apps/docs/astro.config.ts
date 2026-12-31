import starlight from "@astrojs/starlight";
import { defineConfig, fontProviders } from "astro/config";

import { immutableHeaders } from "./src/headers";

const REPOSITORY = "https://github.com/lmdevv/lar";

const SANS_FALLBACKS = ["Helvetica Neue", "Arial", "sans-serif"];

const MONO_FALLBACKS = ["ui-monospace", "monospace"];

const localFont = (
  name: string,
  cssVariable: `--${string}`,
  src: string,
  weight: string,
  fallbacks: Array<string>,
) => {
  const variants: [{ src: [string]; weight: string; style: "normal" }] = [
    { src: [src], weight, style: "normal" },
  ];

  return {
    name,
    cssVariable,
    provider: fontProviders.local(),
    fallbacks,
    options: { variants },
  };
};

/** Every link to a page of this site; one with `download` is a file to save. */
const PAGE_LINKS = {
  source: "document",
  where: { and: [{ href_matches: "/*" }, { not: { selector_matches: "[download]" } }] },
  eagerness: "moderate",
};

export default defineConfig({
  // Where `.github/workflows/docs.yml` deploys the site; canonical links and the sitemap use it.
  site: "https://lar-docs.lmdev.workers.dev",
  // The speculation rules in `head` load pages ahead of a click, without Astro's script.
  prefetch: false,
  fonts: [
    // Archivo's Latin file with its width axis fixed at 112 and its weights cut to the headings'
    // two, made with fontTools' `instancer.instantiateVariableFont(font, { "wdth": 112, "wght":
    // (700, 800) })`.
    localFont(
      "Archivo",
      "--lar-font-display",
      "./src/assets/fonts/archivo-latin-expanded.woff2",
      "700 800",
      SANS_FALLBACKS,
    ),
    localFont(
      "Instrument Sans",
      "--lar-font-sans",
      import.meta
        .resolve("@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2"),
      "400 700",
      SANS_FALLBACKS,
    ),
    localFont(
      "JetBrains Mono",
      "--lar-font-mono",
      import.meta
        .resolve("@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2"),
      "100 800",
      MONO_FALLBACKS,
    ),
  ],
  integrations: [
    starlight({
      title: "Lar",
      description:
        "Lar is your own streaming service: movies, TV, and music from your own folders, on a machine you own.",
      // The site title beside the logo names it, so the image carries no alt text.
      logo: {
        light: "../../brand/lar-flat-ink.svg",
        dark: "../../brand/lar.svg",
        alt: "",
      },
      favicon: "/favicon.svg",
      head: [
        { tag: "link", attrs: { rel: "icon", href: "/favicon.ico", sizes: "32x32" } },
        {
          // When the pointer rests on a link, a browser with speculation rules renders its page
          // and shows it at the click. The prefetch covers a page the browser will not render.
          tag: "script",
          attrs: { type: "speculationrules" },
          content: JSON.stringify({ prerender: [PAGE_LINKS], prefetch: [PAGE_LINKS] }),
        },
      ],
      social: [{ icon: "github", label: "GitHub", href: REPOSITORY }],
      sidebar: [
        { label: "Quick start", slug: "quick-start" },
        {
          label: "Installation",
          items: [
            { label: "Docker Compose", slug: "install/docker-compose" },
            { label: "NixOS", slug: "install/nixos" },
          ],
        },
        {
          label: "Run it",
          items: [
            { label: "Remote access", slug: "remote-access" },
            { label: "Backups", slug: "backups" },
            { label: "Settings", slug: "settings" },
          ],
        },
        {
          label: "Beyond the apps",
          items: [
            { label: "Command line", slug: "command-line" },
            { label: "Connect an agent", slug: "agents" },
          ],
        },
      ],
      customCss: ["./src/styles/lar.css"],
      components: {
        Head: "./src/components/Head.astro",
        Header: "./src/components/Header.astro",
        Hero: "./src/components/Hero.astro",
        Search: "./src/components/Search.astro",
        Sidebar: "./src/components/Sidebar.astro",
        TableOfContents: "./src/components/TableOfContents.astro",
        ThemeProvider: "./src/components/ThemeProvider.astro",
        ThemeSelect: "./src/components/ThemeSelect.astro",
      },
      expressiveCode: {
        themes: ["vitesse-dark", "vitesse-light"],
        useStarlightUiThemeColors: true,
        // Code blocks' styles go into the page. As a file of their own they are linked at the
        // first code block, and a browser draws nothing after such a link until it has the file.
        emitExternalStylesheet: false,
        defaultProps: {
          overridesByLang: { "sh,bash,shell,shellscript,zsh": { frame: "none" } },
        },
        styleOverrides: {
          borderRadius: "4px",
          borderColor: "var(--lar-hairline)",
          codeBackground: "var(--lar-surface)",
          codeFontFamily: "var(--__sl-font-mono)",
          codeFontSize: "0.8125rem",
          codeLineHeight: "1.7",
          uiFontFamily: "var(--__sl-font-mono)",
          uiFontSize: "0.75rem",
          frames: {
            frameBoxShadowCssValue: "none",
            editorBackground: "var(--lar-surface)",
            editorTabBarBackground: "var(--lar-surface)",
            editorActiveTabBackground: "var(--lar-surface)",
            editorActiveTabIndicatorTopColor: "transparent",
            editorActiveTabIndicatorBottomColor: "var(--lar-accent)",
            editorTabBarBorderBottomColor: "var(--lar-hairline)",
          },
        },
      },
    }),
    immutableHeaders(),
  ],
});
