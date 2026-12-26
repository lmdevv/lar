/**
 * The type scale for a screen read from three metres away, in Apple TV points.
 */
import { StyleSheet } from "react-native";

/** Text styles for Lar's TV screens. Colour comes from the theme. */
export const TYPE = StyleSheet.create({
  /** The one name a screen is about. */
  hero: {
    fontFamily: "InterTight-ExtraBold",
    fontSize: 92,
    lineHeight: 106,
    letterSpacing: -2.2,
  },
  title: {
    fontFamily: "InterTight-ExtraBold",
    fontSize: 64,
    lineHeight: 76,
    letterSpacing: -1.9,
  },
  heading: {
    fontFamily: "InterTight-SemiBold",
    fontSize: 34,
    lineHeight: 42,
    letterSpacing: -0.5,
  },
  row: {
    fontFamily: "InterTight-SemiBold",
    fontSize: 31,
    lineHeight: 38,
    letterSpacing: -0.3,
  },
  /** A choice below the main nav, and ranked under it. */
  choice: {
    fontFamily: "InterTight-Medium",
    fontSize: 27,
    lineHeight: 36,
    letterSpacing: -0.2,
  },
  body: {
    fontFamily: "InterTight-Regular",
    fontSize: 29,
    lineHeight: 41,
  },
  meta: {
    fontFamily: "InterTight-Medium",
    fontSize: 27,
    lineHeight: 36,
  },
  /** The name of an artwork, above its caption. */
  label: {
    fontFamily: "InterTight-SemiBold",
    fontSize: 27,
    lineHeight: 34,
    letterSpacing: -0.2,
  },
  caption: {
    fontFamily: "InterTight-Medium",
    fontSize: 25,
    lineHeight: 32,
  },
  /** Times, codes, and technical facts, whose digits line up. */
  mono: {
    fontFamily: "GeistMono-Regular",
    fontSize: 25,
    lineHeight: 34,
  },
});
