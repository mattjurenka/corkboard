// The fleet distro's own NixOS config (bridge/wsl.ts's "config" step):
// ~/fleet-host/flake.nix in WSL's `fleet`, made here from what the account
// and the user say, never edited by hand. It is NixOS-WSL with corkboard's
// fleet host module (fleet/host/corkboard.nix) on it, corkboard pinned to
// the app's own release so a host is what the app that set it up expects.
//
// Pure: the same input, the same text, which the "config" step compares
// with what's in the distro, and fleet-host.test.ts with a golden file.

// The upstream NixOS-WSL release the distro is imported from (wsl.ts).
export const NIXOS_WSL_TAG = "2605.7.2";
// The NixOS-WSL module the host is built with: a commit on its main, not
// that release, which is for 26.05's nixpkgs. corkboard's is unstable, and
// the release's module fails against it (its boot.bootspec.enable, which
// unstable has dropped, 2026-12-01); main's evaluates the whole host.
export const NIXOS_WSL_MODULE = "05721a428830972f025a8575b1a19c418d422d1b";
// Its one input that doesn't follow ours, at the rev its own flake.lock has:
// with it, every input is pinned, so every PC on a release locks the same.
export const FLAKE_COMPAT = "5edf11c44bc78a0d334f6334cdaf7d60d732daab";
// Where corkboard's releases are tagged (v<app version>).
export const CORKBOARD_FLAKE = "github:mattjurenka/corkboard";
// NixOS-WSL's login user, which owns the fleet: uid 1000 in every distro it makes.
export const OWNER = "nixos";
export const OWNER_UID = 1000;
export const HOME = `/home/${OWNER}`;
// fleetd's relay-only device (fleet/fleetd/node.ts), which the "device" step makes.
export const DEVICE_FILE = `${HOME}/.local/state/corkboard/fleet/device.json`;
// Where the flake is, and the name of its one configuration.
export const FLAKE_DIR = `${HOME}/fleet-host`;

// What a slot is counted at besides its VM's memory (corkboard.nix's
// memoryBudget: "each counted at its memory plus 512").
export const SLOT_OVERHEAD = 512;
// What the distro keeps for itself: systemd, nix builds, fleetd.
export const DISTRO_RESERVE = 2048;
// The memory a slot may be given, MiB, smallest first.
export const SLOT_MEMORY = [4096, 6144, 8192, 12288];
const DEFAULT_SLOT_MEMORY = 6144;

export type HostInput = {
  // The app's version: corkboard's input is its tag.
  version: string;
  // The fleet's name for this machine (fleetd's environment), and the distro's hostname.
  environment: string;
  // The node's tunnel URL, for fleetd's NodeLink.
  nodeUrl: string;
  // The Claude account a brainless spawn runs as; null for none.
  defaultAccount: string | null;
  // The forge repos a coding spawn's git grant covers, owner/* patterns.
  repos: string[];
  slots: number;
  // MiB each slot's VM may have.
  memory: number;
  // x86_64-linux or aarch64-linux.
  system: string;
};

// How many slots of `memory` MiB fit in a WSL VM of `limit` MiB.
export function slotsFitting(limit: number, memory: number): number {
  return Math.max(0, Math.floor((limit - DISTRO_RESERVE) / (memory + SLOT_OVERHEAD)));
}

// What the user picks from, and the pick made for them: each slot size at
// least one slot fits, with how many do, and 6 GiB slots (or the largest
// that fits) as many as fit.
export function sizing(limit: number): { choices: { memory: number; most: number }[]; memory: number; slots: number } {
  const choices = SLOT_MEMORY.map((memory) => ({ memory, most: slotsFitting(limit, memory) })).filter((c) => c.most > 0);
  const pick = choices.find((c) => c.memory === DEFAULT_SLOT_MEMORY) ?? choices[choices.length - 1];
  return { choices, memory: pick?.memory ?? 0, slots: pick?.most ?? 0 };
}

// The agents' budget: every slot full.
export const memoryBudget = (slots: number, memory: number) => slots * (memory + SLOT_OVERHEAD);

