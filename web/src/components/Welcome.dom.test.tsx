// A machine's first start, joining an account: the code, where it's
// approved and the time left on it; a code that expired, a new one with ⏎.
import "@/testing/dom";
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, press, render, settle, type } from "@/testing/render";
import { type AccountCall, Welcome, left, pickThree } from "./Welcome";

afterEach(cleanup);

describe("Welcome, joining", () => {
  test("shows the code, where to type it and how long it's good for", async () => {
    const expires = Date.now() + 9 * 60_000 + 30_000;
    const qr = `corkboard-pair:1:JW3GN5ET2R:${"A".repeat(43)}`;
    const call: AccountCall = async () => ({ join: { code: "JW3GN-5ET2R", qr, expires } });
    const { el } = render(<Welcome call={call} done={() => {}} resume={{ code: "JW3GN-5ET2R", qr, expires }} />);
    await settle();
    expect(el.querySelector("svg[aria-label='pairing code'] path")?.getAttribute("d")).toMatch(/^M\d+ \d+h1v1h-1z/);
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

  test("a code that expired: a new one is asked for at once, and the screen says so", async () => {
    const asked: string[] = [];
    const call: AccountCall = async (path) => (asked.push(path), path === "/account/join" ? { join: { code: "NEW00-CODE0" } } : { join: { error: "that code expired" } });
    const { el } = render(<Welcome call={call} done={() => {}} resume={{ error: "that code expired" }} />);
    await settle();
    expect(asked).toContain("/account/join");
    expect(el.textContent).toContain("NEW00-CODE0");
    expect(el.textContent).toContain("the last code expired; this one is new");
    expect(el.textContent).not.toContain("no such pairing");
  });

  test("a relay that keeps ending them is said, after three new codes", async () => {
    let joins = 0;
    const call: AccountCall = async (path) => (path === "/account/join" ? (joins++, { join: { error: "that code expired" } }) : { join: { error: "that code expired" } });
    const { el } = render(<Welcome call={call} done={() => {}} resume={{ error: "that code expired" }} />);
    for (let i = 0; i < 8; i++) await settle();
    expect(joins).toBe(3);
    expect(el.textContent).toContain("that code expired");
    expect(el.textContent).toContain("⏎ new code");
  });

  test("codes that each show and then expire are renewed three times in all, not for ever", async () => {
    let joins = 0;
    const call: AccountCall = async (path) =>
      path === "/account/join" ? (joins++, { join: { code: `CODE${joins}-AAAAA` } }) : { join: { error: "that code expired" } };
    const { el } = render(<Welcome call={call} done={() => {}} resume={{ error: "that code expired" }} />);
    // Each code is on screen for a poll (1 s) before it ends.
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 1100));
      await settle();
    }
    expect(joins).toBe(3);
    expect(el.textContent).toContain("⏎ new code");
    // The user's own ask starts the count over.
    press(el.querySelector("[role=dialog]")!, "Enter");
    await settle();
    expect(joins).toBe(4);
  }, 20_000);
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

const PHRASE = Array.from({ length: 24 }, (_, i) => `w${i + 1}`).join(" ");

describe("Welcome, a new account", () => {
  test("the relay wants an invite: asks for it, and makes the account with it", async () => {
    const asked: unknown[] = [];
    const call: AccountCall = async (path, body) => {
      if (path !== "/account/create") return {};
      asked.push(body);
      return (body as { invite?: string } | undefined)?.invite === "abc" ? { account: "A", phrase: PHRASE } : { error: "an invite is wanted", invite: true };
    };
    const { el } = render(<Welcome call={call} done={() => {}} />);
    const dialog = el.querySelector("[role=dialog]")!;
    press(dialog, "1");
    await settle();
    expect(el.textContent).toContain("an invite is wanted");
    const field = el.querySelector<HTMLInputElement>("input[aria-label=invite]")!;
    type(field, " abc ");
    press(field, "Enter");
    await settle();
    expect(asked).toEqual([undefined, { invite: "abc" }]);
    expect(el.textContent).toContain("w24");
  });

  test("no invite: ^l makes it on this machine only, and a plain l is typed", async () => {
    const asked: unknown[] = [];
    const call: AccountCall = async (_path, body) => (asked.push(body), body ? { account: "A", phrase: PHRASE } : { error: "an invite is wanted", invite: true });
    const { el } = render(<Welcome call={call} done={() => {}} />);
    press(el.querySelector("[role=dialog]")!, "1");
    await settle();
    expect(el.textContent).toContain("^l on this machine only");
    const field = el.querySelector<HTMLInputElement>("input[aria-label=invite]")!;
    expect(press(field, "l").defaultPrevented).toBe(false);
    expect(press(field, "l", { ctrlKey: true }).defaultPrevented).toBe(true);
    await settle();
    expect(asked).toEqual([undefined, { local: true }]);
    expect(el.textContent).toContain("w24");
  });

  test("the relay wasn't reached: l makes it on this machine only", async () => {
    const asked: unknown[] = [];
    const call: AccountCall = async (_path, body) => (asked.push(body), body ? { account: "A", phrase: PHRASE } : { error: "corkboard.fyi didn't answer", offline: true });
    const { el } = render(<Welcome call={call} done={() => {}} />);
    const dialog = el.querySelector("[role=dialog]")!;
    press(dialog, "1");
    await settle();
    expect(el.textContent).toContain("corkboard.fyi didn't answer");
    expect(el.textContent).toContain("l on this machine only");
    press(dialog, "l");
    await settle();
    expect(asked).toEqual([undefined, { local: true }]);
    expect(el.textContent).toContain("w24");
  });

  test("the phrase is copied with c, then three of its words are said back before it starts", async () => {
    let copied = "";
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void (copied = t) }, configurable: true });
    let started = 0;
    const call: AccountCall = async () => ({ account: "A", phrase: PHRASE });
    const { el } = render(<Welcome call={call} done={() => started++} />);
    const dialog = el.querySelector("[role=dialog]")!;
    press(dialog, "1");
    await settle();
    press(dialog, "c");
    await settle();
    expect(copied).toBe(PHRASE);
    expect(el.textContent).toContain("c copied");
    press(dialog, "Enter");
    await settle();
    const fields = [...el.querySelectorAll<HTMLInputElement>("input")];
    expect(fields).toHaveLength(3);
    const at = fields.map((f) => Number(f.id.slice("word-".length)));
    fields.forEach((f) => type(f, "nope"));
    press(fields[2], "Enter");
    await settle();
    expect(el.textContent).toContain("those aren't the words");
    expect(started).toBe(0);
    fields.forEach((f, i) => type(f, `W${at[i] + 1}`));
    press(fields[2], "Enter");
    expect(started).toBe(1);
  });
});

describe("pickThree", () => {
  test("is three places, different and in order", () => {
    const seq = [0.9, 0.1, 0.1, 0.5];
    expect(pickThree(24, () => seq.shift()!)).toEqual([2, 12, 21]);
  });
});

describe("left", () => {
  test("is m:ss, never below 0:00", () => {
    expect(left(90_500, 0)).toBe("1:31");
    expect(left(0, 5_000)).toBe("0:00");
  });
});
