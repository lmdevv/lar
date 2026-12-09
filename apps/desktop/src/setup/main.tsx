import "./index.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { BRANDS } from "../brands";
import { parseSetupQuery } from "../setup-page";
import { Setup } from "./setup";

const page = parseSetupQuery(window.location.search);

const root = document.getElementById("app");

const setup = window.larSetup;

if (page === null || root === null || setup === undefined) {
  throw new Error(`The setup page opened outside its app, at ${window.location.href}`);
}

const { name, theme } = BRANDS[page.app];

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

const paint = (): void => {
  const dark = theme.kind === "dark" || systemDark.matches;

  document.documentElement.classList.toggle("dark", dark);
};

document.title = name;

document.documentElement.dataset["app"] = page.app;

paint();

systemDark.addEventListener("change", paint);

createRoot(root).render(
  <StrictMode>
    <Setup page={page} setup={setup} />
  </StrictMode>,
);
