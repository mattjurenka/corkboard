import { describe, expect, test } from "bun:test";
import { secondLaunch } from "./instance.js";

const same = (u: string) => u.startsWith("http://127.0.0.1:7777/");

describe("secondLaunch", () => {
  test("a Start-menu launch brings the running window forward", () => {
    expect(secondLaunch({ one: false, url: undefined, sameOrigin: same, windows: 1 })).toEqual({ do: "focus" });
    expect(secondLaunch({ one: false, url: undefined, sameOrigin: same, windows: 3 })).toEqual({ do: "focus" });
  });

  test("the day plan's app always does", () => {
    expect(secondLaunch({ one: true, url: "http://127.0.0.1:7777/#plan", sameOrigin: same, windows: 1 })).toEqual({ do: "focus" });
  });

  test("a page of the app's own bridge opens in a window of its own; another origin's doesn't", () => {
    expect(secondLaunch({ one: false, url: "http://127.0.0.1:7777/#x", sameOrigin: same, windows: 1 })).toEqual({ do: "open", url: "http://127.0.0.1:7777/#x" });
    expect(secondLaunch({ one: false, url: "https://evil.example/", sameOrigin: same, windows: 1 })).toEqual({ do: "open", url: undefined });
  });

  test("with no window left, a window", () => {
    expect(secondLaunch({ one: false, url: undefined, sameOrigin: same, windows: 0 })).toEqual({ do: "open", url: undefined });
  });
});
