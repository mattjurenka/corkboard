// The one executable's entry (main.ts): asked for help, it says how it's
// run and stops, with no bridge started.
import { expect, test } from "bun:test";
import { join } from "node:path";

const main = join(import.meta.dir, "main.ts");

test("--help and -h say how it's run, and start nothing", async () => {
  for (const args of [["--help"], ["-h"], ["--dev", "--help"]]) {
    const p = Bun.spawn([process.execPath, main, ...args], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => p.kill(), 10_000);
    const out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    clearTimeout(timer);
    expect(out).toStartWith("usage: corkboard-bridge");
  }
});
