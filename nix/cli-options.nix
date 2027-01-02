{ lib, pkgs }:
{
  options = {
    enable = lib.mkEnableOption "the Lar command line";

    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ./cli.nix { };
      defaultText = lib.literalExpression "pkgs.callPackage ./cli.nix { }";
      description = ''
        The `lar` CLI package, built with your nixpkgs. On a nixpkgs too old to build it, use
        the flake's own: `lar.packages.''${pkgs.stdenv.hostPlatform.system}.cli`.
      '';
    };

    convexUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "http://nas.tailnet.ts.net:8080/convex";
      description = ''
        The server's core URL, set as `LAR_CORE_URL`, so `lar auth login` needs no
        `--server`. A profile saved for another server stays unused while it is set.
      '';
    };

    mediaUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "http://nas.tailnet.ts.net:8080";
      description = ''
        The media server's URL, set as `LAR_SERVER_URL`: where the CLI streams, reads logs,
        and signs in.
      '';
    };
  };

  sessionVariables =
    cfg:
    lib.optionalAttrs (cfg.convexUrl != null) { LAR_CORE_URL = cfg.convexUrl; }
    // lib.optionalAttrs (cfg.mediaUrl != null) { LAR_SERVER_URL = cfg.mediaUrl; };
}
