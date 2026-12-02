// git on this machine and the account's forge (server.ts's /forge/, on the
// node's channel to the leader). A clone's remote is written
//
//   corkboard://forge/<owner>/<repo>.git
//
// which names no port and no machine, so it is the same in every clone, on
// every machine of the account, and in a board's remotes. git is told what it
// means here by a config file of the bridge's, <state>/gitconfig, written at
// each start:
//
//   [url "http://127.0.0.1:<port>/forge/"]    insteadOf = corkboard://forge/
//   [http "http://127.0.0.1:<port>/forge/"]   extraHeader = x-corkboard-token: <token>
//
// and included from the user's own git config (once: include.path), so git
// run anywhere on the machine reaches the forge with nothing to type, and
// from GIT_CONFIG_* in what the bridge starts, for a machine whose git config
// can't be written. The token is the forge's alone (server.ts's FORGE_TOKEN),
// not the page's, made anew at each start, which is why the file is written
// again. It is on disk because git outside the bridge (the user's terminal)
// has no other way to it; a credential helper would have to read it from
// somewhere too. The file is the user's alone: 0600 here, and on Windows
// under %LOCALAPPDATA%, which only the user (and the machine's
// administrators) can read, like the account's key beside it.
//
// Before this, a remote was the loopback address itself, with the port of
// whichever bridge made it (the installed one's, the dev one's, the app's
// pick), so it broke under any other; canonicalize() rewrites those.
//
// A project is on the forge one of two ways (adopt):
//
//   - the forge has its main, and GitHub (where the clone came from) is a
//     mirror the forge pushes to on every commit: a project of the user's own;
//   - GitHub keeps its main, where teammates work, and the forge follows it
//     (follow): the forge has the sessions' branches and their pull requests,
//     nothing merges there (node/prs.ts), and a branch that's ready goes to
//     GitHub for its pull request (offer). The clone says so in
//     corkboard.upstream, the repository on the forge by its topic.
//
// Several bridges on a machine (installed, dev) share the file: the last one
// started has it, and each takes it back when the one that has it is gone
// (keep).

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { command, which } from "../lib/command";
import type { ToForge } from "./node/git";

export const FORGE = "corkboard://forge/";
const LOOPBACK = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/forge\/(.+)$/;
const NAME = /^(?!\.{1,2}$)[\w.-]{1,100}$/;

// owner/repo's remote.
export const forgeUrl = (repo: string) => `${FORGE}${repo.replace(/\.git$/, "")}.git`;

// A remote written as a bridge's loopback /forge/, as it should be; or undefined.
export function canonical(url: string): string | undefined {
  const m = LOOPBACK.exec(url.trim());
  return m ? FORGE + m[1] : undefined;
}

// owner/repo, of a remote that is the forge's (either way it's written).
export function forgeRepo(url: string): string | undefined {
  const u = canonical(url) ?? url.trim();
  if (!u.startsWith(FORGE)) return;
  const repo = u.slice(FORGE.length).replace(/\/$/, "").replace(/\.git$/, "");
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : undefined;
}

export type GitConfig = {
  // <state>/gitconfig.
  file: string;
  // This bridge's /forge/, e.g. http://127.0.0.1:7778/forge/.
  base: string;
  // What /forge/ wants in x-corkboard-token, or "" when it wants nothing.
  token: string;
  // The user's home, for its .gitconfig; a test's own.
  home?: string;
  // false: the user's git config is left alone (CORKBOARD_GIT_CONFIG=0, for
  // a bridge that isn't the user's: a test's, with a state of its own).
  global?: boolean;
};

// The header's list is emptied first: the file is read twice by what the
// bridge starts (the user's include and GIT_CONFIG_*), and a token given
// twice is not the token.
export function configText(o: Pick<GitConfig, "base" | "token">): string {
  return [
    "# corkboard's (bridge/forge-git.ts), written again at each start: an edit here is lost.",
    `[url "${o.base}"]`,
    `\tinsteadOf = ${FORGE}`,
    ...(o.token ? [`[http "${o.base}"]`, "\textraHeader =", `\textraHeader = x-corkboard-token: ${o.token}`] : []),
    "",
  ].join("\n");
}

// What the bridge's own git runs with (install's env), so they work where
// the user's git config couldn't be written.
let own: Record<string, string> = {};

