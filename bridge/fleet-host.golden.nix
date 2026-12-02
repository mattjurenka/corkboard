# This PC's fleet host, written by corkboard's Fleet tab; it is written
# again from the tab, so an edit here doesn't last.
{
  inputs = {
    corkboard.url = "github:mattjurenka/corkboard/v0.1.0-rc10";
    nixpkgs.follows = "corkboard/nixpkgs";
    nixos-wsl = {
      url = "github:nix-community/NixOS-WSL/05721a428830972f025a8575b1a19c418d422d1b";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.flake-compat.url = "github:edolstra/flake-compat/5edf11c44bc78a0d334f6334cdaf7d60d732daab";
    };
  };

  outputs = { corkboard, nixpkgs, nixos-wsl, ... }: {
    nixosConfigurations."omni-desktop" = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        nixos-wsl.nixosModules.default
        corkboard.nixosModules.fleet
        ({ pkgs, ... }: {
          # The release the distro was imported from (NIXOS_WSL_TAG).
          system.stateVersion = "26.05";
          wsl.enable = true;
          wsl.defaultUser = "nixos";
          networking.hostName = "omni-desktop";
          nix.settings.experimental-features = [ "nix-command" "flakes" ];
          # forgejo and sqlite for the account's forge, run here by the PC's node when it leads.
          environment.systemPackages = [ pkgs.curl pkgs.git pkgs.forgejo pkgs.sqlite ];

          # fleetd runs from boot as the owner (a system unit, under WSL), logged in or not.
          users.users.nixos = { uid = 1000; linger = true; extraGroups = [ "kvm" ]; };
          security.polkit.enable = true;

          services.corkboard.fleet = {
            enable = true;
            owner = "nixos";
            uid = 1000;
            environment = "omni-desktop";
            slots = 2;
            memoryBudget = 13312;
            offer.memory = 6144;
            defaultAccount = "personal";
            node = {
              url = "https://portal.corkboard.fyi/n/tXwvWRd0Ce7CGvviZ6KtY_";
              device = "/home/nixos/.local/state/corkboard/fleet/device.json";
            };
            templates.coding.capabilities = [ "claude-code" "coding" ];
            # Its git: the account's repos on the forge, pushing to agent/<spawn>/ branches.
            templates.coding.git = {
              repos = [ "mattjurenka/*" ];
              permissions = { contents = "write"; pull_requests = "write"; issues = "read"; metadata = "read"; };
              refs = [ "agent/{spawn}/*" ];
            };
            guestModules = [
              ({ pkgs, ... }: {
                nixpkgs.overlays = [ corkboard.inputs.claude-code.overlays.default ];
                environment.systemPackages = [ pkgs.claude-code ];
              })
            ];
          };
        })
      ];
    };
  };
}
