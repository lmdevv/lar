import { placeholderIndex } from "@lar-media/contracts/artwork";

const PLACEHOLDERS: ReadonlyArray<readonly [from: string, to: string]> = [
  ["#2b4c7e", "#0e1e3a"],
  ["#e9c46a", "#f4a262"],
  ["#c9d6df", "#5b7083"],
  ["#6b2737", "#2a0f14"],
  ["#9bb3a4", "#e8e2d0"],
  ["#7b2cbf", "#e85d05"],
  ["#1c1c1c", "#b8a57a"],
  ["#e63946", "#f1c453"],
  ["#3d8b85", "#e8d9a8"],
  ["#1a1a1a", "#4a3b2e"],
  ["#264653", "#2a9d8f"],
  ["#3a3a3a", "#7a7a7a"],
  ["#b5651d", "#3a1f0b"],
];

const FALLBACK_COLORS: readonly [string, string] = ["#2b4c7e", "#0e1e3a"];

/** Deterministic gradient stop pair for placeholder avatars and backdrops, keyed by `seed`. */
export const placeholderColors = (seed: string): readonly [string, string] =>
  PLACEHOLDERS[placeholderIndex(seed, PLACEHOLDERS.length)] ?? FALLBACK_COLORS;
