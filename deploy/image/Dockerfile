# syntax=docker/dockerfile:1.7

ARG NODE_IMAGE=node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
# `generate_key` derives the admin key from the backend's instance secret and must match its version.
ARG CONVEX_IMAGE=ghcr.io/convex/convex-backend:26984c6a3edad03fda0d181642f0eb25b1107ed2@sha256:3556a7d15dfd037b0c82c2dba3f4d7103eb800a1d11de4112a5460f336f8a06b
ARG CADDY_IMAGE=caddy:2.11@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7

FROM ${CONVEX_IMAGE} AS convex

FROM ${CADDY_IMAGE} AS caddy

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS argv-secret
ARG TARGETARCH
COPY deploy/image/argv-secret.c /src/
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
      amd64) triple=x86_64-linux-gnu; cross=gcc-x86-64-linux-gnu ;; \
      arm64) triple=aarch64-linux-gnu; cross=gcc-aarch64-linux-gnu ;; \
      *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; \
    esac; \
    if [ "$(dpkg --print-architecture)" = "${TARGETARCH:-amd64}" ]; then \
      packages="gcc libc6-dev"; cc=gcc; \
    else \
      packages="$cross libc6-dev-${TARGETARCH}-cross"; cc="$triple-gcc"; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends $packages; \
    rm -rf /var/lib/apt/lists/*; \
    "$cc" -shared -fPIC -O2 -Wall -Wextra -Werror -o /argv-secret.so /src/argv-secret.c

# JavaScript builds are architecture-independent, so build on the native platform and install the
# native optional binaries (esbuild, which `convex deploy` runs at startup) for both target CPUs.
# Copy workspace manifests before source trees so `pnpm install` stays cached across source edits,
# and build each output in its own stage so BuildKit runs independent builds in parallel and only
# rebuilds targets whose inputs changed.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS deps
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY apps/cli/package.json apps/cli/
COPY apps/docs/package.json apps/docs/
COPY apps/media/package.json apps/media/
COPY apps/mobile/movies/package.json apps/mobile/movies/
COPY apps/mobile/music/package.json apps/mobile/music/
COPY apps/tv/movies/package.json apps/tv/movies/
COPY apps/tv/music/package.json apps/tv/music/
COPY apps/web/account/package.json apps/web/account/
COPY apps/web/movies/package.json apps/web/movies/
COPY apps/web/music/package.json apps/web/music/
COPY packages/commands/package.json packages/commands/
COPY packages/config/package.json packages/config/
COPY packages/contracts/package.json packages/contracts/
COPY packages/mobile-core/package.json packages/mobile-core/
COPY packages/movies-core/package.json packages/movies-core/
COPY packages/music-core/package.json packages/music-core/
COPY packages/platform/package.json packages/platform/
COPY packages/player/package.json packages/player/
COPY packages/sdk/package.json packages/sdk/
COPY packages/tools/package.json packages/tools/
COPY packages/tv-ui/package.json packages/tv-ui/
COPY packages/ui/package.json packages/ui/
# The release version, labelled on the image below. A build given one refuses it unless the core's
# package carries it, before the slow steps; scripts/check-version.sh, in CI and the pre-commit
# hook, keeps every other package at that version.
ARG LAR_VERSION=
RUN [ -z "$LAR_VERSION" ] || [ "$LAR_VERSION" = "$(node -p 'require("./packages/platform/package.json").version')" ] \
 || { echo "LAR_VERSION=$LAR_VERSION is not the packages' version" >&2; exit 1; }
RUN --mount=type=cache,id=lar-pnpm-store,target=/pnpm/store \
    pnpm install --store-dir /pnpm/store --frozen-lockfile --ignore-scripts --os=linux --cpu=x64 --cpu=arm64 --libc=glibc

FROM deps AS build-web-movies
COPY tsconfig.json ./
COPY brand ./brand
COPY packages/config ./packages/config
COPY packages/contracts ./packages/contracts
COPY packages/sdk ./packages/sdk
COPY packages/ui ./packages/ui
COPY apps/web/movies ./apps/web/movies
RUN pnpm --config.verify-deps-before-run=false --filter @lar-media/web-movies build --base=/movies/

FROM deps AS build-web-music
COPY tsconfig.json ./
COPY brand ./brand
COPY packages/config ./packages/config
COPY packages/contracts ./packages/contracts
COPY packages/player ./packages/player
COPY packages/sdk ./packages/sdk
COPY packages/ui ./packages/ui
COPY apps/web/music ./apps/web/music
RUN pnpm --config.verify-deps-before-run=false --filter @lar-media/web-music build

FROM deps AS build-web-account
COPY tsconfig.json ./
COPY brand ./brand
COPY packages/config ./packages/config
COPY packages/contracts ./packages/contracts
COPY packages/sdk ./packages/sdk
COPY packages/ui ./packages/ui
COPY apps/web/account ./apps/web/account
RUN pnpm --config.verify-deps-before-run=false --filter @lar-media/web-account build

FROM deps AS build-media
COPY tsconfig.json ./
COPY packages/config ./packages/config
COPY packages/contracts ./packages/contracts
COPY packages/sdk ./packages/sdk
COPY packages/tools ./packages/tools
COPY apps/media ./apps/media
RUN pnpm --config.verify-deps-before-run=false --filter @lar-media/server build

FROM deps AS build-cli
COPY tsconfig.json ./
COPY packages/config ./packages/config
COPY packages/contracts ./packages/contracts
COPY packages/sdk ./packages/sdk
COPY packages/tools ./packages/tools
COPY apps/cli ./apps/cli
RUN pnpm --config.verify-deps-before-run=false --filter @lmdevv/lar build \
 && install -D -m 644 apps/cli/dist/lar.js /out/cli/lar.mjs \
 && install -m 644 apps/cli/dist/THIRD_PARTY_LICENSES.md /out/cli/

# The core's tsconfig extends the shared config, which `convex deploy` reads. Its configure script
# imports TypeScript from a workspace package, which Node does not strip inside node_modules, so it
# ships bundled.
FROM deps AS build-platform
COPY tsconfig.json ./
COPY packages/config ./packages/config
COPY packages/contracts ./packages/contracts
COPY packages/platform ./packages/platform
COPY deploy/functions-hash.sh ./deploy/functions-hash.sh
RUN --mount=type=cache,id=lar-pnpm-store,target=/pnpm/store \
    pnpm --config.allow-unused-patches=true --store-dir /pnpm/store --filter @lar-media/platform deploy --prod --legacy /out/platform \
 && rm -rf /out/platform/test \
 && mkdir -p /out/platform/node_modules/@lar-media \
 && cp -r packages/config /out/platform/node_modules/@lar-media/config \
 && sh deploy/functions-hash.sh /out/platform >/out/platform/.functions-hash \
 && pnpm --config.verify-deps-before-run=false --filter @lar-media/server exec esbuild ../../packages/platform/scripts/configure.ts \
      --bundle --platform=node --format=esm --target=node24 --log-level=warning \
      --outfile=/out/platform/scripts/configure.mjs \
 && rm /out/platform/scripts/configure.ts

FROM ${NODE_IMAGE}
ARG TARGETARCH
ARG S6_OVERLAY_VERSION=3.2.3.2
ARG S6_OVERLAY_NOARCH_SHA256=5379750ed30a84bbd2e2dd74847ba6b5bd29cd0b2e3ea2ec58049b57eb2eda12
ARG S6_OVERLAY_X86_64_SHA256=e6befcc96a437a3831386ecfc51808c5d3e939dc5fe3c02ae9284599e8aa2408
ARG S6_OVERLAY_AARCH64_SHA256=b17f17a82e7a515c682a91edaf2ffdabb73f891981b6c1fd712115693a2f8b4c
# Debian's ffmpeg 7.1 is built with libvpl (oneVPL). On amd64 add Intel's iHD VA-API driver and the
# oneVPL GPU runtime, which give Quick Sync on Gen12+ (Tiger Lake and newer) iGPUs, Mesa's VA-API
# drivers for AMD GPUs, and Mesa's Vulkan drivers, on which ffmpeg's libplacebo maps HDR and Dolby
# Vision to SDR on Intel and AMD GPUs (without them it finds no device; it never uses the software
# one they also carry). xz-utils unpacks s6-overlay; curl is the health check. DejaVu
# (the Bitstream Vera licence, free to use and redistribute) is the font libass falls back to for
# burned-in text subtitles, with its oblique and condensed faces (fonts-dejavu-extra, 6.7 MB) as
# the NixOS module ships them, so an italic style draws in DejaVu Sans Oblique. Its cache is built
# here, as ffmpeg's user can write none and fontconfig otherwise logs an error for every run that
# draws text. Fontconfig keeps a folder's cache only while the folder's modification time matches
# the cache to the nanosecond, and an image's layers keep whole seconds (BuildKit's export and
# registries drop the rest), so the font folders get whole-second times before the cache records
# them.
RUN set -eux; \
    sed -i 's/^Components: main$/Components: main non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources; \
    apt-get update; \
    packages="ffmpeg ca-certificates curl xz-utils fontconfig fonts-dejavu-core fonts-dejavu-extra"; \
    if [ "${TARGETARCH:-amd64}" = amd64 ]; then \
      packages="$packages intel-media-va-driver-non-free libmfx-gen1.2 libvpl2 mesa-va-drivers mesa-vulkan-drivers vainfo"; \
    fi; \
    apt-get install -y --no-install-recommends $packages; \
    find /usr/share/fonts /usr/local/share/fonts -type d -exec touch -m -d "@$(date +%s)" {} +; \
    fc-cache -s; \
    rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
      amd64) s6arch=x86_64; s6sum="$S6_OVERLAY_X86_64_SHA256" ;; \
      arm64) s6arch=aarch64; s6sum="$S6_OVERLAY_AARCH64_SHA256" ;; \
      *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; \
    esac; \
    base="https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}"; \
    cd /tmp; \
    curl -fsSLO "$base/s6-overlay-noarch.tar.xz"; \
    curl -fsSLO "$base/s6-overlay-${s6arch}.tar.xz"; \
    printf '%s  %s\n' "$S6_OVERLAY_NOARCH_SHA256" s6-overlay-noarch.tar.xz \
      "$s6sum" "s6-overlay-${s6arch}.tar.xz" | sha256sum -c -; \
    tar -C / -Jxpf s6-overlay-noarch.tar.xz; \
    tar -C / -Jxpf "s6-overlay-${s6arch}.tar.xz"; \
    rm s6-overlay-*.tar.xz
# The base image's `node` user holds uid 1000.
RUN userdel --remove node \
 && groupadd --gid 1000 lar \
 && useradd --uid 1000 --gid lar --no-create-home --home-dir /nonexistent \
      --shell /usr/sbin/nologin lar \
 && groupadd --system --gid 901 convex \
 && useradd --system --uid 901 --gid convex --no-create-home --home-dir /nonexistent \
      --shell /usr/sbin/nologin convex \
 && groupadd --system --gid 902 caddy \
 && useradd --system --uid 902 --gid caddy --no-create-home --home-dir /nonexistent \
      --shell /usr/sbin/nologin caddy

# The Convex image ships its binaries executable by root only; the backend runs as `convex`.
COPY --from=convex --chmod=755 /convex/convex-local-backend /convex/generate_key /app/convex/
COPY --from=argv-secret --chmod=755 /argv-secret.so /app/convex/argv-secret.so
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
ARG CONVEX_IMAGE
RUN printf '%s\n' "$CONVEX_IMAGE" >/app/convex/image
COPY --from=build-platform /out/platform /app/platform
COPY --from=build-media /src/apps/media/dist /app/media/dist
COPY --from=build-web-movies /src/apps/web/movies/dist /app/web
COPY --from=build-web-music /src/apps/web/music/dist /app/music
COPY --from=build-web-account /src/apps/web/account/dist /app/account
COPY --from=build-cli /out/cli /app/cli
COPY deploy/image/lar-cli.sh /usr/local/bin/lar
COPY deploy/image/rootfs/ /

ENV NODE_ENV=production \
    LAR_BASE_URL=http://localhost:8080 \
    PUID=1000 \
    PGID=1000 \
    S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    S6_VERBOSITY=1 \
    S6_SERVICES_GRACETIME=24000 \
    S6_KILL_GRACETIME=3000
# On a stop, s6 stops the media service first, which ends open responses 3 s in, closes its
# streams, and exits within 5 s, then the Convex backend (with SIGINT, which shuts its database
# down cleanly) and Caddy. It waits up to 24 seconds for them and 3 more before it kills what is
# left, so give the container a 30-second stop timeout (`--stop-timeout 30`, or Compose's
# stop_grace_period).

ARG LAR_VERSION=
LABEL org.opencontainers.image.title="Lar" \
  org.opencontainers.image.source="https://github.com/lmdevv/lar" \
  org.opencontainers.image.version="${LAR_VERSION}"

VOLUME ["/data", "/transcode"]
EXPOSE 8080
# The media service starts only after init, which backs up before an upgrade and deploys the core,
# so the start period is long; it ends at the first passing check. The media service is
# checked directly, past Caddy, which its per-client rate limits never count; Caddy through /convex.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10m --start-interval=2s \
  CMD curl -fsS http://127.0.0.1:4300/api/health | grep -q '"backend":"connected"' \
   && curl -fsS -o /dev/null http://127.0.0.1:8080/convex/version
ENTRYPOINT ["/init"]
