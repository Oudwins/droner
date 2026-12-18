{
  description = "droner";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-25.11";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs =
    {
      self,
      nixpkgs,
      flake-utils,
    }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = import nixpkgs { inherit system; };
        dronerDev = pkgs.writeShellScriptBin "droner" ''
          exec ${pkgs.just}/bin/just cli "$@"
        '';
      in
      {
        devShells.default = pkgs.mkShell {
          packages = with pkgs; [
            nodejs_24
            tmux
            fzf
            gh
            go
            gopls
            git
            gnumake
            sqlc
            just
            dronerDev
          ] ++ pkgs.lib.optionals pkgs.stdenv.isLinux [
            psmisc
          ];
        };
      }
    );
}