type Ran = { ok: boolean; out: string; err: string };
async function git(args: string[], o: { cwd?: string; env?: Record<string, string | undefined>; ms?: number } = {}): Promise<Ran> {
  const p = Bun.spawn(["git", ...args], { cwd: o.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...(o.env ?? { ...process.env, ...own }), GIT_TERMINAL_PROMPT: "0" } });
  const timer = setTimeout(() => p.kill(), o.ms ?? 30_000);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).finally(() => clearTimeout(timer));
  return { ok: code === 0, out: out.trim(), err: err.trim() || `git ${args[0]}: exit ${code}` };
}

// git as the user's own terminal has it: none of the bridge's GIT_CONFIG_*.
function outside(home?: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) delete env[k]; // keys: its own, from Object.keys
  if (home) Object.assign(env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config") });
  return env;
}

// Through a new file each time, so one there before with looser
// permissions (a crashed start's) can't lend them.
function write(o: GitConfig) {
  mkdirSync(dirname(o.file), { recursive: true });
  const tmp = `${o.file}.${process.pid}`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, configText(o), { mode: 0o600 });
  renameSync(tmp, o.file);
}

// Writes the file and has the user's git config include it. env: what the
// bridge's children get, which includes it too. global: whether git outside
// the bridge follows it; when not, why is logged, and remotes are left as
// they are.
export async function install(o: GitConfig): Promise<{ env: Record<string, string>; global: boolean }> {
  write(o);
  // git reads a path's backslashes as escapes.
  const path = o.file.replaceAll("\\", "/");
  const n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  const env = { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "include.path", [`GIT_CONFIG_VALUE_${n}`]: path };
  own = env;
  if (o.global === false) return { env, global: false };
  const from = outside(o.home);
  const cwd = dirname(o.file);
  const probe = `${FORGE}a/b.git`;
  const follows = async () => (await git(["ls-remote", "--get-url", probe], { cwd, env: from })).out === `${o.base}a/b.git`;
  if (await follows()) return { env, global: true };
  // The user's config, wherever git keeps it; then ~/.gitconfig itself, which
  // git reads as well when the other is one it can't write (home-manager's).
  const ways = [["config", "--global"], ["config", "--file", join(o.home ?? homedir(), ".gitconfig")]];
  let why = "";
  for (const way of ways) {
    const has = await git([...way, "--get-all", "include.path"], { cwd, env: from });
    if (has.ok && has.out.split("\n").includes(path)) continue;
    const added = await git([...way, "--add", "include.path", path], { cwd, env: from });
    if (!added.ok) why = added.err;
    else if (await follows()) return { env, global: true };
  }
  console.error(`forge: git outside corkboard doesn't follow ${o.file}${why ? ` (${why})` : ""}; add it to your git config: [include] path = ${path}`);
  return { env, global: false };
}

// Takes the file back when the bridge it names is gone. Gives the way to stop.
export function keep(o: GitConfig, ms = 30_000): () => void {
  const mine = configText(o);
  const check = async () => {
    let text = "";
    try {
      text = readFileSync(o.file, "utf8");
    } catch {}
    if (text === mine) return;
    const base = /^\[url "(.+)"\]$/m.exec(text)?.[1];
    // Any answer, a refusal too, is a bridge there.
    if (base && base !== o.base && (await fetch(base, { signal: AbortSignal.timeout(3000) }).then(() => true, () => false))) return;
    write(o);
  };
  const timer = setInterval(() => void check().catch(() => {}), ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

// A clone's remotes that are a bridge's loopback /forge/, written as the
// forge's. Gives the remotes changed.
export async function canonicalize(root: string): Promise<string[]> {
  if (!existsSync(join(root, ".git"))) return [];
  const got = await git(["config", "--local", "--get-regexp", "^remote\\..*\\.(push)?url$"], { cwd: root });
  if (!got.ok) return [];
  const changed: string[] = [];
  for (const line of got.out.split("\n")) {
    const m = line.match(/^(remote\.(.+)\.(?:push)?url) (\S+)$/);
    const to = m && canonical(m[3]);
    if (m && to && (await git(["config", "--local", m[1], to], { cwd: root })).ok) changed.push(m[2]);
  }
  return [...new Set(changed)];
}

// The topic of a repository on the forge whose main is kept somewhere else.
export const FOLLOWS = "follows-upstream";

// owner/repo on GitHub, of a remote there.
export function githubRepo(url: string): string | undefined {
  return /^(?:https?:\/\/(?:[^@/]+@)?|(?:ssh:\/\/)?(?:[^@/]+@)?)github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim())?.[1];
}

// A command that isn't git (gh): not there is one more way to fail.
async function run(cmd: string[], ms = 30_000): Promise<Ran> {
  try {
    if (!which(cmd[0], process.env)) return { ok: false, out: "", err: `${cmd[0]} isn't on this machine` };
    const run = command(cmd[0], cmd.slice(1), process.env);
    const p = Bun.spawn([run.file, ...run.args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    const timer = setTimeout(() => p.kill(), ms);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).finally(() => clearTimeout(timer));
    return { ok: code === 0, out: out.trim(), err: err.trim() || `${cmd[0]}: exit ${code}` };
  } catch (e) {
    return { ok: false, out: "", err: (e as Error).message };
  }
}

type Api = (path: string, init?: RequestInit) => Promise<{ status: number; ok: boolean; body: any; error: string }>;
const apiOf =
  (forge: ToForge): Api =>
  async (path, init = {}) => {
    const res = await forge(`/api/v1${path}`, { ...init, headers: { accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}) } });
    const body = (await res.json().catch(() => null)) as any;
    return { status: res.status, ok: res.ok, body, error: body?.message ?? body?.error ?? `HTTP ${res.status}` };
  };

