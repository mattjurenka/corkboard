// The fleet distro's flake (fleet-host.ts): sized from WSL's memory, and
// written as the hand-built PC's was, which fleet-host.golden.nix holds.
// UPDATE_GOLDEN=1 writes the file again from what the generator makes.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type HostInput, hostFlake, memoryBudget, sizing, slotsFitting } from "./fleet-host";

// The PC fleet first ran on, by hand: 2 slots of 6 GiB, memoryBudget 13312,
// the node's tunnel, git grants for the account's repos, linger and polkit.
const PC: HostInput = {
  version: "0.1.0-rc10",
  environment: "omni-desktop",
  nodeUrl: "https://portal.corkboard.fyi/n/tXwvWRd0Ce7CGvviZ6KtY_",
  defaultAccount: "personal",
  repos: ["mattjurenka/*"],
  slots: 2,
  memory: 6144,
  system: "x86_64-linux",
};

const GOLDEN = join(import.meta.dir, "fleet-host.golden.nix");

describe("the host flake", () => {
  test("is the hand-built PC's, from what the account and the user say", () => {
    const text = hostFlake(PC);
    if (process.env.UPDATE_GOLDEN) writeFileSync(GOLDEN, text);
    expect(text).toBe(readFileSync(GOLDEN, "utf8"));
    expect(text).toContain("memoryBudget = 13312;");
    expect(text).toContain('corkboard.url = "github:mattjurenka/corkboard/v0.1.0-rc10";');
    expect(text).toContain("linger = true;");
    expect(text).toContain("security.polkit.enable = true;");
  });

  test("leaves git out with no repos, and says no account as null", () => {
    const text = hostFlake({ ...PC, repos: [], defaultAccount: null });
    expect(text).not.toContain("templates.coding.git");
    expect(text).toContain("defaultAccount = null;");
  });

  test("refuses what would make bad Nix or a bad host", () => {
    expect(() => hostFlake({ ...PC, environment: "Omni Desktop" })).toThrow("isn't a host name");
    expect(() => hostFlake({ ...PC, version: "dev" })).toThrow("isn't a release's");
    expect(() => hostFlake({ ...PC, nodeUrl: "http://x" })).toThrow("tunnel URL");
    expect(() => hostFlake({ ...PC, repos: ['a/b"; evil = "'] })).toThrow("isn't owner/repo");
    expect(() => hostFlake({ ...PC, defaultAccount: "a b" })).toThrow("account's name");
    expect(() => hostFlake({ ...PC, slots: 0 })).toThrow("slots");
    expect(() => hostFlake({ ...PC, memory: 5000 })).toThrow("memory");
  });

  test("escapes what goes in a string", () => {
    expect(hostFlake({ ...PC, nodeUrl: "https://x/${builtins.abort}" })).toContain('url = "https://x/\\${builtins.abort}";');
  });
});

describe("sizing", () => {
  test("fits slots and their 512 MiB beside the distro's own 2 GiB", () => {
    expect(memoryBudget(2, 6144)).toBe(13312);
    expect(slotsFitting(16384, 6144)).toBe(2);
    expect(slotsFitting(15000, 6144)).toBe(1);
    expect(slotsFitting(4096, 4096)).toBe(0);
  });

  test("picks 6 GiB slots, as many as fit, and offers what else fits", () => {
    // A 32 GiB PC: WSL's default half.
    expect(sizing(16384)).toEqual({
      choices: [
        { memory: 4096, most: 3 },
        { memory: 6144, most: 2 },
        { memory: 8192, most: 1 },
        { memory: 12288, most: 1 },
      ],
      memory: 6144,
      slots: 2,
    });
    // Too small for 6 GiB: the largest that fits.
    expect(sizing(7000)).toEqual({ choices: [{ memory: 4096, most: 1 }], memory: 4096, slots: 1 });
    expect(sizing(4000)).toEqual({ choices: [], memory: 0, slots: 0 });
  });
});
