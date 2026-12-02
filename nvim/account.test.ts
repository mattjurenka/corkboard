// The account only on this machine (corkboard.account): when the Settings
// row and the Fleet tab's banner are offered.
import { afterAll, describe, expect, test } from "bun:test";
import { sandbox } from "./testing";

const box = sandbox({ repo: false });
afterAll(() => box.cleanup());

const only = (state: unknown) => box.lua(`return require("corkboard.account").only_here(input.state) or vim.NIL`, { state });

describe("account.only_here", () => {
  test("is the relay's host for an account that's only here, and nothing otherwise", async () => {
    expect(await only({ account: true, online: false, host: "corkboard.fyi", passphrase: false })).toBe("corkboard.fyi");
    expect(await only({ account: true, online: true, host: "corkboard.fyi", passphrase: false })).toBeNull();
    expect(await only({ account: false, online: false, host: "corkboard.fyi", passphrase: false })).toBeNull();
    expect(await only(null)).toBeNull();
  });
});
