# TypeScript

## Data at boundaries

- `satisfies`, generics, and field types prove nothing at runtime. Never cast to force a typed decoder, and re-check cross-field rules after translating stored data.
- Decode data read back from storage, cache, or replay even if this process wrote it.
- Choose a stored record's codec by version or tag. Malformed data fails there and never falls back to a looser schema. A migration commits only after every record validates.
- Decode external enums (TMDB, Jellyfin, ffprobe) with an explicit, tested fallback for unknown values. Internal unions stay closed.
- A timeout or lost reply does not mean a remote write failed (Convex resends mutations on reconnect). Reconcile, or retry only with an idempotency guarantee.
- Framework HTTP spans record full URLs and headers. Redact tokens where the span is created, and test the emitted span.

## Errors

- One tagged error per failure mode, unioned at the operation boundary. No catch-all `AppError` inside modules.
- Start error messages with a literal phrase. Classify errors by tag and fields, never by message text.

## Types and modules

- Reuse the owner's type (schema, contract, generic) instead of declaring a local copy.
- Give exported functions that return an object, union, or collection, interface methods, and public class methods an explicit return type.
- Every tsconfig extends `packages/config/tsconfig.base.json` (`apps/docs`: `astro/tsconfigs/strict`) and turns none of its strict flags off.
- Import from the owning file. A barrel exists only as a package entrypoint.
- Name a capability for what it is (`UserStore`), never for one consumer (`UsersForPasswordReset`). No filler `Manager` or `Provider` suffix.

## Docs and names

- Every export, and every public member of an exported class, has JSDoc on its original declaration stating what the signature cannot show.
- Public names, docs, UI copy, and errors use the user's words. No ticket IDs, plan steps, or storage field names.

## Lint rules

- oxlint JS plugins in `tools/oxlint` see the AST and scope only. Type-aware checks come from tsgolint and effecttsgo.
- `tools/oxlint` is excluded from oxlint and knip. Its `media` rule tests run in vitest's `other` project.
