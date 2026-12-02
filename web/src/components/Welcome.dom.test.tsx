// A machine's first start, joining an account: the code, where it's
// approved and the time left on it; a code that expired, a new one with ⏎.
import "@/testing/dom";
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, press, render, settle } from "@/testing/render";
import { type AccountCall, Welcome, left } from "./Welcome";

afterEach(cleanup);

describe("Welcome, joining", () => {
  test("shows the code, where to type it and how long it's good for", async () => {
    const expires = Date.now() + 9 * 60_000 + 30_000;
    const call: AccountCall = async () => ({ join: { code: "JW3GN-5ET2R", expires } });
    const { el } = render(<Welcome call={call} done={() => {}} resume={{ code: "JW3GN-5ET2R", expires }} />);
    await settle();
    const text = el.textContent!;
    expect(text).toContain("JW3GN-5ET2R");
    expect(text).toContain("on a device in the account: ctrl+shift+p Pair a device, and type this code");
    expect(text).toMatch(/waiting for it · 9:(29|30)/);
  });

  test("once the digits match, says it's joining", async () => {
    const call: AccountCall = async () => ({ join: { code: "JW3GN-5ET2R", accepted: true } });
    const { el } = render(<Welcome call={call} done={() => {}} resume={{ code: "JW3GN-5ET2R", accepted: true }} />);
    await settle();
    expect(el.textContent).toContain("joining…");
  });

  test("a code that expired: ⏎ asks for a new one", async () => {
    const asked: string[] = [];
    const call: AccountCall = async (path) => (asked.push(path), path === "/account/join" ? { join: { code: "NEW00-CODE0" } } : { join: { error: "the code expired" } });
    const { el } = render(<Welcome call={call} done={() => {}} resume={{ error: "the code expired" }} />);
    await settle();
    expect(el.textContent).toContain("the code expired");
    expect(el.textContent).toContain("⏎ new code");
    press(el.querySelector("[role=dialog]")!, "Enter");
    await settle();
    expect(asked).toContain("/account/join");
    expect(el.textContent).toContain("NEW00-CODE0");
  });
});

describe("Welcome, joined", () => {
  test("names this machine and who let it in; the account's key on d", async () => {
    const joined = { account: "1UeG7QJReyCIz5njRJS4do5k4oOT8Gz8v2v7XGAnKak", name: "desktop", by: "omni-laptop" };
    let started = 0;
    const call: AccountCall = async () => ({ join: joined });
    const { el } = render(<Welcome call={call} done={() => started++} resume={joined} />);
    await settle();
    expect(el.textContent).toContain("joined as desktop");
    expect(el.textContent).toContain("approved by omni-laptop");
    expect(el.textContent).not.toContain(joined.account);
    const dialog = el.querySelector("[role=dialog]")!;
    press(dialog, "d");
    await settle();
    expect(el.textContent).toContain(`account ${joined.account}`);
    press(dialog, "Enter");
    expect(started).toBe(1);
  });
});

describe("left", () => {
  test("is m:ss, never below 0:00", () => {
    expect(left(90_500, 0)).toBe("1:31");
    expect(left(0, 5_000)).toBe("0:00");
  });
});
