// The bridge as one executable, with what it serves and runs beside it,
// for the desktop app (app/electron-builder.yml) to carry:
//
//   bun scripts/build-bridge.ts [--target linux-x64,...|linux|mac|win|os|all] [--no-nvim] [--no-git] [--no-rg] [--no-speech]
//
// Into dist/bridge/<os>-<arch>/, named as electron-builder names them
// (linux, mac, win; x64, arm64), for each target (this machine's by default):
//
//   corkboard-bridge[.exe]   bun build --compile of bridge/main.ts
//   resources/               dirs.ts's RESOURCES: web/dist, nvim/, mcp/,
//                            bridge/chatterbox-speech.py, rev, and the
//                            speech's node_modules (onnxruntime-node's
//                            binaries for that system only)
//   resources/plugins/       snacks.nvim, which the flake has from nixpkgs
//                            (the pickers); the bridge puts it on the rtp
//   nvim/                    Neovim's own release for that system, at the
//                            version the flake builds (neovim-src)
//   git/                     dugite-native's portable git (GitHub Desktop's),
//                            for a machine with no git of its own, or only
//                            macOS's stand-in for one (app/bridge.js)
//   rg/                      ripgrep's own release, for a machine without
//                            one (app/bridge.js's bundledRg)
//
// The page is built first if web/dist isn't there (`bun run build`).

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasKey, own } from "../lib/dict";

const ROOT = join(import.meta.dir, "..");
const OUT = join(ROOT, "dist", "bridge");

// Neovim's version, from the flake's neovim-src, so the app's and the
// flake's are the same.
const NVIM_VERSION = readFileSync(join(ROOT, "flake.nix"), "utf8").match(/github:neovim\/neovim\/(v[\d.]+)/)![1];

// dugite-native's release, and its assets' names, which carry the commit.
const GIT_RELEASE = "v2.56.0-2";
const GIT_ASSET = "dugite-native-v2.56.0-a44aeca";

// ripgrep's release.
const RG_VERSION = "15.2.0";

// snacks.nvim's commit: the flake's nixpkgs' vimPlugins.snacks-nvim.
const SNACKS = "882c996cf28183f4d63640de0b4c02ec886d01f2";

type Target = { bun: string; os: "linux" | "mac" | "win"; arch: "x64" | "arm64"; nvim: string; git: string; rg: string; ort?: string };
const TARGETS: Record<string, Target> = {
  "linux-x64": { bun: "bun-linux-x64", os: "linux", arch: "x64", nvim: "nvim-linux-x86_64.tar.gz", git: "ubuntu-x64", rg: "x86_64-unknown-linux-musl.tar.gz", ort: "linux/x64" },
  "linux-arm64": { bun: "bun-linux-arm64", os: "linux", arch: "arm64", nvim: "nvim-linux-arm64.tar.gz", git: "ubuntu-arm64", rg: "aarch64-unknown-linux-musl.tar.gz", ort: "linux/arm64" },
  // onnxruntime-node has no Intel Mac binaries: no voice there.
  "mac-x64": { bun: "bun-darwin-x64", os: "mac", arch: "x64", nvim: "nvim-macos-x86_64.tar.gz", git: "macOS-x64", rg: "x86_64-apple-darwin.tar.gz" },
  "mac-arm64": { bun: "bun-darwin-arm64", os: "mac", arch: "arm64", nvim: "nvim-macos-arm64.tar.gz", git: "macOS-arm64", rg: "aarch64-apple-darwin.tar.gz", ort: "darwin/arm64" },
  "win-x64": { bun: "bun-windows-x64", os: "win", arch: "x64", nvim: "nvim-win64.zip", git: "windows-x64", rg: "x86_64-pc-windows-msvc.zip", ort: "win32/x64" },
};
const OS = { linux: "linux", darwin: "mac", win32: "win" } as Record<string, string>;
const HERE = `${OS[process.platform]}-${process.arch}`;

