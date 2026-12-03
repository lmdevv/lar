import manifest from "../package.json";

/** The release these pages install: the version every workspace package carries. */
export const version = manifest.version;

/** The release's git tag. */
export const tag = `v${version}`;
