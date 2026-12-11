# App timings

`$S ios timings` times the iOS apps' cold launches and screen opens from the `App.*` records the
server received; `scripts/app-timings.mjs`, `scripts/app-timings-truth.mjs`, and
`scripts/app-force-error.mjs` say what each number and forced error means. Set the app up as
[iOS simulator](./ios.md) says.

The numbers are a relative baseline to compare two builds by, never a phone's. To compare two
builds, interleave their passes on one stack, one simulator, and one Metro
(`ios up --source <main checkout>`, then the branch, then main again), discard every loaded pass,
and trust a change only when it beats how far two quiet passes of one build move.

To see a forced error arrive: `ios force-error rejection`, then the Home button, which sends the
batch; or `ios force-error fatal`, then `ios up`'s link again (or `ios timings --runs 1`), which
sends the saved report after Home's first frame. A report goes out only under the account that was
signed in when it happened.
