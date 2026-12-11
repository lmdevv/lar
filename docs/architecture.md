# Lar architecture

Lar is one self-hosted product. One server, one Convex database, and one account system serve
a branded client for movies and another for music. The decisions behind it are in
[`docs/decisions/`](decisions/), one record per area, each citing the decision numbers settled
with the owner.

## One product on one server

The owner runs one install for the household, and each user sees movies and music through their
own client. A later product, such as photos or books, gets a library `kind`, job kinds, and a
command group; the core has no generic machinery for them (ADR 0002).

The server keeps its folder, `apps/media`, under the package name `@lar-media/server`. Moving it to
`apps/server` would only rewrite the paths that the Dockerfile, the Nix packages, CI, the scripts,
and the docs name, with no change in behavior.

## Domains

Each domain is a folder in the one Convex schema, never a Convex component (ADR 0008). Each client
searches its own catalog only (ADR 0020) and runs group sessions for its own domain only
(ADR 0017).

## Ownership rules

- **Convex owns product state.** Users, credentials, grants, devices, libraries, catalog rows,
  jobs, settings, downloads, history, and session state live in Convex.
- **The server owns streams.** Per-device streams, ffmpeg processes, worker pools, and temporary
  segments belong to `@lar-media/server`. One server-wide transcode limit covers every domain, and each
  domain has its own worker caps (ADR 0014).
- **Admins manage accounts, not content.** A private resource stays invisible to admins in the
  apps (ADR 0005).

## Open

These stay open. Each gets an ADR when it is settled. The work left to
build is in the Linear media project.

- **Per-user personalization.** The register settles which settings sync per user and which stay
  per device (ADR 0019). It does not settle personalization beyond that list.
- **The exact shared UI split.** Each client has its own look on a shared shadcn base and type
  scale (ADR 0020). `packages/ui` holds the helpers both web clients share. Which other components
  belong there is open.

## Facts behind the core's helpers

Two measurements shaped the core's helpers:

- A counter kept in one row lost increments under load. With 20 concurrent increments, Convex
  gave up retrying about once in ten runs (3 failures in 30) with
  `OptimisticConcurrencyControlFailure`. `core/lib/counters.ts` spreads each counter over 16 shard
  rows. The core's stack suite then passed 30 runs out of 30, 50 more races of 20 concurrent
  increments all ended at 20, and 20 increments landed on 12 to 16 shards.
- `paginate` reads no more rows than it returns. On the dev stack, a 100-row page read 100
  documents, and a request for 50,000 rows returned 1,000 rows after reading 1,000. A version
  that collects the whole range and slices it read 250 documents for a 25-row page, and 1,500 for
  a 1,000-row page, and failed both of the core's read tests.
