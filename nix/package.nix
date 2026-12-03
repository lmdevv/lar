#   nix build .#media
#
# After a change to pnpm-lock.yaml, `scripts/check-pnpm-deps-hash.sh --write` updates
# `pnpmDeps.hash`.
{
  lib,
  stdenv,
  fetchPnpmDeps,
  pnpmConfigHook,
  pnpm_12,
  nodejs_24,
  ffmpeg-full,
  makeWrapper,
  patchelf,
}:
let
  root = ../.;
  pnpm = pnpm_12;
  nodejs = nodejs_24;
in
stdenv.mkDerivation (finalAttrs: {
  pname = "media";
  version = (lib.importJSON ../packages/platform/package.json).version;

  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.intersection (lib.fileset.gitTracked root) (
      lib.fileset.unions [
        ../package.json
        ../pnpm-lock.yaml
        ../pnpm-workspace.yaml
        ../patches
        ../tsconfig.json
        ../apps
        ../brand
        ../packages
        ../deploy/functions-hash.sh
        ../deploy/image/argv-secret.c
        ../deploy/image/rootfs/etc/caddy/Caddyfile
      ]
    );
  };

  pnpmWorkspaces = [
    "@media/web-movies..."
    "@media/web-music..."
    "@media/web-account..."
    "@media/server..."
    "@media/platform..."
  ];

  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs)
      pname
      version
      src
      pnpmWorkspaces
      ;
    inherit pnpm;
    fetcherVersion = 4;
    hash = "sha256-m0a+pmQ8dAhKdSyKCDV2PLS2XgtG3dIjz4KkytJfizI=";
  };

  nativeBuildInputs = [
    nodejs
    pnpm
    pnpmConfigHook
    makeWrapper
    patchelf
  ];

  buildPhase = ''
    runHook preBuild

    VITE_PLATFORM_URL=__MEDIA_CONVEX_URL__ pnpm --filter @media/web-movies build --base=/movies/
    VITE_PLATFORM_URL=__MEDIA_CONVEX_URL__ pnpm --filter @media/web-music build
    VITE_PLATFORM_URL=__MEDIA_CONVEX_URL__ pnpm --filter @media/web-account build
    pnpm --filter @media/server build
    # The core's configure script imports TypeScript from a workspace package, which Node does not
    # strip inside node_modules, so it ships bundled.
    pnpm --filter @media/server exec esbuild ../../packages/platform/scripts/configure.ts \
      --bundle --platform=node --format=esm --target=node24 --log-level=warning \
      --outfile=../../packages/platform/scripts/configure.mjs

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    lib=$out/lib/media
    mkdir -p $lib/media/scripts $out/bin

    # The core's tsconfig extends the shared config, which `convex deploy` reads.
    pnpm --filter @media/platform --config.inject-workspace-packages=true deploy --prod --offline "$lib/platform"
    rm -rf "$lib/platform/test"
    mkdir -p "$lib/platform/node_modules/@media"
    cp -r packages/config "$lib/platform/node_modules/@media/config"
    sh deploy/functions-hash.sh "$lib/platform" >"$lib/platform/.functions-hash"
    cp packages/platform/scripts/configure.mjs $lib/platform/scripts/
    rm $lib/platform/scripts/configure.ts
    install -D -m 644 deploy/image/rootfs/etc/caddy/Caddyfile $lib/Caddyfile

    # The image's argv-secret shim, which the module's Convex container preloads so the instance
    # secret never appears in a command line (deploy/image/argv-secret.c, docs/security.md). It
    # loads into the container's own glibc, so it carries no store path.
    mkdir -p $lib/convex
    $CC -shared -fPIC -O2 -Wall -Wextra -Werror -o $lib/convex/argv-secret.so deploy/image/argv-secret.c
    patchelf --remove-rpath $lib/convex/argv-secret.so

    cp -r apps/media/dist $lib/media/dist
    cp apps/media/scripts/configure-web.ts $lib/media/scripts/
    cp -r apps/web/movies/dist $lib/web
    cp -r apps/web/music/dist $lib/music
    cp -r apps/web/account/dist $lib/account

    # Without --enable-source-maps and with two malloc arenas, as in the image's run file
    # (docs/decisions/0027, "Idle memory").
    makeWrapper ${lib.getExe nodejs} $out/bin/media-server \
      --add-flags "$lib/media/dist/main.js" \
      --set-default MALLOC_ARENA_MAX 2 \
      --set-default FFMPEG_PATH ${lib.getExe' ffmpeg-full "ffmpeg"} \
      --set-default FFPROBE_PATH ${lib.getExe' ffmpeg-full "ffprobe"} \
      --set-default CONVEX_BACKEND_DIR $lib/platform

    makeWrapper ${lib.getExe nodejs} $out/bin/media-configure-movies \
      --add-flags "$lib/media/scripts/configure-web.ts --from $lib/web"

    makeWrapper ${lib.getExe nodejs} $out/bin/media-configure-account \
      --add-flags "$lib/media/scripts/configure-web.ts --from $lib/account"

    makeWrapper ${lib.getExe nodejs} $out/bin/media-configure-music \
      --add-flags "$lib/media/scripts/configure-web.ts --from $lib/music"

    # The Convex CLI reads the project's package.json, so both run from its folder.
    makeWrapper ${lib.getExe nodejs} $out/bin/media-core-convex \
      --chdir $lib/platform \
      --prefix PATH : ${lib.makeBinPath [ nodejs ]} \
      --add-flags "$lib/platform/node_modules/convex/bin/main.js"

    makeWrapper ${lib.getExe nodejs} $out/bin/media-core-configure \
      --chdir $lib/platform \
      --prefix PATH : ${lib.makeBinPath [ nodejs ]} \
      --add-flags "$lib/platform/scripts/configure.mjs"

    runHook postInstall
  '';

  passthru = { inherit nodejs; };

  meta = {
    description = "Self-hosted media for people and agents: the account client and movies";
    homepage = "https://github.com/lmdevv/media";
    license = lib.licenses.mit;
    mainProgram = "media-server";
    platforms = lib.platforms.linux;
  };
})