// Has the forge push repo to github (owner/repo there) on every commit, by
// a key of the forge's that GitHub takes as a deploy key: given it with gh
// where this machine has one signed in. Gives what's left to do, if anything.
async function mirror(api: Api, repo: string, github: string): Promise<string | undefined> {
  const has = await api(`/repos/${repo}/push_mirrors`);
  if (has.ok && Array.isArray(has.body) && has.body.some((m) => githubRepo(String(m.remote_address ?? "")) === github)) return;
  const made = await api(`/repos/${repo}/push_mirrors`, { method: "POST", body: JSON.stringify({ remote_address: `ssh://git@github.com/${github}.git`, use_ssh: true, sync_on_commit: true, interval: "8h0m0s" }) });
  const key = String(made.body?.public_key ?? "").trim();
  if (!made.ok || !key) return `the forge wouldn't mirror to github.com/${github}: ${made.error}`;
  const given = await run(["gh", "api", "-X", "POST", `repos/${github}/keys`, "-f", "title=corkboard forge push mirror", "-f", `key=${key}`, "-F", "read_only=false"]);
  if (!given.ok) return `the forge mirrors to github.com/${github} once that has this deploy key, with write access (https://github.com/${github}/settings/keys/new): ${key}`;
  await api(`/repos/${repo}/push_mirrors-sync`, { method: "POST" });
}

export type Adopted = {
  // owner/repo on the forge, and the clone's origin now.
  repo: string;
  url: string;
  // Made by this call, rather than there already.
  created: boolean;
  // Origin was the forge's before the call: nothing was done.
  already: boolean;
  branches: number;
  // What the remote that was origin is called now.
  kept: string | null;
  // That remote, when it keeps the project's main and the forge follows it.
  follows: string | null;
  // owner/repo on GitHub, when the forge pushes there on every commit.
  mirror: string | null;
  // What it couldn't do, or did another way, one line each.
  notes: string[];
};

// The name a remote that was origin gets: its host's, when that's a name.
function oldName(url: string, taken: Set<string>): string {
  const host = /^(?:\w+:\/\/)?(?:[^@/]+@)?([^/:]+)/.exec(url)?.[1]?.toLowerCase() ?? "";
  const by = host.match(/^(?:www\.)?(github|gitlab|bitbucket|codeberg)\./)?.[1];
  for (const name of [by, "upstream", "old-origin"]) if (name && !taken.has(name)) return name;
  for (let i = 2; ; i++) if (!taken.has(`old-origin-${i}`)) return `old-origin-${i}`;
}