const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const VERSION = /^\d+\.\d+\.\d+(-[\w.]+)?$/;
const REPO = /^[\w.-]+\/(\*|[\w.-]+)$/;
const ACCOUNT = /^[\w.-]{1,64}$/;

// A Nix string literal of s.
const str = (s: string) => `"${s.replace(/[\\"$]/g, (c) => (c === "$" ? "\\$" : `\\${c}`))}"`;

export function hostFlake(i: HostInput): string {
  if (!VERSION.test(i.version)) throw new Error(`corkboard's version ${i.version} isn't a release's`);
  if (!NAME.test(i.environment)) throw new Error(`${i.environment} isn't a host name`);
  if (!/^https:\/\/\S+$/.test(i.nodeUrl)) throw new Error("the node has no tunnel URL");
  if (i.defaultAccount !== null && !ACCOUNT.test(i.defaultAccount)) throw new Error(`${i.defaultAccount} isn't an account's name`);
  for (const r of i.repos) if (!REPO.test(r)) throw new Error(`${r} isn't owner/repo`);
  if (!Number.isInteger(i.slots) || i.slots < 1 || i.slots > 64) throw new Error("slots is 1 to 64");
  if (!SLOT_MEMORY.includes(i.memory)) throw new Error(`a slot's memory is one of ${SLOT_MEMORY.join(", ")} MiB`);
  if (i.system !== "x86_64-linux" && i.system !== "aarch64-linux") throw new Error(`no fleet on ${i.system}`);
  const git = i.repos.length
    ? `
            # Its git: the account's repos on the forge, pushing to agent/<spawn>/ branches.
            templates.coding.git = {
              repos = [ ${i.repos.map(str).join(" ")} ];
              permissions = { contents = "write"; pull_requests = "write"; issues = "read"; metadata = "read"; };
              refs = [ "agent/{spawn}/*" ];
            };`
    : "";
  return `# This PC's fleet host, written by corkboard's Fleet tab; it is written
# again from the tab, so an edit here doesn't last.
{
  inputs = {
    corkboard.url = ${str(`${CORKBOARD_FLAKE}/v${i.version}`)};
    nixpkgs.follows = "corkboard/nixpkgs";
    nixos-wsl = {
      url = ${str(`github:nix-community/NixOS-WSL/${NIXOS_WSL_MODULE}`)};
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.flake-compat.url = ${str(`github:edolstra/flake-compat/${FLAKE_COMPAT}`)};
    };
  };

  outputs = { corkboard, nixpkgs, nixos-wsl, ... }: {
    nixosConfigurations.${str(i.environment)} = nixpkgs.lib.nixosSystem {
      system = ${str(i.system)};
      modules = [
        nixos-wsl.nixosModules.default
        corkboard.nixosModules.fleet
        ({ pkgs, ... }: {
          # The release the distro was imported from (NIXOS_WSL_TAG).
          system.stateVersion = "26.05";
          wsl.enable = true;
          wsl.defaultUser = ${str(OWNER)};
          networking.hostName = ${str(i.environment)};
          nix.settings.experimental-features = [ "nix-command" "flakes" ];
          # forgejo and sqlite for the account's forge, run here by the PC's node when it leads.
          environment.systemPackages = [ pkgs.curl pkgs.git pkgs.forgejo pkgs.sqlite ];

          # fleetd runs from boot as the owner (a system unit, under WSL), logged in or not.
          users.users.${OWNER} = { uid = ${OWNER_UID}; linger = true; extraGroups = [ "kvm" ]; };
          security.polkit.enable = true;

          services.corkboard.fleet = {
            enable = true;
            owner = ${str(OWNER)};
            uid = ${OWNER_UID};
            environment = ${str(i.environment)};
            slots = ${i.slots};
            memoryBudget = ${memoryBudget(i.slots, i.memory)};
            offer.memory = ${i.memory};
            defaultAccount = ${i.defaultAccount === null ? "null" : str(i.defaultAccount)};
            node = {
              url = ${str(i.nodeUrl)};
              device = ${str(DEVICE_FILE)};
            };
            templates.coding.capabilities = [ "claude-code" "coding" ];${git}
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
`;
}
