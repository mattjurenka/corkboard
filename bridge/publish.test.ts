// Putting the account on the relay from the page (publish.ts).

import { describe, expect, it } from "bun:test";
import { RelayError } from "../lib/e2ee/relay";
import { ONLY_HERE, publishToRelay } from "./publish";

const deps = (publish: (invite: string | null, pass?: string) => Promise<unknown>, restarts = true) => ({ publish, restart: () => restarts });

describe("publishToRelay", () => {
  it("publishes, with the invite trimmed and the passphrase, and says whether the bridge restarts", async () => {
    const seen: unknown[] = [];
    const run = (invite: unknown, pass: unknown, restarts: boolean) => publishToRelay(deps(async (i, p) => void seen.push([i, p]), restarts), invite, pass);
    expect(await run("  abc  ", "pw", true)).toEqual({ done: true, restarting: true });
    expect(await run("", undefined, false)).toEqual({ done: true, restarting: false });
    expect(await run(7, "", true)).toEqual({ done: true, restarting: true });
    expect(seen).toEqual([["abc", "pw"], [null, undefined], [null, undefined]]);
  });

  it("asks for an invite where the relay wants one, and lets any other failure through", async () => {
    expect(await publishToRelay(deps(async () => Promise.reject(new RelayError(403, "an invite is needed")))), "").toEqual({ invite: true, error: "an invite is needed" });
    await expect(publishToRelay(deps(async () => Promise.reject(new RelayError(409, "taken"))))).rejects.toThrow("taken");
    await expect(publishToRelay(deps(async () => Promise.reject(new Error("wrong passphrase"))))).rejects.toThrow("wrong passphrase");
  });

  it("points the Fleet tab's errors at Settings", () => {
    expect(ONLY_HERE("corkboard.fyi")).toContain('Settings → "Put this account on corkboard.fyi"');
  });
});
