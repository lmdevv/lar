# Home Manager module for the `lar` CLI, on Linux or macOS:
#
#   programs.lar = {
#     enable = true;
#     convexUrl = "http://nas.tailnet.ts.net:8080/convex";
#     mediaUrl = "http://nas.tailnet.ts.net:8080";
#   };
#
# You still run `lar auth login` once (or set LAR_CORE_API_KEY), so no key enters the Nix store.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.lar;

  shared = import ./cli-options.nix { inherit lib pkgs; };
in
{
  options.programs.lar = shared.options;

  config = lib.mkIf cfg.enable {
    home.packages = [ cfg.package ];
    home.sessionVariables = shared.sessionVariables cfg;
  };
}
