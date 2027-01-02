# NixOS module for the `lar` CLI. A host that runs services.lar gets it already pointed at
# that server (nix/module.nix). Any other machine that talks to the same server imports just this
# module (`lar.nixosModules.cli`) and sets:
#
#   programs.lar = {
#     enable = true;
#     convexUrl = "http://nas.tailnet.ts.net:8080/convex";
#     mediaUrl = "http://nas.tailnet.ts.net:8080";
#   };
#
# Each user still runs `lar auth login` once (or sets LAR_CORE_API_KEY), so no key enters the
# Nix store.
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
    environment = {
      systemPackages = [ cfg.package ];
      sessionVariables = shared.sessionVariables cfg;
    };
  };
}
