{
  description = "Lar: self-hosted media for people and agents";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      linuxSystems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forLinux = f: nixpkgs.lib.genAttrs linuxSystems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_24
            pkgs.pnpm
            # ffmpeg-full carries libvpl (Intel QSV); the default ffmpeg does not.
            pkgs.ffmpeg-full
            pkgs.libheif
            pkgs.exiftool
            pkgs.curl
            pkgs.unzip
            pkgs.dvdauthor
            pkgs.fontconfig
          ];
          FONTCONFIG_FILE = pkgs.makeFontsConf { fontDirectories = [ pkgs.dejavu_fonts ]; };
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt);

      packages = forAllSystems (
        pkgs:
        let
          inherit (pkgs.stdenv.hostPlatform) isLinux;
          cli = pkgs.callPackage ./nix/cli.nix { };
          lar = pkgs.callPackage ./nix/package.nix { };
        in
        {
          inherit cli;
          default = if isLinux then lar else cli;
        }
        // nixpkgs.lib.optionalAttrs isLinux { inherit lar; }
      );

      apps = forAllSystems (
        pkgs:
        let
          lar = {
            type = "app";
            program = nixpkgs.lib.getExe self.packages.${pkgs.stdenv.hostPlatform.system}.cli;
            meta.description = "The Lar command line";
          };
        in
        {
          default = lar;
          cli = lar;
        }
      );

      overlays.default = final: _prev: {
        lar = final.callPackage ./nix/package.nix { };
        lar-cli = final.callPackage ./nix/cli.nix { };
      };

      # `cli` is a path, like the server module's own import of it, so a system can import both.
      nixosModules = {
        lar = import ./nix/module.nix;
        default = self.nixosModules.lar;
        cli = ./nix/cli-module.nix;
      };

      homeManagerModules = {
        lar = ./nix/home-module.nix;
        default = self.homeManagerModules.lar;
      };

      checks = forLinux (
        pkgs:
        let
          evaluate =
            settings:
            let
              evaluated = nixpkgs.lib.nixosSystem {
                inherit (pkgs.stdenv.hostPlatform) system;
                modules = [
                  self.nixosModules.default
                  {
                    boot.isContainer = true;
                    system.stateVersion = "26.05";
                    services.lar = {
                      enable = true;
                      libraryDirs = [ "/srv/media/movies" ];
                    }
                    // settings;
                  }
                ];
              };
              inherit (evaluated) config;
              service = config.systemd.services.lar-server;
            in
            pkgs.writeText "lar-module-check" (
              builtins.toJSON {
                containers = builtins.mapAttrs (_: container: {
                  inherit (container)
                    image
                    ports
                    volumes
                    environment
                    ;
                }) config.virtualisation.oci-containers.containers;
                proxy = config.systemd.services.lar-proxy.environment;
                inherit (service) environment serviceConfig;
                firewall = config.networking.firewall.allowedTCPPorts;
                groups = config.users.users.lar-server.extraGroups;
              }
            );
        in
        {
          package = self.packages.${pkgs.stdenv.hostPlatform.system}.lar;
          inherit (self.packages.${pkgs.stdenv.hostPlatform.system}) cli;
          module = evaluate { };
          module-qsv = evaluate {
            guestUrl = "https://Guests.tailnet.ts.net/";
            hardwareAcceleration = "qsv";
            openFirewall = true;
            tmdbApiKeyFile = "/run/secrets/tmdb-api-key";
            environmentFile = "/run/secrets/media.env";
            otlpEndpoint = "http://127.0.0.1:4318";
            qsvDevice = "/dev/dri/renderD129";
            extraEnvironment.LIBVA_DRIVER_NAME = "iHD";
          };
          # The service writes in its folders and empties transcodeDir at every start, so evaluation
          # refuses any that overlaps a library or the core's database and secrets.
          module-overlaps =
            let
              inherit (nixpkgs) lib;
              refused =
                { settings, ... }:
                map (assertion: assertion.message) (
                  lib.filter (assertion: !assertion.assertion)
                    (nixpkgs.lib.nixosSystem {
                      inherit (pkgs.stdenv.hostPlatform) system;
                      modules = [
                        self.nixosModules.default
                        {
                          boot.isContainer = true;
                          system.stateVersion = "26.05";
                          services.lar = {
                            enable = true;
                            libraryDirs = [ "/srv/media/movies" ];
                          }
                          // settings;
                        }
                      ];
                    }).config.assertions
                );
              refusals = {
                library-inside-data-root = {
                  settings.libraryDirs = [ "/var/lib/lar/server/library" ];
                  messagePart = "dataDir (/var/lib/lar) and the library (/var/lib/lar/server/library)";
                };
                library-holding-data-root = {
                  settings.libraryDirs = [ "/var/lib" ];
                  messagePart = "dataDir (/var/lib/lar) and the library (/var/lib)";
                };
                library-written-loosely = {
                  settings.libraryDirs = [ "/srv/media/../media/./movies/" ];
                  messagePart = "without `.`, `..`, `//`, or a trailing `/`: /srv/media/../media/./movies/";
                };
                data-root-written-loosely = {
                  settings.dataDir = "/var/lib//media";
                  messagePart = "without `.`, `..`, `//`, or a trailing `/`: /var/lib//media";
                };
                transcodes-inside-library = {
                  settings.transcodeDir = "/srv/media/movies/.transcode";
                  messagePart = "transcodeDir (/srv/media/movies/.transcode) and the library (/srv/media/movies)";
                };
                guest-url-with-path = {
                  settings.guestUrl = "https://guests.tailnet.ts.net/guest";
                  messagePart = "guestUrl must be an http or https origin";
                };
                guest-url-on-household-host = {
                  settings = {
                    publicUrl = "http://nas:8080";
                    guestUrl = "https://NAS.:8443";
                  };
                  messagePart = "guestUrl names the household's host (nas)";
                };
                runtime-inside-library = {
                  settings.libraryDirs = [ "/run" ];
                  messagePart = "a runtime folder (/run/lar-server) and the library (/run)";
                };
                backups-holding-database = {
                  settings.backupDir = "/var/lib/lar/core";
                  messagePart = "backupDir (/var/lib/lar/core) and the core's database (/var/lib/lar/core/convex)";
                };
                transcodes-inside-database = {
                  settings.transcodeDir = "/var/lib/lar/core/convex/transcode";
                  messagePart = "transcodeDir (/var/lib/lar/core/convex/transcode) and the core's database (/var/lib/lar/core/convex)";
                };
                backups-inside-secrets = {
                  settings.backupDir = "/var/lib/lar/core/secrets/backups";
                  messagePart = "backupDir (/var/lib/lar/core/secrets/backups) and the core's secrets (/var/lib/lar/core/secrets)";
                };
                relative-library = {
                  settings.libraryDirs = [ "srv/media/movies" ];
                  messagePart = "without `.`, `..`, `//`, or a trailing `/`: srv/media/movies";
                };
                transcodes-holding-backups = {
                  settings.transcodeDir = "/var/lib/lar/core";
                  messagePart = "transcodeDir (/var/lib/lar/core) and backupDir (/var/lib/lar/core/backups)";
                };
                transcodes-holding-state = {
                  settings.transcodeDir = "/var/lib/lar";
                  messagePart = "transcodeDir (/var/lib/lar) and dataDir/server (/var/lib/lar/server)";
                };
                backups-inside-transcodes = {
                  settings = {
                    transcodeDir = "/mnt/fast/transcode";
                    backupDir = "/mnt/fast/transcode/backups";
                  };
                  messagePart = "transcodeDir (/mnt/fast/transcode) and backupDir (/mnt/fast/transcode/backups)";
                };
                photos-inside-transcodes = {
                  settings = {
                    transcodeDir = "/mnt/fast/transcode";
                    photosDir = "/mnt/fast/transcode/photos";
                  };
                  messagePart = "transcodeDir (/mnt/fast/transcode) and photosDir (/mnt/fast/transcode/photos)";
                };
                photos-inside-library = {
                  settings.photosDir = "/srv/media/movies/photos";
                  messagePart = "photosDir (/srv/media/movies/photos) and the library (/srv/media/movies)";
                };
              };
              accepted = {
                defaults = { };
                shared-libraries = {
                  port = 8099;
                  dataDir = "/var/lib/lar";
                  transcodeDir = "/var/cache/lar/transcode";
                  libraryDirs = [
                    "/srv/shared/movies"
                    "/srv/shared/music"
                  ];
                };
                backups-elsewhere = {
                  backupDir = "/mnt/backups/media";
                  transcodeDir = "/mnt/fast/media-transcode";
                };
                photos-elsewhere.photosDir = "/mnt/photos";
              };
              missed = lib.filterAttrs (
                _: refusal: !lib.any (lib.hasInfix refusal.messagePart) (refused refusal)
              ) refusals;
              wronglyRefused = lib.filterAttrs (_: messages: messages != [ ]) (
                lib.mapAttrs (_: settings: refused { inherit settings; }) accepted
              );
            in
            assert lib.assertMsg (
              missed == { }
            ) "services.lar accepted overlapping folders: ${toString (builtins.attrNames missed)}";
            assert lib.assertMsg (
              wronglyRefused == { }
            ) "services.lar refused folders that overlap nothing: ${builtins.toJSON wronglyRefused}";
            pkgs.writeText "lar-module-overlaps-check" (builtins.toJSON (lib.mapAttrs (_: refused) refusals));
          # The guest door's host Caddy gets (`LAR_GUEST_HOST`): the guest address's host as the
          # media service reads one (`doorHostOf`), lowercase and without DNS's root dot.
          module-guest-host =
            let
              inherit (nixpkgs) lib;
              guestHost =
                settings:
                (nixpkgs.lib.nixosSystem {
                  inherit (pkgs.stdenv.hostPlatform) system;
                  modules = [
                    self.nixosModules.default
                    {
                      boot.isContainer = true;
                      system.stateVersion = "26.05";
                      services.lar = {
                        enable = true;
                        publicUrl = "http://nas:8080";
                      }
                      // settings;
                    }
                  ];
                }).config.systemd.services.lar-proxy.environment.LAR_GUEST_HOST;
              actual = lib.mapAttrs (_: guestHost) {
                none = { };
                plain.guestUrl = "https://guests.tailnet.ts.net";
                cased-with-root-dot.guestUrl = "https://Guests.Tailnet.TS.net./";
                household-with-root-dot = {
                  publicUrl = "http://NAS.:8080";
                  guestUrl = "https://guests.tailnet.ts.net:8443";
                };
              };
              expected = {
                none = "";
                plain = "guests.tailnet.ts.net";
                cased-with-root-dot = "guests.tailnet.ts.net";
                household-with-root-dot = "guests.tailnet.ts.net";
              };
            in
            assert lib.assertMsg (
              actual == expected
            ) "services.lar gave Caddy the wrong guest host: ${builtins.toJSON actual}";
            pkgs.writeText "lar-module-guest-host-check" (builtins.toJSON actual);
          module-vaapi = evaluate {
            hardwareAcceleration = "vaapi";
            vaapiDevice = "/dev/dri/renderD129";
            libraryWatch = "poll";
            libraryPollSeconds = 120;
          };
          cli-module =
            let
              system =
                modules: settings:
                (nixpkgs.lib.nixosSystem {
                  inherit (pkgs.stdenv.hostPlatform) system;
                  modules = modules ++ [
                    {
                      boot.isContainer = true;
                      system.stateVersion = "26.05";
                    }
                    settings
                  ];
                }).config;
              summary = config: {
                cli = builtins.any (package: package.pname or "" == "lar-cli") config.environment.systemPackages;
                convexUrl = config.environment.sessionVariables.LAR_CORE_URL or null;
                mediaUrl = config.environment.sessionVariables.LAR_SERVER_URL or null;
                server = config.systemd.services ? lar-server;
              };
              serverSettings.services.lar = {
                enable = true;
                publicUrl = "http://nas:8080";
              };
              actual = {
                server = summary (system [ self.nixosModules.default ] serverSettings);
                cliOnly = summary (
                  system [ self.nixosModules.cli ] {
                    programs.lar = {
                      enable = true;
                      convexUrl = "http://nas:3210";
                      mediaUrl = "http://nas:8080";
                    };
                  }
                );
                both = summary (
                  system [
                    self.nixosModules.default
                    self.nixosModules.cli
                  ] serverSettings
                );
                withoutCli = summary (
                  system [ self.nixosModules.default ] {
                    services.lar.enable = true;
                    programs.lar.enable = false;
                  }
                );
              };
              expected = {
                server = {
                  cli = true;
                  convexUrl = "http://nas:8080/convex";
                  mediaUrl = "http://nas:8080";
                  server = true;
                };
                cliOnly = {
                  cli = true;
                  convexUrl = "http://nas:3210";
                  mediaUrl = "http://nas:8080";
                  server = false;
                };
                both = expected.server;
                withoutCli = {
                  cli = false;
                  convexUrl = null;
                  mediaUrl = null;
                  server = true;
                };
              };
            in
            assert nixpkgs.lib.assertMsg (
              actual == expected
            ) "programs.lar: expected ${builtins.toJSON expected}, got ${builtins.toJSON actual}";
            pkgs.writeText "lar-cli-module-check" (builtins.toJSON actual);
          home-module =
            let
              inherit (nixpkgs) lib;
              home =
                settings:
                (lib.evalModules {
                  modules = [
                    self.homeManagerModules.lar
                    {
                      options.home = {
                        packages = lib.mkOption {
                          type = lib.types.listOf lib.types.package;
                          default = [ ];
                        };
                        sessionVariables = lib.mkOption {
                          type = lib.types.lazyAttrsOf (
                            lib.types.oneOf [
                              lib.types.str
                              lib.types.path
                              lib.types.int
                              lib.types.float
                            ]
                          );
                          default = { };
                        };
                      };
                      config._module.args.pkgs = pkgs;
                    }
                    settings
                  ];
                }).config;
              summary = config: {
                cli = builtins.any (package: package.pname or "" == "lar-cli") config.home.packages;
                inherit (config.home) sessionVariables;
              };
              actual = {
                configured = summary (home {
                  programs.lar = {
                    enable = true;
                    convexUrl = "http://nas:3210";
                    mediaUrl = "http://nas:8080";
                  };
                });
                packageOnly = summary (home {
                  programs.lar.enable = true;
                });
                off = summary (home { });
              };
              expected = {
                configured = {
                  cli = true;
                  sessionVariables = {
                    LAR_CORE_URL = "http://nas:3210";
                    LAR_SERVER_URL = "http://nas:8080";
                  };
                };
                packageOnly = {
                  cli = true;
                  sessionVariables = { };
                };
                off = {
                  cli = false;
                  sessionVariables = { };
                };
              };
            in
            assert lib.assertMsg (actual == expected)
              "Home Manager programs.lar: expected ${builtins.toJSON expected}, got ${builtins.toJSON actual}";
            pkgs.writeText "lar-home-module-check" (builtins.toJSON actual);
          vm = pkgs.callPackage ./nix/vm-test.nix { module = self.nixosModules.lar; };
        }
      );
    };
}