// Puts the clone at dir on the account's forge and makes that its origin:
// a private repository of the user's (made if it isn't there), every branch
// and tag pushed, origin's branches that have no local one too, and the
// remote that was origin kept under another name. Nothing is forced: a
// repository there already with other history refuses the push, and the
// clone is left as it was.
//
// Then the forge mirrors to the GitHub repository origin was, if it was
// one; or, with follows, that remote keeps the project's main and the forge
// follows it (the two ways, at the top).
export async function adopt(dir: string, forge: ToForge, o: { name?: string; follows?: boolean } = {}): Promise<Adopted> {
  const top = await git(["rev-parse", "--show-toplevel"], { cwd: dir });
  if (!top.ok) throw new Error(`${dir} isn't a git repository`);
  const root = top.out;
  if (!(await git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: root })).ok) throw new Error(`${root} has no commits to put there`);
  await canonicalize(root);
  const remotes = new Map<string, string>();
  for (const line of (await git(["config", "--local", "--get-regexp", "^remote\\..*\\.url$"], { cwd: root })).out.split("\n")) {
    const m = line.match(/^remote\.(.+)\.url (\S+)$/);
    if (m) remotes.set(m[1], m[2]);
  }
  const origin = remotes.get("origin");
  const there = origin && forgeRepo(origin);
  if (there) return { repo: there, url: origin, created: false, already: true, branches: 0, kept: null, follows: null, mirror: null, notes: [] };
  if (o.follows && !origin) throw new Error(`${root} has no origin for the forge to follow`);

  const api = apiOf(forge);
  const me = await api("/user");
  if (!me.ok || !me.body?.login) throw new Error(`the forge: ${me.error}`);
  const name = o.name?.trim() || basename(root).replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "");
  if (!NAME.test(name)) throw new Error(`${name || "that"} isn't a name a repository can have`);
  const repo = `${me.body.login}/${name}`;
  const url = forgeUrl(repo);
  const notes: string[] = [];

  // What origin has now, where it can be asked.
  if (origin && !(await git(["fetch", "--quiet", "--prune", "origin"], { cwd: root, ms: 5 * 60_000 })).ok) notes.push(`couldn't fetch from ${origin}, so its branches are as they were last fetched`);
  const refs = (await git(["for-each-ref", "--format=%(refname) %(objectname) %(symref)", "refs/heads", "refs/remotes/origin"], { cwd: root })).out.split("\n").map((l) => l.split(" "));
  // Each branch at origin's commit, or the local one when that's ahead of it or has gone its own way.
  const want = new Map<string, string>();
  for (const [ref, sha, sym] of refs) if (ref?.startsWith("refs/remotes/origin/") && !sym) want.set(ref.slice("refs/remotes/origin/".length), sha);
  for (const [ref, sha] of refs) {
    if (!ref?.startsWith("refs/heads/")) continue;
    const branch = ref.slice("refs/heads/".length);
    const theirs = want.get(branch);
    if (theirs && theirs !== sha && (await git(["merge-base", "--is-ancestor", sha, theirs], { cwd: root })).ok) continue;
    if (theirs && theirs !== sha && !(await git(["merge-base", "--is-ancestor", theirs, sha], { cwd: root })).ok) notes.push(`${branch} here and origin's have diverged; the forge has this one's`);
    want.set(branch, sha);
  }
  const head = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: root });
  const on = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
  const main = [head.ok ? head.out.replace(/^origin\//, "") : "", on.ok ? on.out : "", "main"].find((b) => b && want.has(b)) ?? [...want.keys()][0];

  let created = false;
  const has = await api(`/repos/${repo}`);
  if (has.status === 404) {
    const made = await api("/user/repos", { method: "POST", body: JSON.stringify({ name, private: true, default_branch: main }) });
    if (!made.ok) throw new Error(`the forge wouldn't make ${repo}: ${made.error}`);
    created = true;
  } else if (!has.ok) throw new Error(`the forge: ${has.error}`);

  const pushed = await git(["push", "--quiet", url, ...[...want].map(([branch, sha]) => `${sha}:refs/heads/${branch}`), "refs/tags/*:refs/tags/*"], { cwd: root, ms: 30 * 60_000 });
  if (!pushed.ok) throw new Error(`${repo} is ${created ? "made, but" : "there already, and"} the push didn't go through, so origin is as it was: ${pushed.err}`);
  if (main) await api(`/repos/${repo}`, { method: "PATCH", body: JSON.stringify({ default_branch: main }) });

  let kept: string | null = null;
  if (origin) {
    kept = oldName(origin, new Set(remotes.keys()));
    const renamed = await git(["remote", "rename", "origin", kept], { cwd: root });
    if (!renamed.ok) throw new Error(`${repo} has everything, but origin couldn't be renamed to ${kept}: ${renamed.err}`);
  }
  const added = await git(["remote", "add", "origin", url], { cwd: root });
  if (!added.ok) throw new Error(`${repo} has everything, but it couldn't be made origin: ${added.err}`);
  if (!(await git(["fetch", "--quiet", "origin"], { cwd: root, ms: 5 * 60_000 })).ok) notes.push("couldn't fetch from the forge after the push");
  for (const [ref] of refs) {
    if (!ref?.startsWith("refs/heads/")) continue;
    const branch = ref.slice("refs/heads/".length);
    await git(["branch", "--quiet", `--set-upstream-to=origin/${branch}`, branch], { cwd: root });
  }
  await git(["remote", "set-head", "origin", "--auto"], { cwd: root });

  let follows: string | null = null;
  let mirrored: string | null = null;
  const github = origin && githubRepo(origin);
  if (o.follows && kept) {
    await git(["config", "--local", "corkboard.upstream", kept], { cwd: root });
    const topics = await api(`/repos/${repo}/topics`);
    const set = await api(`/repos/${repo}/topics`, { method: "PUT", body: JSON.stringify({ topics: [...new Set([...(topics.body?.topics ?? []), FOLLOWS])] }) });
    if (!set.ok) notes.push(`the forge couldn't be told ${repo} follows ${kept} (${set.error}), so a pull request could still be merged there`);
    follows = kept;
  } else if (github) {
    const left = await mirror(api, repo, github);
    if (left) notes.push(left);
    else mirrored = github;
  }
  return { repo, url, created, already: false, branches: want.size, kept, follows, mirror: mirrored, notes };
}

// The remote that keeps the project's main, when the forge follows one.
async function upstreamOf(root: string): Promise<string | undefined> {
  const got = await git(["config", "--local", "--get", "corkboard.upstream"], { cwd: root });
  return got.ok && got.out ? got.out : undefined;
}

export type Followed = {
  remote: string;
  // The forge's branches brought up to the remote's, or made.
  updated: string[];
  // Ones the forge has otherwise (ahead, or gone their own way): left.
  apart: string[];
};

// Brings the forge's branches up to those of the remote the clone at root
// follows, and its tags: what's there is fetched, then pushed to the forge,
// fast-forward only, so every machine with a clone can and none undoes
// another. Nothing when the clone follows none.
export async function follow(root: string): Promise<Followed | undefined> {
  if (!existsSync(join(root, ".git"))) return;
  const remote = await upstreamOf(root);
  if (!remote) return;
  const origin = await git(["config", "--local", "--get", "remote.origin.url"], { cwd: root });
  if (!origin.ok || !forgeRepo(origin.out)) return;
  const fetched = await git(["fetch", "--quiet", "--prune", remote], { cwd: root, ms: 5 * 60_000 });
  if (!fetched.ok) throw new Error(`couldn't fetch from ${remote}: ${fetched.err}`);
  const prefix = `refs/remotes/${remote}/`;
  const specs = (await git(["for-each-ref", "--format=%(refname) %(objectname) %(symref)", prefix], { cwd: root })).out
    .split("\n")
    .map((l) => l.split(" "))
    .filter(([ref, sha, sym]) => ref?.startsWith(prefix) && sha && !sym)
    .map(([ref, sha]) => `${sha}:refs/heads/${ref.slice(prefix.length)}`);
  if (!specs.length) return { remote, updated: [], apart: [] };
  const pushed = await git(["push", "--porcelain", "origin", ...specs, "refs/tags/*:refs/tags/*"], { cwd: root, ms: 10 * 60_000 });
  const updated: string[] = [];
  const apart: string[] = [];
  let seen = 0;
  for (const line of pushed.out.split("\n")) {
    const m = line.match(/^(.)\t[^\t]*:refs\/heads\/([^\t]+)\t/);
    if (!m) continue;
    seen++;
    if (m[1] === " " || m[1] === "*") updated.push(m[2]);
    else if (m[1] === "!") apart.push(m[2]);
  }
  if (!pushed.ok && !seen) throw new Error(`couldn't push to the forge: ${pushed.err}`);
  return { remote, updated, apart };
}

// A branch that's ready, given to the remote the clone follows, where it's
// merged: pushed there (never forced), and where its pull request is opened
// when that's GitHub.
export async function offer(dir: string, branch: string): Promise<{ remote: string; branch: string; url: string | null }> {
  const remote = await upstreamOf(dir);
  if (!remote) throw new Error("this project's main is the forge's: its pull requests merge there");
  if (!/^(?!-)[\w./-]{1,200}$/.test(branch)) throw new Error(`${branch} isn't a branch`);
  const local = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: dir });
  const from = local.ok ? `refs/heads/${branch}` : `refs/remotes/origin/${branch}`;
  const pushed = await git(["push", "--quiet", remote, `${from}:refs/heads/${branch}`], { cwd: dir, ms: 10 * 60_000 });
  if (!pushed.ok) throw new Error(`${branch} didn't go to ${remote}: ${pushed.err}`);
  const url = await git(["config", "--local", "--get", `remote.${remote}.url`], { cwd: dir });
  const github = url.ok ? githubRepo(url.out) : undefined;
  const head = await git(["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`], { cwd: dir });
  const base = head.ok ? head.out.slice(remote.length + 1) : "main";
  return { remote, branch, url: github ? `https://github.com/${github}/compare/${encodeURI(base)}...${encodeURI(branch)}?expand=1` : null };
}
