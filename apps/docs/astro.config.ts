import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";

const REPOSITORY = "https://github.com/lmdevv/lar";

export default defineConfig({
  // Where `.github/workflows/docs.yml` deploys the site; canonical links and the sitemap use it.
  site: "https://lar-docs.lmdev.workers.dev",
  // Starlight has every link fetch its page when the pointer rests on it. A browser asks for that
  // page again on the click unless the host says the page stays fresh, so the fetch alone saves
  // nothing. With this, a browser that has speculation rules renders the page ahead instead and
  // shows it at the click; the others keep the plain fetch.
  experimental: { clientPrerender: true },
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
      head: [{ tag: "link", attrs: { rel: "icon", href: "/favicon.ico", sizes: "32x32" } }],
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
        Header: "./src/components/Header.astro",
        Hero: "./src/components/Hero.astro",
        Search: "./src/components/Search.astro",
        Sidebar: "./src/components/Sidebar.astro",
        TableOfContents: "./src/components/TableOfContents.astro",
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
  ],
});