// The speech's packages, as the flake's default package takes them.
const SPEECH = ["kokoro-js", "phonemizer", "@huggingface/transformers", "onnxruntime-node", "onnxruntime-common", "sherpa-onnx-node"];

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
// "os": all of this OS's.
const wanted = (option("--target") ?? HERE).replace(/\bos\b/, OS[process.platform]);
// An OS alone is all its targets.
const names = wanted.split(",").flatMap((n) => {
  const of = Object.keys(TARGETS).filter((k) => n === "all" || k.startsWith(`${n}-`));
  return hasKey(TARGETS, n) || !of.length ? [n] : of;
});
for (const n of names) if (!hasKey(TARGETS, n)) throw new Error(`no such target: ${n} (${Object.keys(TARGETS).join(", ")})`);

function run(cmd: string[], cwd = ROOT) {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (!proc.success) throw new Error(`${cmd.join(" ")}: exit ${proc.exitCode}`);
}

// --tags: a tag push's checkout (actions/checkout) fetches the tag as a
// lightweight one, which plain describe passes over for the release before,
// so rc12's app said v0.1.0-rc11-31-g051507e.
const rev = (() => {
  const git = Bun.spawnSync(["git", "-C", ROOT, "describe", "--tags", "--always", "--dirty"], { stderr: "ignore" });
  return git.success ? git.stdout.toString().trim() : "?";
})();
const version = JSON.parse(readFileSync(join(ROOT, "app", "package.json"), "utf8")).version as string;

if (!existsSync(join(ROOT, "web", "dist", "index.html"))) run(["bun", "run", "build"]);

