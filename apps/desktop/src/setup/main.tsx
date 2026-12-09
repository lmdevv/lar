import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { BRANDS } from "../brands";
import type { AppId } from "../brands";
import { parseSetupQuery } from "../setup-page";
import { Setup } from "./setup";

const page = parseSetupQuery(window.location.search);

const root = document.getElementById("app");

const setup = window.larSetup;

if (page === null || root === null || setup === undefined) {
  throw new Error(`The setup page opened outside its app, at ${window.location.href}`);
}

/** Each app's stylesheet: its web client's, so the setup page looks like the app it opens. */
const STYLESHEETS: Readonly<Record<AppId, () => Promise<void>>> = {
  movies: async () => {
    await import("./movies.css");
  },
  music: async () => {
    await import("./music.css");
  },
};

await STYLESHEETS[page.app]();

const { name, theme } = BRANDS[page.app];

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

const paint = (): void => {
  const dark = theme.kind === "dark" || systemDark.matches;

  document.documentElement.classList.toggle("dark", dark);
};

document.title = name;

paint();

systemDark.addEventListener("change", paint);

createRoot(root).render(
  <StrictMode>
    <Setup page={page} setup={setup} />
  </StrictMode>,
);
