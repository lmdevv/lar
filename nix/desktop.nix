# Lar Movies or Lar Music for the Linux desktop: the app's folder from
# `pnpm --filter @lar-media/desktop build`, run by nixpkgs' Electron, with a launcher entry and an
# icon.
#
#   nix run github:lmdevv/lar#lar-movies
#   nix run github:lmdevv/lar#lar-music
#
# `app` picks the app. Both apps come from one build of apps/desktop, which doesn't depend on `app`,
# so building both builds it once. Dependencies come from pnpm-lock.yaml through fetchPnpmDeps.
# When the lockfile changes, `scripts/check-pnpm-deps-hash.sh --write` updates `hash` below.
{
  lib,
  stdenvNoCC,
  nodejs_24,
  pnpm_12,
  fetchPnpmDeps,
  pnpmConfigHook,
  makeWrapper,
  makeDesktopItem,
  copyDesktopItems,
  jq,
  electron,
  app,
}:
let
  packageJson = lib.importJSON ../apps/desktop/package.json;

  # Each app's names from apps/desktop/src/brands.ts, which the install check compares with the
  # app's built package.json, and its launcher categories.
  brands = {
    movies = {
      name = "Lar Movies";
      executableName = "lar-movies";
      description = "Your movies and shows, streamed from your own Lar server";
      categories = [
        "AudioVideo"
        "Video"
        "Player"
      ];
    };
    music = {
      name = "Lar Music";
      executableName = "lar-music";
      description = "Your own music library, streamed from your Lar server";
      categories = [
        "AudioVideo"
        "Audio"
        "Player"
      ];
    };
  };

  brand = brands.${app};

  sources = lib.fileset.fileFilter (
    file: file.name == "package.json" || file.hasExt "ts" || file.hasExt "tsx"
  );

  # pnpm checks the lockfile against every workspace's package.json. The setup page's stylesheets
  # scan every app's and package's TypeScript for Tailwind classes, as in a checkout, so all of it
  # comes along.
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../pnpm-lock.yaml
      ../pnpm-workspace.yaml
      ../patches
      (sources ../apps)
      (sources ../packages)
      ../apps/desktop/src
      ../apps/desktop/icons
      ../apps/desktop/tsconfig.json
      ../packages/ui
      ../packages/config
    ];
  };

  # Both apps' folders, `movies/` and `music/`, and their icons.
  built = stdenvNoCC.mkDerivation (finalAttrs: {
    pname = "lar-desktop";
    inherit (packageJson) version;
    inherit src;

    pnpmWorkspaces = [ "@lar-media/desktop..." ];

    pnpmDeps = fetchPnpmDeps {
      inherit (finalAttrs)
        pname
        version
        src
        pnpmWorkspaces
        ;
      pnpm = pnpm_12;
      fetcherVersion = 4;
      hash = "sha256-gLC0pWpZBdpIOTyH8UiE0Xii7DukhCvn/HFYEx01yYM=";
    };

    nativeBuildInputs = [
      nodejs_24
      pnpm_12
      pnpmConfigHook
    ];

    buildPhase = ''
      runHook preBuild
      pnpm --filter @lar-media/desktop build
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      cp -r apps/desktop/dist "$out"
      cp -r apps/desktop/icons "$out/icons"
      runHook postInstall
    '';
  });

  folder = "lib/${brand.executableName}";
in
stdenvNoCC.mkDerivation {
  pname = brand.executableName;
  inherit (built) version;

  dontUnpack = true;

  nativeBuildInputs = [
    makeWrapper
    copyDesktopItems
    jq
  ];

  # Electron names the window's class after the app's package.json name, the executable's name,
  # which the launcher matches.
  desktopItems = [
    (makeDesktopItem {
      name = brand.executableName;
      desktopName = brand.name;
      comment = brand.description;
      exec = brand.executableName;
      icon = brand.executableName;
      inherit (brand) categories;
      startupWMClass = brand.executableName;
    })
  ];

  # Electron runs the folder as an app: its package.json names it, which names its folder of saved
  # data, and main.cjs finds preload.cjs and setup/ beside it. Unsetting the two variables does what
  # the packed app's fuses do (scripts/package.ts), so a shell that sets them can't turn the app
  # into Node.
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/lib"
    cp -r ${built}/${app} "$out/${folder}"
    install -Dm644 ${built}/icons/${app}/linux.png \
      "$out/share/icons/hicolor/512x512/apps/${brand.executableName}.png"
    makeWrapper ${lib.getExe electron} "$out/bin/${brand.executableName}" \
      --add-flags "$out/${folder}" \
      --unset ELECTRON_RUN_AS_NODE \
      --unset NODE_OPTIONS
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    manifest="$out/${folder}/package.json"
    [ "$(jq -r .productName "$manifest")" = "${brand.name}" ]
    [ "$(jq -r .name "$manifest")" = "${brand.executableName}" ]
    [ "$(jq -r .description "$manifest")" = "${brand.description}" ]
    [ "$(jq -r .version "$manifest")" = "${built.version}" ]
    for file in main.cjs preload.cjs setup/index.html; do
      [ -f "$out/${folder}/$file" ]
    done
    runHook postInstallCheck
  '';

  passthru = { inherit (built) pnpmDeps; };

  meta = {
    inherit (brand) description;
    homepage = "https://github.com/lmdevv/lar";
    license = lib.licenses.mit;
    mainProgram = brand.executableName;
    platforms = lib.platforms.linux;
  };
}