// The same Neovim and git for every target that wants them, downloaded once.
const CACHE = join(ROOT, "dist", "cache");
async function download(url: string, name: string): Promise<string> {
  const file = join(CACHE, name);
  if (existsSync(file)) return file;
  console.log(`fetching ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  mkdirSync(CACHE, { recursive: true });
  await Bun.write(`${file}.part`, res);
  renameSync(`${file}.part`, file);
  return file;
}

// The archive's one top-level directory (nvim-linux-x86_64/, nvim-win64/)
// becomes dest itself, or the archive's top level when it has more than
// that (dugite-native's bin/, libexec/, ...).
function unpack(archive: string, dest: string) {
  const tmp = `${dest}.unpack`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  // Windows' own tar (bsdtar, not Git's GNU one) reads zips too; elsewhere unzip does.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  if (archive.endsWith(".zip") && process.platform !== "win32") run(["unzip", "-q", archive, "-d", tmp]);
  else run([tar, "-xf", archive, "-C", tmp]);
  const tops = readdirSync(tmp);
  rmSync(dest, { recursive: true, force: true });
  cpSync(tops.length === 1 ? join(tmp, tops[0]) : tmp, dest, { recursive: true, verbatimSymlinks: true });
  rmSync(tmp, { recursive: true, force: true });
}

// dugite-native's git, less what it carries for GitHub Desktop that this
// one doesn't use: Git Credential Manager (a .NET app, most of its size,
// which its gitconfig turns on only on Windows), git-lfs and scalar. Its
// dashed built-ins are relative symlinks to git, which electron-builder
// copies and codesign passes over as they are; it has no hard links.
function pruneGit(dir: string) {
  const core = join(dir, "libexec", "git-core");
  for (const f of readdirSync(core)) {
    if ((!/^git(-|$)/.test(f) && f !== "mergetools") || /^git-(credential-manager|lfs)/.test(f)) rmSync(join(core, f), { recursive: true });
  }
  rmSync(join(dir, "bin", "scalar"), { force: true });
}

// snacks.nvim as Neovim loads it, without its 18 MB of tests: once, for
// every target.
const snacks = join(CACHE, `snacks.nvim-${SNACKS}`);
if (!existsSync(snacks)) {
  const tmp = `${snacks}.unpack`;
  unpack(await download(`https://github.com/folke/snacks.nvim/archive/${SNACKS}.tar.gz`, `snacks.nvim-${SNACKS}.tar.gz`), tmp);
  for (const keep of ["lua", "plugin", "queries", "doc", "LICENSE"]) cpSync(join(tmp, keep), join(snacks, keep), { recursive: true });
  rmSync(tmp, { recursive: true, force: true });
}

for (const name of names) {
  const t = own(TARGETS, name)!;
  const dir = join(OUT, name);
  const res = join(dir, "resources");
  console.log(`\n${name}: ${dir}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(res, { recursive: true });

  run([
    "bun", "build", "--compile", `--target=${t.bun}`, "--minify-syntax", "--sourcemap=none",
    // Without it, the executable finds no package in a node_modules on disk.
    "--compile-autoload-package-json",
    // Loaded at run time from resources/node_modules (speech.ts's sidecar).
    ...SPEECH.flatMap((p) => ["--external", p]),
    "bridge/main.ts", "--outfile", join(dir, "corkboard-bridge"),
  ]);

  cpSync(join(ROOT, "web", "dist"), join(res, "web", "dist"), { recursive: true });
  cpSync(join(ROOT, "nvim"), join(res, "nvim"), { recursive: true });
  cpSync(join(ROOT, "mcp"), join(res, "mcp"), { recursive: true });
  cpSync(snacks, join(res, "plugins", "snacks.nvim"), { recursive: true });
  mkdirSync(join(res, "bridge"));
  cpSync(join(ROOT, "bridge", "chatterbox-speech.py"), join(res, "bridge", "chatterbox-speech.py"));
  writeFileSync(join(res, "rev"), `${version} ${rev}\n`);
  writeFileSync(join(res, "nvim", "rev"), `${rev}\n`);

  if (t.ort && !flag("--no-speech")) {
    for (const p of SPEECH) cpSync(join(ROOT, "node_modules", p), join(res, "node_modules", p), { recursive: true, verbatimSymlinks: true });
    // onnxruntime's binaries for this target only, of the five it ships.
    const ort = join(res, "node_modules", "onnxruntime-node", "bin", "napi-v6");
    for (const os of readdirSync(ort)) {
      for (const arch of readdirSync(join(ort, os))) if (`${os}/${arch}` !== t.ort) rmSync(join(ort, os, arch), { recursive: true });
    }
    // sherpa-onnx's binaries (transcribe.ts) are a package per system, and
    // bun installs only this machine's: no transcripts in a build for another.
    const sherpa = `sherpa-onnx-${t.ort.replace("win32", "win").replace("/", "-")}`;
    if (existsSync(join(ROOT, "node_modules", sherpa))) cpSync(join(ROOT, "node_modules", sherpa), join(res, "node_modules", sherpa), { recursive: true });
    else console.warn(`no ${sherpa} in node_modules: no meeting transcripts`);
    // transformers.js wants sharp, for images, to be there; speech never calls it.
    mkdirSync(join(res, "node_modules", "sharp"));
    writeFileSync(join(res, "node_modules", "sharp", "package.json"), '{"name":"sharp","main":"index.js"}\n');
    writeFileSync(join(res, "node_modules", "sharp", "index.js"), 'module.exports = () => { throw new Error("no sharp"); };\n');
  }

  if (!flag("--no-nvim")) {
    unpack(await download(`https://github.com/neovim/neovim/releases/download/${NVIM_VERSION}/${t.nvim}`, `${NVIM_VERSION}-${t.nvim}`), join(dir, "nvim"));
  }
  if (!flag("--no-git")) {
    const asset = `${GIT_ASSET}-${t.git}.tar.gz`;
    unpack(await download(`https://github.com/desktop/dugite-native/releases/download/${GIT_RELEASE}/${asset}`, asset), join(dir, "git"));
    // Windows' is MinGit's layout, whose gitconfig has the credential manager on.
    if (t.os !== "win") pruneGit(join(dir, "git"));
  }
  if (!flag("--no-rg")) {
    // Just rg and its licenses, of the release's docs and completions.
    const asset = `ripgrep-${RG_VERSION}-${t.rg}`;
    const tmp = join(dir, "rg.unpack");
    unpack(await download(`https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/${asset}`, asset), tmp);
    mkdirSync(join(dir, "rg"));
    for (const f of [t.os === "win" ? "rg.exe" : "rg", "COPYING", "LICENSE-MIT", "UNLICENSE"]) if (existsSync(join(tmp, f))) cpSync(join(tmp, f), join(dir, "rg", f));
    rmSync(tmp, { recursive: true, force: true });
  }
}
